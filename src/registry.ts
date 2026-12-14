import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { cleanRemote, isRepo } from './detect.js';
import { RUNS_NOWHERE } from './legacy.js';
import { computeStatus } from './questions.js';
import type { Registry, RepoEntry } from './types.js';
import { VERSION } from './version.js';

/** What was sent is wrong, not the registry: whoever sent it can correct it. */
export class InputError extends Error {}

let override: string | undefined;

/** Let an embedder (the VS Code extension) point at a different registry file. */
export function setRegistryPath(p: string | undefined): void {
  override = p && p.trim() ? resolve(p) : undefined;
}

export function registryPath(): string {
  if (override) return override;
  if (process.env.GIT_INFRA_REGISTRY) return resolve(process.env.GIT_INFRA_REGISTRY);
  return join(defaultRoot(), 'git-infra', 'registry.yaml');
}

export function defaultRoot(): string {
  if (process.env.GIT_INFRA_ROOT) return resolve(process.env.GIT_INFRA_ROOT);
  return join(homedir(), 'Documents', 'git');
}

const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null));

/**
 * The same keys on an object without a prototype. Repos and machines are looked up by a name
 * that comes from outside: on a plain object, "constructor" and "__proto__" are already there.
 */
function bare<T>(map: Record<string, T> | null | undefined): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, map ?? {});
}

/** structuredClone gives plain objects back, so the two maps are made bare again. */
function cloneRegistry(reg: Registry): Registry {
  const c = structuredClone(reg);
  return { ...c, hosts: bare(c.hosts), repos: bare(c.repos) };
}

/** The file behind a path: a registry that is a symlink is written where it points. */
function realFile(p: string): string {
  try { return realpathSync(p); } catch { /* not there, or a link to a file that is not there yet */ }
  try { return resolve(dirname(p), readlinkSync(p)); } catch { return p; }
}

/**
 * Facts the scanner can always rebuild from the disk. They are the bulk of the file and
 * churn on every scan, so they live in a cache next to the registry, apart
 * from the part that is worth a backup: what a human answered.
 */
const CACHED_FIELDS = ['path', 'kinds', 'detected', 'detected_at', 'remotes', 'missing_since', 'truncated', 'fingerprint'] as const;

export function cachePath(): string {
  const p = registryPath();
  return p.replace(/(\.ya?ml)?$/i, '.cache.yaml');
}

function splitEntry(entry: RepoEntry): { answers: Record<string, unknown>; facts: Record<string, unknown> } {
  const answers: Record<string, unknown> = {};
  const facts: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (v === undefined) continue;
    if ((CACHED_FIELDS as readonly string[]).includes(k)) facts[k] = v;
    else answers[k] = v;
  }
  return { answers, facts };
}

export function emptyRegistry(): Registry {
  return { version: 1, root: defaultRoot(), repos: bare<RepoEntry>({}), hosts: bare({}) };
}

/** Entries written before environments existed keep their answers, as an env called "prod". */
function migrate(repos: Record<string, RepoEntry>): Record<string, RepoEntry> {
  for (const entry of Object.values(repos)) {
    const rt = entry.runtime;
    if (!rt) continue;
    const nowhere = rt.host !== undefined && RUNS_NOWHERE.test(rt.host.trim());
    const hasAny = !nowhere && Boolean(rt.host || rt.deploy || rt.compose_file || rt.proxy || rt.urls?.length);
    if (hasAny) {
      entry.envs ??= [];
      if (!entry.envs.some((e) => e.name === 'prod')) {
        entry.envs.push({
          name: 'prod',
          target: rt.host,
          tech: [rt.compose_file ? `compose: ${rt.compose_file}` : undefined, rt.proxy ? `proxy: ${rt.proxy}` : undefined].filter(Boolean).join(', ') || undefined,
          push: rt.deploy,
        });
      }
    }
    delete entry.runtime;
  }
  return repos;
}

/**
 * Parsing 140KB of YAML costs ~50ms, and the panel reads the registry on every editor
 * change. Cache the parse and invalidate it on the file's mtime/size.
 */
let cache: { path: string; mtimeMs: number; size: number; reg: Registry } | undefined;

function parseRegistry(p: string): Registry {
  // Two repos that share a part through an alias must not share the object too: a change to
  // one would be a change to both.
  const parsed = plain(YAML.parse(readFileSync(p, 'utf8'))) as Partial<Registry> | null;
  if (parsed === null) return emptyRegistry();
  checkShape(p, parsed);
  return {
    version: 1,
    // An explicit GIT_INFRA_ROOT must win, otherwise the setting silently does nothing
    // once a registry file exists.
    root: process.env.GIT_INFRA_ROOT ? resolve(process.env.GIT_INFRA_ROOT) : parsed.root ? resolve(parsed.root) : defaultRoot(),
    updated: parsed.updated,
    written_by: parsed.written_by,
    hosts: bare(parsed.hosts),
    repos: migrate(bare(parsed.repos)),
  };
}

/**
 * A file edited by hand can hold anything. What is not a registry is refused here, with the
 * place to look at: read as an empty one, the next write would replace it.
 */
function checkShape(p: string, parsed: unknown): void {
  const wrong = (what: string) => new Error(`${p}: ${what}. Correct the file: nothing was changed`);
  if (!isMap(parsed)) throw wrong('this is not a registry');
  for (const part of ['repos', 'hosts'] as const) {
    const map = (parsed[part] ??= {});
    if (!isMap(map)) throw wrong(`"${part}" must be a map of names`);
    for (const [name, entry] of Object.entries(map)) {
      // "app:" with nothing after it: a name with no answers yet.
      if (entry === null) { map[name] = part === 'repos' ? { status: 0 } : {}; continue; }
      if (!isMap(entry)) throw wrong(`"${part}" → "${name}" must be a map of fields`);
      if (part === 'hosts') continue;
      for (const k of ['ci', 'envs', 'skipped', 'scope', 'runtime', 'decommissioned']) if (entry[k] === null) delete entry[k];
      const { envs, scope, skipped, ci } = entry;
      if (envs !== undefined && !(Array.isArray(envs) && envs.every((e) => isMap(e) && typeof e.name === 'string'))) throw wrong(`"${name}" → "envs" must be a list of environments, each with a name`);
      if (ci !== undefined && !isMap(ci)) throw wrong(`"${name}" → "ci" must be a map of fields`);
      if (skipped !== undefined && !(Array.isArray(skipped) && skipped.every((s) => typeof s === 'string'))) throw wrong(`"${name}" → "skipped" must be a list of question names`);
      // "in: no" is a text in YAML 1.2, and a text counts as true.
      if (scope !== undefined && !(isMap(scope) && typeof scope.in === 'boolean')) throw wrong(`"${name}" → "scope.in" must be true or false`);
    }
  }
}

function readCache(): Record<string, Record<string, unknown>> {
  const c = cachePath();
  if (!existsSync(c)) return bare({});
  try {
    const parsed = YAML.parse(readFileSync(c, 'utf8')) as { repos?: Record<string, Record<string, unknown>> } | null;
    return bare(parsed?.repos);
  } catch {
    // A corrupt cache is not a problem: a scan rebuilds it.
    return bare({});
  }
}

export function loadRegistry(): Registry {
  const p = registryPath();
  if (!existsSync(p)) return emptyRegistry();
  const st = statSync(p);
  if (cache && cache.path === p && cache.mtimeMs === st.mtimeMs && cache.size === st.size) {
    // Callers mutate what they get back, so never hand out the cached object itself.
    const hit = cloneRegistry(cache.reg);
    // The root can change after the parse (the extension sets it from its settings).
    if (process.env.GIT_INFRA_ROOT) hit.root = resolve(process.env.GIT_INFRA_ROOT);
    return hit;
  }
  const reg = parseRegistry(p);
  const facts = readCache();
  for (const [name, entry] of Object.entries(reg.repos)) {
    Object.assign(entry, facts[name] ?? {});
  }
  // Entries known only to the cache (scanned but never answered) still belong in memory.
  for (const [name, f] of Object.entries(facts)) {
    if (!reg.repos[name]) reg.repos[name] = { status: 0, ...f } as RepoEntry;
  }
  // Versions up to 0.1.2 could store a remote with its credential inside. It is cleaned
  // here, so no interface returns it and the next save removes it from the file.
  for (const entry of Object.values(reg.repos)) {
    if (entry.remotes) entry.remotes = entry.remotes.map(cleanRemote);
  }
  refreshStatuses(reg);
  cache = { path: p, mtimeMs: st.mtimeMs, size: st.size, reg: cloneRegistry(reg) };
  return reg;
}

/**
 * The status follows from the answers and from the machines they are linked to, so it is
 * worked out on every read and before every write. The one in the file is for people.
 */
function refreshStatuses(reg: Registry): void {
  for (const entry of Object.values(reg.repos)) entry.status = computeStatus(entry, reg.hosts ?? {});
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Brings a YAML map to the given values and touches only what differs, so the comments and
 * the layout of a file edited by hand stay. `keep` leaves alone the keys it does not know.
 */
function syncMap(doc: YAML.Document, node: YAML.YAMLMap, value: Record<string, unknown>, keep = false): void {
  if (!keep) {
    for (const key of node.items.map((i) => String(YAML.isScalar(i.key) ? i.key.value : i.key))) {
      if (!Object.hasOwn(value, key)) node.delete(key);
    }
  }
  for (const [key, v] of Object.entries(value)) {
    const old = node.get(key, true) as unknown;
    if (old !== undefined && isDeepStrictEqual(plain((old as YAML.Node).toJS(doc)), v)) continue;
    // An empty one was written as {} or []: filling it in place would keep everything on one line.
    if (YAML.isMap(old) && old.items.length && isMap(v)) syncMap(doc, old, v);
    else if (YAML.isSeq(old) && old.items.length && Array.isArray(v)) syncSeq(doc, old, v);
    else if (YAML.isScalar(old) && !isMap(v) && !Array.isArray(v)) old.value = v;
    else node.set(key, doc.createNode(v));
  }
}

/** Items with a name, such as the environments, are followed by name: the index can shift. */
function syncSeq(doc: YAML.Document, node: YAML.YAMLSeq, value: unknown[]): void {
  const named = (v: unknown) => (isMap(v) && typeof v.name === 'string' ? v.name : undefined);
  const old = new Map(node.items.map((i) => [YAML.isMap(i) ? i.get('name') : undefined, i]));
  node.items = value.map((v) => {
    const known = named(v) === undefined ? undefined : old.get(named(v));
    if (!YAML.isMap(known)) return doc.createNode(v);
    syncMap(doc, known, v as Record<string, unknown>);
    return known;
  });
}

/** Names in order. A comment above the first one belongs to the map: it follows its repo. */
function sortMap(node: unknown): void {
  if (!YAML.isMap(node)) return;
  const first = node.items[0];
  const name = (i: YAML.Pair) => String(YAML.isScalar(i.key) ? i.key.value : i.key);
  node.items.sort((a, b) => name(a).localeCompare(name(b)));
  if (node.items[0] !== first && node.commentBefore && YAML.isScalar(first.key)) {
    first.key.commentBefore = node.commentBefore;
    node.commentBefore = undefined;
  }
}

/** The new text of the registry: the file as it is with the changes, or from scratch. */
function registryText(current: string | undefined, next: Registry): string {
  const wanted = plain(next) as Record<string, unknown>;
  const fresh = () => YAML.stringify(next, { lineWidth: 0 });
  if (!current?.trim()) return fresh();
  const doc = YAML.parseDocument(current);
  if (doc.errors.length || !YAML.isMap(doc.contents)) return fresh();
  const unknown = Object.entries(plain(doc.toJS()) as Record<string, unknown>).filter(([k]) => !['version', 'root', 'updated', 'written_by', 'hosts', 'repos'].includes(k));
  if (!wanted.hosts) doc.contents.delete('hosts');
  // Anchors and aliases tie distant parts together: a change in one place can move another.
  // If the result is not what was asked for, the file is written from scratch.
  try {
    syncMap(doc, doc.contents, wanted, true);
    sortMap(doc.contents.get('repos', true));
    const text = doc.toString({ lineWidth: 0 });
    const expected = bare(wanted);
    for (const [k, v] of unknown) expected[k] = v;
    if (isDeepStrictEqual(plain(YAML.parse(text)), plain(expected))) return text;
  } catch { /* written from scratch below */ }
  return YAML.stringify(Object.assign(bare<unknown>(wanted), Object.fromEntries(unknown)), { lineWidth: 0 });
}

const modeOf = (p: string): number | undefined => {
  try { return statSync(p).mode & 0o777; } catch { return undefined; }
};

/** Atomic, so an interrupted save never leaves half a file, and with the given permissions. */
function writeAtomic(p: string, text: string, mode: number): void {
  const tmp = `${p}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { encoding: 'utf8', mode, flag: 'wx' });
  chmodSync(tmp, mode);
  renameSync(tmp, p);
}

/** Writes the registry. A new file is for its owner only; an existing one keeps its permissions. */
export function saveRegistry(reg: Registry): string {
  const p = registryPath();
  mkdirSync(dirname(p), { recursive: true });
  refreshStatuses(reg);
  const names = Object.keys(reg.repos).sort((a, b) => a.localeCompare(b));
  const answers = bare<unknown>({});
  const factsOut = bare<unknown>({});
  for (const name of names) {
    const { answers: a, facts: f } = splitEntry(reg.repos[name]);
    // A repo with no decision on it has nothing to version: `status` alone is derived,
    // and the entry comes back from the cache at the next load. `scope` counts
    // here although it is not a judgement on the infrastructure: it is still a decision.
    const hasDecision = Object.keys(a).some((k) => k !== 'status');
    if (hasDecision) answers[name] = a;
    if (Object.keys(f).length) factsOut[name] = f;
  }
  const ordered: Registry = {
    version: 1,
    root: reg.root,
    updated: new Date().toISOString(),
    written_by: VERSION,
    // The inventory is declared by a human: it belongs with the answers.
    ...(Object.keys(reg.hosts ?? {}).length ? { hosts: reg.hosts } : {}),
    repos: answers as Registry['repos'],
  };
  const target = realFile(p);
  const mode = modeOf(target) ?? 0o600;
  writeAtomic(target, registryText(existsSync(target) ? readFileSync(target, 'utf8') : undefined, ordered), mode);

  // The cache is rebuildable, so a failed write here must not fail the save. It holds
  // remotes and paths: never readable by more people than the registry.
  try {
    const c = cachePath();
    writeAtomic(c, YAML.stringify({
      note: 'Evidence read from the disk, rebuilt by "git-infra scan". Do not commit it, do not edit it by hand.',
      updated: ordered.updated,
      repos: factsOut,
    }, { lineWidth: 0 }), (modeOf(c) ?? mode) & mode);
  } catch { /* the next scan rebuilds it */ }
  const st = statSync(p);
  // Memoize the WHOLE registry, not the stripped version just written: `ordered` has had
  // the facts split out into the cache file, and handing that back would serve entries
  // without path, remotes or evidence.
  cache = {
    path: p,
    mtimeMs: st.mtimeMs,
    size: st.size,
    reg: cloneRegistry({ ...reg, version: 1, updated: ordered.updated, written_by: ordered.written_by }),
  };
  return p;
}

/**
 * The panel, the MCP server and the CLI all write the whole file. Without a lock the
 * last writer silently wins and the other's answers are lost, so serialise them.
 */
function acquireLock(p: string, timeoutMs = 4000): () => void {
  const lock = `${p}.lock`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      return () => { try { rmSync(lock); } catch { /* already gone */ } };
    } catch {
      // A lock left behind by a killed process must not block everyone forever.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock);
      } catch { /* raced with the owner */ }
      if (Date.now() > deadline) throw new Error(`registry busy: ${lock} is not being released`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

/** Read-modify-write the registry under a lock, always on the freshest content. */
export function withRegistry<T>(mutate: (reg: Registry) => T): T {
  const p = registryPath();
  mkdirSync(dirname(p), { recursive: true });
  const release = acquireLock(realFile(p));
  try {
    cache = undefined; // Never mutate a stale copy: another process may have just written.
    const reg = loadRegistry();
    const open = Object.values(reg.repos).filter((e) => e.status !== 1);
    const result = mutate(reg);
    refreshStatuses(reg);
    // Declaring a machine can complete an environment: that is a confirmation too.
    for (const e of open) if (e.status === 1 && !e.confirmed_at) confirm(e);
    saveRegistry(reg);
    return result;
  } finally {
    release();
  }
}

const remoteIds = (e: RepoEntry): string[] => [...new Set((e.remotes ?? []).filter((r) => r.host && r.project).map((r) => `${r.host}/${r.project}`.toLowerCase()))];

/** The answers hold from now, and for the repo that has these remotes. */
export function confirm(entry: RepoEntry): void {
  entry.confirmed_at = new Date().toISOString();
  const ids = remoteIds(entry);
  if (ids.length) entry.confirmed_remotes = ids;
  else delete entry.confirmed_remotes;
}

/** The folder can hold another repo with the same name: then the answers are not about it. */
export function remotesChanged(entry: RepoEntry): string | undefined {
  const then = entry.confirmed_remotes ?? [];
  const now = remoteIds(entry);
  if (!then.length || !now.length || now.some((r) => then.includes(r))) return undefined;
  return `The answers were confirmed for ${then.join(', ')}, and the repo in this folder is ${now.join(', ')}: check that they still hold, then confirm them again.`;
}

export function getEntry(reg: Registry, name: string): RepoEntry | undefined {
  return reg.repos[name];
}

export function ensureEntry(reg: Registry, name: string): RepoEntry {
  const existing = reg.repos[name];
  if (existing) return existing;
  const fresh: RepoEntry = { status: 0 };
  reg.repos[name] = fresh;
  return fresh;
}

/** "app" or "GROUP/app", the two shapes the scan gives. Nothing that climbs out of the root. */
export function isRepoName(name: string): boolean {
  const parts = name.split('/');
  return parts.length <= 2 && parts.every((x) => x !== '' && x !== '.' && x !== '..');
}

/** In the registry, or at least a repo under the root that has not been scanned yet. */
export function repoExists(reg: Registry, name: string): boolean {
  return Boolean(reg.repos[name]) || (isRepoName(name) && isRepo(join(reg.root, name)));
}

/** Only an explicit path is a path: absolute, or starting with "." or "..". */
const isPathHint = (hint: string): boolean => isAbsolute(hint) || /^\.\.?($|[\\/])/.test(hint);

/**
 * Resolve a repo name from a name, a path, or the current directory.
 *
 * A name stays a name, whatever is in the current directory. Reading "docs" as the folder
 * docs/ of the repo you are in made `clear docs` delete the answers of that repo. And a
 * folder outside the root is not a repo of the registry, even if it has the same name.
 *
 * Only a name that was not given means the repo you are in. An empty one is a variable that
 * was not set, and `clear "$REPO"` must not delete the answers of whatever is around it.
 */
export function resolveRepoName(reg: Registry, hint?: string): string | undefined {
  const given = hint?.trim();
  if (given === '') throw new InputError('the name of the repo is empty: nothing was done');
  if (given && reg.repos[given]) return given;
  if (given && !isPathHint(given)) return given;

  const abs = resolve(given || process.cwd());
  // The root can be reached through a link (/tmp on macOS): the same folder then has two
  // paths, and the entries hold the one under the root as it was written.
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  const root = reg.root;
  const inside = [abs, real(abs)];
  const realRoot = real(root);
  if (real(abs).startsWith(realRoot + sep)) inside.push(join(root, real(abs).slice(realRoot.length + 1)));
  for (const p of inside) {
    for (const [name, entry] of Object.entries(reg.repos)) {
      if (entry.path && (entry.path === p || p.startsWith(entry.path + sep))) return name;
    }
  }
  // A repo under the root that was never scanned.
  for (const p of inside) {
    if (!p.startsWith(root + sep)) continue;
    const parts = p.slice(root.length + 1).split(sep);
    for (const name of [parts[0], parts.slice(0, 2).join('/')]) if (isRepo(join(root, name))) return name;
  }
  return undefined;
}
