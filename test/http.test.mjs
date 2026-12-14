import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { BIN, Mcp, cli, makeRoot } from './helpers.mjs';

const freePort = () => new Promise((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); });
});

/** Raw request, because fetch() does not let a test choose Host and Origin. */
const ask = (port, { method = 'GET', path = '/health', headers = {}, body } = {}) => new Promise((done, fail) => {
  const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; }).on('end', () => done({ code: res.statusCode, text }));
  });
  r.on('error', fail);
  r.end(body);
});

async function served(extraEnv, run) {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://git.example.com/me/app.git' } });
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root, GIT_INFRA_TOKEN: '', ...extraEnv };
  cli(env, 'scan');
  const port = await freePort();
  const proc = spawn(process.execPath, [BIN, 'serve', '--port', String(port)], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((done, fail) => { proc.stdout.once('data', done); proc.once('exit', () => fail(new Error('the server did not start'))); });
    await run({ port, proc, registry: () => readFileSync(t.registry, 'utf8') });
  } finally { proc.kill(); }
}

const write = (headers) => ({ method: 'POST', path: '/repos/app', headers, body: '{"notes":"planted"}' });

test('http: a web page cannot write to the registry', () => served({}, async ({ port, registry }) => {
  for (const origin of ['https://evil.example', 'null', 'http://127.0.0.1:1', `https://127.0.0.1:${port}`]) {
    const r = await ask(port, write({ origin, 'content-type': 'text/plain' }));
    assert.equal(r.code, 403, `Origin ${origin}`);
  }
  assert.doesNotMatch(registry(), /planted/);
}));

test('http: a name that resolves to this machine is not enough to read', () => served({}, async ({ port }) => {
  for (const host of ['evil.example', `evil.example:${port}`, '127.0.0.1.evil.example', `localhost:${port}.evil.example`]) {
    const r = await ask(port, { headers: { host } });
    assert.equal(r.code, 403, `Host ${host}`);
    assert.doesNotMatch(r.text, /registry/);
  }
}));

test('http: what a page loads without an Origin is refused too', () => served({}, async ({ port }) => {
  // <img>, <script> and links: the browser sends no Origin, but says where they come from.
  for (const site of ['cross-site', 'same-site']) {
    assert.equal((await ask(port, { path: '/repos', headers: { 'sec-fetch-site': site } })).code, 403, site);
  }
  for (const site of ['none', 'same-origin']) {
    assert.equal((await ask(port, { path: '/repos', headers: { 'sec-fetch-site': site } })).code, 200, site);
  }
}));

test('http: a body that cannot be used is an error, and nothing is done', () => served({}, async ({ port, registry }) => {
  const before = registry();
  for (const [path, body] of [['/repos/app', '{"notes": broken'], ['/repos/app', 'null'], ['/repos/app', '["x"]'], ['/repos/app', ''], ['/repos/app', '{"notes":{"a":1}}'],
    ['/repos/app', '{"answers":{},"skip":"notes"}'], ['/repos/app', '{"made.up":"x"}'], ['/scan', 'garbage'], ['/scan', '{"repo":5}']]) {
    const r = await ask(port, { method: 'POST', path, body });
    assert.equal(r.code, 400, `${path} ${body}: ${r.text}`);
  }
  assert.equal((await ask(port, { path: '/repos/%E0' })).code, 400);
  assert.equal(registry(), before);
  assert.equal((await ask(port, { method: 'POST', path: '/scan' })).code, 200, 'without a body the scan is of everything');
}));

test('http: a body over 1 MB is refused, and the server goes on', () => served({}, async ({ port, registry }) => {
  const big = JSON.stringify({ notes: 'x'.repeat(1024 * 1024) });
  // The connection can close while the client is still sending: that is a refusal too.
  const r = await ask(port, { method: 'POST', path: '/repos/app', body: big }).catch((e) => ({ code: e.code }));
  assert.ok([413, 'ECONNRESET', 'EPIPE'].includes(r.code), String(r.code));
  assert.doesNotMatch(registry(), /xxxx/);
  assert.equal((await ask(port, { method: 'POST', path: '/repos/app', body: JSON.stringify({ notes: 'x'.repeat(1000 * 1000) }) })).code, 200, 'just below passes');
}));

test('http: a repo that does not exist is 404 on every route', () => served({}, async ({ port }) => {
  for (const [method, path] of [['GET', '/repos/nope'], ['GET', '/repos/nope/where'], ['GET', '/repos/nope/interview'], ['POST', '/repos/nope/clear']]) {
    assert.equal((await ask(port, { method, path })).code, 404, `${method} ${path}`);
  }
  assert.equal((await ask(port, { method: 'POST', path: '/repos/__proto__', body: '{"notes":"planted"}' })).code, 404);
  assert.equal((await ask(port, { method: 'POST', path: '/scan', body: '{"repo":"nope"}' })).code, 404);
  for (const path of ['/repos/app/where', '/repos/app/interview']) assert.equal((await ask(port, { path })).code, 200);
}));

test('http: the old name of the without_env filter is still accepted', () => served({}, async ({ port }) => {
  const count = async (q) => JSON.parse((await ask(port, { path: `/repos?${q}=1` })).text).length;
  for (const q of ['without_env', 'senza_ambiente']) assert.equal(await count(q), 0, `${q}: nobody has judged it yet`);
  await ask(port, { method: 'POST', path: '/repos/app', body: '{"ci.provider":"none"}' });
  for (const q of ['without_env', 'senza_ambiente']) assert.equal(await count(q), 1, q);
}));

test('http: a port in use is said in one line, and 0 takes a free one that answers', () => served({}, async ({ port }) => {
  const t = makeRoot();
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  const busy = cli(env, 'serve', '--port', String(port));
  assert.equal(busy.code, 1);
  assert.match(busy.err, /^git-infra: port \d+ is already in use\..*\n$/);

  const proc = spawn(process.execPath, [BIN, 'serve', '--port', '0'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const line = await new Promise((done) => { proc.stdout.once('data', (c) => done(String(c))); });
    const free = Number(/127\.0\.0\.1:(\d+)/.exec(line)[1]);
    assert.notEqual(free, 0, line);
    assert.equal((await ask(free)).code, 200);
  } finally { proc.kill(); }
}));

test('http: local clients keep working, by address and by name', () => served({}, async ({ port, registry }) => {
  assert.equal((await ask(port)).code, 200);
  assert.equal((await ask(port, { headers: { host: `LOCALHOST:${port}` } })).code, 200);
  assert.equal((await ask(port, write({ origin: `http://127.0.0.1:${port}` }))).code, 200, 'same origin');
  assert.equal((await ask(port, write({}))).code, 200, 'curl sends no Origin');
  assert.match(registry(), /planted/);
}));

test('http: with a token, only the right one passes', () => served({ GIT_INFRA_TOKEN: 'a-made-up-value' }, async ({ port }) => {
  const as = async (authorization) => (await ask(port, { headers: authorization ? { authorization } : {} })).code;
  assert.equal(await as(), 401);
  assert.equal(await as('Bearer b-made-up-value'), 401);
  assert.equal(await as('Bearer a-made-up-value '.trim()), 200);
  assert.equal(await as('Bearer a-made-up-valu'), 401);
}));

test('http: a non-ASCII token does not let a wrong guess stop the server', () => served({ GIT_INFRA_TOKEN: 'perché' }, async ({ port, proc }) => {
  assert.equal((await ask(port, { headers: { authorization: 'Bearer abcdef' } })).code, 401);
  assert.equal((await ask(port, { headers: { authorization: 'Bearer abcdef' } })).code, 401, 'still answering');
  assert.equal(proc.exitCode, null);
}));

test('mcp: the server announces the version of the package', async () => {
  const t = makeRoot();
  const m = new Mcp({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  try {
    const info = await m.start();
    assert.equal(info.serverInfo.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version);
  } finally { m.stop(); }
});

test('http: what would be ignored is refused', () => served({}, async ({ port, registry }) => {
  const post = (path, body, method = 'POST') => ask(port, { method, path, body: body && JSON.stringify(body) });
  const before = registry();
  for (const [r, code] of [
    [await post('/repos/app', { answers: { runbook: 'r' }, notes: 'lost?' }), 400], [await post('/repos/app/where', { notes: 'x' }), 405], [await post('/repos/app/interview', { notes: 'x' }), 405],
    [await post('/repos/app/clear', undefined, 'GET'), 405], [await post('/repos/app', undefined, 'DELETE'), 405], [await post('/repos/%20/clear'), 400], [await post('/repos/%20', { notes: 'x' }), 400],
    [await post('/scan', { repo: '' }), 400], [await ask(port, { path: '/repos?status=x' }), 400],
  ]) assert.equal(r.code, code, r.text);
  assert.equal(registry(), before);
  assert.equal((await post('/repos/app', { answers: { runbook: 'r' }, skip: ['notes'] })).code, 200);
  assert.equal((await post('/repos/app', { notes: 'kept' }, 'PATCH')).code, 200);
  assert.match(registry(), /notes: kept/);
}));
