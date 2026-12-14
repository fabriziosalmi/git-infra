import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Mcp, cli, makeRoot } from './helpers.mjs';

function setup() {
  const t = makeRoot();
  t.repo('app', {
    remotes: { origin: 'https://github.com/me/app.git' },
    files: { 'docker-compose.yml': 'services: {}\n', '.github/workflows/ci.yml': 'on: push\n', 'Makefile': 'test:\n\techo ok\n' },
  });
  t.repo('dead', { remotes: { origin: 'https://github.com/me/dead.git' } });
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  cli(env, 'scan');
  return { t, env };
}

test('mcp: the handshake exposes the tools and the instructions', async () => {
  const { env } = setup();
  const m = new Mcp(env);
  try {
    const info = await m.start();
    assert.equal(info.serverInfo.name, 'git-infra');
    // The instructions are the contract with a model that has never seen this registry.
    assert.match(info.instructions ?? '', /infra_where_to_test/);
    assert.match(info.instructions ?? '', /Never invent|never invent/);

    const { result } = await m.send('tools/list');
    const names = result.tools.map((x) => x.name);
    for (const expected of ['infra_where_to_test', 'infra_where', 'infra_status', 'infra_list', 'infra_scan',
      'infra_interview', 'infra_answer', 'infra_decommission', 'infra_clear', 'infra_summary']) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }
    for (const tool of result.tools) {
      assert.ok((tool.description ?? '').length > 40, `${tool.name}: description too thin to guide a model`);
      assert.equal(tool.inputSchema.type, 'object', `${tool.name}: missing schema`);
    }
  } finally { m.stop(); }
});

test('mcp: the whole round, from "I do not know where to test it" to status 1', async () => {
  const { env } = setup();
  const m = new Mcp(env);
  try {
    await m.start();

    const before = await m.call('infra_where_to_test', { repo: 'app' });
    assert.match(before.data.answer, /No environment declared/, 'it says that it does not know');
    assert.match(before.data.answer, /Ask the user/, 'and says what to do instead of inventing');

    const interview = await m.call('infra_interview', { repo: 'app' });
    const q = interview.data.pending.find((x) => x.id === 'ci.provider');
    assert.equal(q.suggestion, 'github.com', 'the suggestion comes from the remotes, not from a guess');
    assert.ok(q.research, 'and the question says where to look to draft a proposal');

    // answering ci.provider must unlock the CI questions, in the same response
    const r1 = await m.call('infra_answer', { repo: 'app', answers: { 'ci.provider': 'github.com' } });
    const after = r1.data.next_questions.map((x) => x.id);
    assert.ok(after.includes('ci.file'), 'next_questions contains what was just unlocked');

    await m.call('infra_answer', { repo: 'app', answers: { 'ci.file': '.github/workflows/ci.yml', 'ci.deploy_stage': 'no' } });
    await m.call('infra_answer', { repo: 'app', answers: { 'envs.add': 'local' } });
    const r2 = await m.call('infra_answer', {
      repo: 'app',
      answers: { 'envs.0.target': 'mac', 'envs.0.access': 'local', 'envs.0.test': 'make test' },
    });
    assert.equal(r2.data.repo.status, 1);

    const then = await m.call('infra_where_to_test', { repo: 'app' });
    assert.match(then.data.answer, /make test/);
    assert.equal(then.data.targets[0].env, 'local');
  } finally { m.stop(); }
});

test('mcp: an error comes back as a tool error, not as a server crash', async () => {
  const { env } = setup();
  const m = new Mcp(env);
  try {
    await m.start();
    const unknown = await m.call('infra_made_up', {});
    assert.ok(unknown.isError);
    assert.match(unknown.text, /unknown/i);

    const badField = await m.call('infra_answer', { repo: 'app', answers: { 'envs.9.test': 'x' } });
    assert.ok(badField.isError);
    assert.match(badField.text, /environment 9 does not exist/, 'with the useful message, not a "generic error"');

    // and the server is still alive after two errors in a row
    const alive = await m.call('infra_summary', {});
    assert.equal(typeof alive.data.total, 'number');
  } finally { m.stop(); }
});

test('mcp: a decommissioned repo answers that it must not be released, and stops asking questions', async () => {
  const { env } = setup();
  const m = new Mcp(env);
  try {
    await m.start();
    await m.call('infra_decommission', { repo: 'dead', note: 'replaced' });
    const w = await m.call('infra_where_to_test', { repo: 'dead' });
    assert.match(w.data.answer, /must not be tested/);
    const i = await m.call('infra_interview', { repo: 'dead' });
    assert.equal(i.data.pending.length, 0);

    const list = await m.call('infra_list', {});
    assert.ok(!list.data.some((r) => r.name === 'dead'), 'out of the normal lists');
    const retired = await m.call('infra_list', { decommissioned: true });
    assert.deepEqual(retired.data.map((r) => r.name), ['dead']);
  } finally { m.stop(); }
});

test('mcp: the default repo is that of the working directory', async () => {
  const { t, env } = setup();
  // the server resolves an omitted repo from the cwd of its own process, not from a parameter
  const m = new Mcp(env, `${t.root}/app`);
  try {
    await m.start();
    const w = await m.call('infra_where', {});
    assert.equal(w.data.name, 'app', 'without an explicit repo it answers about that of the directory');
    const t2 = await m.call('infra_where_to_test', {});
    assert.equal(t2.data.name, 'app');
  } finally { m.stop(); }
});

test('mcp: what is not text is refused, not stored', async () => {
  const { env } = setup();
  const m = new Mcp(env);
  try {
    await m.start();
    for (const args of [{ answers: { notes: { a: 1 } } }, { answers: { notes: [{ a: 1 }] } }, { answers: { notes: null } }, { answers: '{"notes":"x"}' }, { answers: {}, skip: 'notes' }, { answers: {}, skip: ['n'] }]) {
      const r = await m.call('infra_answer', { repo: 'app', ...args });
      assert.ok(r.isError, JSON.stringify(args));
    }
    const v = (await m.call('infra_status', { repo: 'app' })).data;
    assert.deepEqual([v.notes, v.skipped], [undefined, undefined]);
    await m.call('infra_answer', { repo: 'app', answers: { notes: 5 } });
    assert.equal((await m.call('infra_status', { repo: 'app' })).data.notes, '5', 'a number is a text');
  } finally { m.stop(); }
});

test('mcp: infra_scan says what it scans, and the old filter name still works', async () => {
  const { env } = setup();
  const m = new Mcp(env);
  try {
    await m.start();
    const tools = (await m.send('tools/list')).result.tools;
    assert.match(tools.find((x) => x.name === 'infra_scan').inputSchema.properties.repo.description, /If omitted, ALL/);
    assert.equal((await m.call('infra_scan')).data.scanned, 2);
    assert.match((await m.call('infra_scan', { repo: 'nope' })).data.error, /not found/);
    await m.call('infra_answer', { repo: 'dead', answers: { 'ci.provider': 'none' } });
    for (const k of ['without_env', 'senza_ambiente']) assert.deepEqual((await m.call('infra_list', { [k]: true })).data.map((r) => r.name), ['dead'], k);
    assert.match((await m.call('infra_interview', { repo: 'nope' })).data.error, /not found/);
  } finally { m.stop(); }
});

test('mcp: an argument the tool does not have, or of another type, changes nothing', async () => {
  const { t, env } = setup();
  cli(env, 'set', 'app', '--notes', 'of app');
  const before = readFileSync(t.registry, 'utf8');
  // The server is started inside a repo: what is ignored would fall on that one.
  const m = new Mcp(env, join(t.root, 'app'));
  try {
    await m.start();
    for (const [tool, args] of [
      ['infra_clear', { repo_name: 'dead' }], ['infra_clear', { repo: ['dead'] }], ['infra_clear', { repo: '' }], ['infra_clear', { repo: null }], ['infra_clear', { repo: 1 }],
      ['infra_answer', { name: 'dead', answers: { notes: 'x' } }], ['infra_answer', { repo: ['dead'], answers: { notes: 'x' } }], ['infra_answer', { repo: 'app' }], ['infra_answer', { answers: [] }],
      ['infra_decommission', { repo: 'app', undo: 'false' }], ['infra_decommission', { repo: '  ' }], ['infra_list', { status: '1' }], ['infra_list', { status: 2 }], ['infra_scan', { path: 'app' }], ['infra_summary', { x: 1 }],
    ]) {
      const { result } = await m.send('tools/call', { name: tool, arguments: args });
      assert.equal(result.isError, true, `${tool} ${JSON.stringify(args)}`);
      assert.match(result.content[0].text, /nothing was done/);
      assert.equal(readFileSync(t.registry, 'utf8'), before, `${tool} ${JSON.stringify(args)}`);
    }
    assert.equal((await m.call('infra_status', {})).data.name, 'app', 'with no name it is the repo of the directory');
    assert.equal((await m.call('infra_list', { status: 0 })).data.length, 2);
  } finally { m.stop(); }
});
