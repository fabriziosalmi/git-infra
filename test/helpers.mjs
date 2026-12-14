import { execFile, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DIST = new URL('../dist/core.js', import.meta.url).pathname;

/** A throwaway root with real repos in it, so tests exercise the filesystem for real. */
export function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'git-infra-test-'));
  return {
    root,
    registry: join(root, 'registry.yaml'),
    /** Create a repo with the given remotes and files. */
    repo(name, { remotes = {}, files = {} } = {}) {
      const dir = join(root, name);
      mkdirSync(join(dir, '.git'), { recursive: true });
      const cfg = Object.entries(remotes)
        .map(([r, url]) => `[remote "${r}"]\n\turl = ${url}\n`)
        .join('');
      writeFileSync(join(dir, '.git', 'config'), `[core]\n\tbare = false\n${cfg}`);
      for (const [rel, body] of Object.entries(files)) {
        const full = join(dir, rel);
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, body);
      }
      return dir;
    },
  };
}

/** Load a fresh copy of the core bound to this test's registry. */
export async function loadCore(env) {
  Object.assign(process.env, env);
  // A cache-busting query keeps module state (and the registry cache) per test.
  return import(`${DIST}?t=${Math.random()}`);
}

/** Runs a script in its own process, without waiting for it. */
export function runAsync(env, script) {
  return new Promise((done, fail) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...env } }, (err, out) => (err ? fail(err) : done(out)));
  });
}

export const BIN = new URL('../dist/index.js', import.meta.url).pathname;

/**
 * Runs the real CLI, the way a person does: the test also covers the dispatch in index.ts,
 * the exit codes and the error messages, which importing a function would leave out. An
 * object before the arguments goes to spawn, for example { cwd }.
 */
export function cli(env, ...rest) {
  const [opts, args] = typeof rest[0] === 'object' ? [rest[0], rest.slice(1)] : [{}, rest];
  const r = spawnSync(process.execPath, [BIN, ...args], {
    ...opts,
    env: { ...process.env, ...env, NO_COLOR: '1' },
    encoding: 'utf8',
  });
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status, json: () => JSON.parse(r.stdout) };
}

/**
 * Talks to `ask` like a person: it waits for each question before it answers. Returns when
 * the answers are over and the input is closed, or, with a signal, when the process ends.
 */
export async function converse(env, args, answers, signal) {
  const proc = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, ...env, NO_COLOR: '1' } });
  let out = '';
  let seen = 0;
  proc.stdout.on('data', (c) => { out += c; });
  const ended = new Promise((done) => { proc.once('close', (code, sig) => done({ code, sig })); });
  const question = async () => {
    // A question ends with a blank and no line break, and the next one is new output.
    while (!(out.length > seen && out.endsWith(' '))) {
      if (await Promise.race([ended, new Promise((r) => setTimeout(r, 10))])) return false;
    }
    seen = out.length;
    return true;
  };
  for (const a of answers) {
    if (!(await question())) break;
    proc.stdin.write(`${a}\n`);
  }
  await question();
  if (signal) proc.kill(signal); else proc.stdin.end();
  return { ...(await ended), out };
}

/** Minimal JSON-RPC client on the stdio of the MCP server, to talk to it like a real host. */
export class Mcp {
  constructor(env, cwd) {
    this.proc = spawn(process.execPath, [BIN, 'mcp'], {
      env: { ...process.env, ...env },
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.id = 0;
    this.pending = new Map();
    this.buf = '';
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      for (const line of this.buf.split('\n').slice(0, -1)) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        const resolve = this.pending.get(msg.id);
        if (resolve) { this.pending.delete(msg.id); resolve(msg); }
      }
      this.buf = this.buf.slice(this.buf.lastIndexOf('\n') + 1);
    });
  }

  send(method, params) {
    const id = ++this.id;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve, reject) => {
      this.pending.set(id, resolve);
      setTimeout(() => reject(new Error(`timeout on ${method}`)), 10_000);
    });
  }

  notify(method, params) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async start() {
    const r = await this.send('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    });
    this.notify('notifications/initialized');
    return r.result;
  }

  /** Calls a tool and returns the JSON payload the server puts in the text. */
  async call(name, args = {}) {
    const r = await this.send('tools/call', { name, arguments: args });
    const text = r.result?.content?.[0]?.text ?? '';
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { data, text, isError: Boolean(r.result?.isError) };
  }

  stop() { this.proc.kill(); }
}
