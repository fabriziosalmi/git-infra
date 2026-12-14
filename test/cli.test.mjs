import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cli, converse, makeRoot } from './helpers.mjs';

/** A registry with two repos, ready for the CLI exercises. */
function setup() {
  const t = makeRoot();
  t.repo('app', {
    remotes: { origin: 'https://github.com/me/app.git' },
    files: { 'docker-compose.yml': 'services: {}\n', '.github/workflows/ci.yml': 'on: push\n' },
  });
  t.repo('other', { remotes: { origin: 'https://gitlab.example.com/me/other.git' } });
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  assert.equal(cli(env, 'scan').code, 0);
  return { t, env };
}

test('cli: a wrong field name is an explained error, not a stack trace', () => {
  const { env } = setup();
  const r = cli(env, 'set', 'app', '--made.up', 'x');
  assert.equal(r.code, 1, 'exits with code 1');
  assert.match(r.err, /no such field/);
  assert.doesNotMatch(r.err, /at .*\.js:\d+/, 'no stack trace for the user');
  assert.doesNotMatch(r.err, /throw|Error:\s*$/);
});

test('cli: the two forms of a flag are equivalent, and values with spaces stay whole', () => {
  const { env } = setup();
  assert.equal(cli(env, 'set', 'app', '--notes', 'with spaces and accents: café déjà vu').code, 0);
  assert.match(cli(env, 'status', 'app').out, /with spaces and accents: café déjà vu/);
  assert.equal(cli(env, 'set', 'app', '--notes=form with equals').code, 0);
  assert.match(cli(env, 'status', 'app').out, /form with equals/);
});

test('cli: a question and the ones it unlocks are answered in one invocation', () => {
  const { env } = setup();
  // ci.file exists only after ci.provider.
  const r = cli(env, 'set', 'app', '--ci.file', '.github/workflows/ci.yml', '--ci.provider', 'github.com', '--ci.deploy_stage', 'no');
  assert.equal(r.code, 0, r.err);
  const v = cli(env, 'status', 'app', '--json').json();
  assert.equal(v.ci.file, '.github/workflows/ci.yml');
  assert.equal(v.ci.provider, 'github.com');
});

test('cli: an environment is created, completed, removed', () => {
  const { env } = setup();
  cli(env, 'set', 'app', '--ci.provider', 'none');
  assert.equal(cli(env, 'set', 'app', '--envs.add', 'local').code, 0);
  assert.match(cli(env, 'set', 'app', '--envs.3.test', 'x').err, /environment 3 does not exist.*0=local/s);
  cli(env, 'set', 'app', '--envs.0.target', 'mac', '--envs.0.access', 'local', '--envs.0.test', 'npm test');
  assert.equal(cli(env, 'status', 'app', '--json').json().status, 1);
  assert.match(cli(env, 'test', 'app').out, /npm test/);
  assert.equal(cli(env, 'set', 'app', '--envs.remove', 'local').code, 0);
  assert.equal(cli(env, 'status', 'app', '--json').json().status, 0);
});

test('cli: destructive commands ask for permission or for the reason', () => {
  const { env } = setup();
  const reset = cli(env, 'reset');
  assert.equal(reset.code, 1);
  assert.match(reset.err, /--yes/);
  assert.equal(cli(env, 'reset', '--yes').code, 0);

  const exclude = cli(env, 'scope', '--exclude', 'app');
  assert.equal(exclude.code, 1);
  assert.match(exclude.err, /--reason/);
  assert.equal(cli(env, 'scope', '--exclude', 'app', '--reason', 'I do not release it').code, 0);
  assert.match(cli(env, 'status', 'app').out, /OUT OF SCOPE/);
});

test('cli: forget refuses while the folder is there, and does not discard answers silently', () => {
  const { t, env } = setup();
  cli(env, 'set', 'other', '--notes', 'human knowledge');
  assert.match(cli(env, 'forget', 'other').err, /still exists/);
  rmSync(`${t.root}/other`, { recursive: true, force: true });
  cli(env, 'scan');
  assert.match(cli(env, 'forget', 'other').err, /no scan can rebuild/);
  assert.equal(cli(env, 'forget', 'other', '--with-answers').code, 0);
  assert.equal(cli(env, 'status', 'other').code, 1, 'the entry is gone');
});

test('cli: --json is for a machine, not a text for humans', () => {
  const { env } = setup();
  const list = cli(env, 'list', '--json').json();
  assert.ok(Array.isArray(list) && list.length >= 2);
  assert.ok(list.every((r) => typeof r.name === 'string' && typeof r.status === 'number'));
  const s = cli(env, 'summary', '--json').json();
  for (const k of ['total', 'inScope', 'defined', 'candidates', 'unverified', 'gone']) {
    assert.equal(typeof s[k], 'number', `summary.${k} must be there`);
  }
  assert.match(cli(env, 'where', 'app', '--json').json().headline, /\w/);
});

test('cli: an unknown command or option is named, with the help, and exits with 2', () => {
  const { env } = setup();
  for (const [arg, phrase] of [['soup', /^git-infra: unknown command "soup"$/m], ['--soup', /^git-infra: unknown option "--soup"$/m]]) {
    const r = cli(env, arg);
    assert.equal(r.code, 2, `${arg}: a wrong invocation is not a failed command`);
    assert.match(r.err, phrase);
    assert.match(r.err, /git-infra scan/, 'with the list of commands');
    assert.equal(r.out, '', 'stdout is kept for data');
  }
  assert.equal(cli(env, 'status', 'does-not-exist').code, 1, 'a repo that does not exist is still 1');
  for (const args of [['help'], ['--help'], ['-h'], []]) {
    const r = cli(env, ...args);
    assert.equal(r.code, 0, 'but asking for help is not an error');
    assert.match(r.out, /git-infra scan/);
    assert.equal(r.err, '');
  }
});

test('cli: reset --yes REPO resets that repo and no other', () => {
  const { env } = setup();
  for (const r of ['app', 'other']) assert.equal(cli(env, 'set', r, '--notes', `knowledge about ${r}`).code, 0);
  const r = cli(env, 'reset', '--yes', 'app');
  assert.equal(r.code, 0, r.err);
  assert.equal(cli(env, 'status', 'app', '--json').json().notes, undefined);
  assert.equal(cli(env, 'status', 'other', '--json').json().notes, 'knowledge about other');
  assert.equal(cli(env, 'reset', 'does-not-exist', '--yes').code, 1, 'a typo is not a success');
});

test('cli: what the command would ignore exits with 2 and does not touch the registry', () => {
  const { t, env } = setup();
  cli(env, 'set', 'app', '--notes', 'human knowledge');
  const before = readFileSync(t.registry, 'utf8');
  for (const args of [
    ['reset', '--repo', 'app', '--yes'],
    ['reset', '--yes', 'app', 'other'],
    ['reset', '--yes=no'],
    ['clear', '--repo', 'app'],
    ['forget', 'app', '--with-answer'],
    ['list', '--candidate'],
    ['list', '--status', '2'],
    ['list', '--gone', 'yes'],
    ['list', '--kind'],
    ['status', '-json'],
    ['test', 'app', 'other'],
    ['scan', 'app'],
    ['summary', 'app'],
    ['set', 'app', '--notes'],
    ['set', 'app', '--notes', '--secrets', 'x'],
    ['decomm', 'app', '--notes', 'x'],
    ['scope', 'app', '--github', 'me'],
    ['scope', '--exclude', '--reason', 'x'],
    ['hosts', '--arch', 'arm64'],
    ['hosts', '--add', 'a', '--remove', 'b'],
    ['serve', '--port', 'eight-thousand'],
    ['serve', '--prot', '8000'],
    ['mcp', '--verbose'],
    ['scope'],
    ['scope', '--include', 'app', '--reason', 'why'],
    ['scope', '--include', 'app', '--exclude', 'other', '--reason', 'why'],
    ['scope', '--exclude', 'app', '--reason', 'why', '--github', 'me'],
    ['scope', '--github', 'me', '--pin'],
    ['decomm', 'app', '--undo', '--note', 'x'],
    ['set', 'app', '--notes', 'a', '--notes', 'b'],
  ]) {
    const r = cli(env, ...args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.out}${r.err}`);
    assert.match(r.err, /^git-infra: .*".+"/, args.join(' '));
    assert.equal(r.out, '', args.join(' '));
  }
  assert.equal(readFileSync(t.registry, 'utf8'), before);
  const help = cli(env, 'reset', '--yes', '--help');
  assert.equal(help.code, 0);
  assert.equal(readFileSync(t.registry, 'utf8'), before, 'asking for help does not run the command');
});

test('cli: a value arrives whole, empty deletes, and options also work before the repo', () => {
  const { env } = setup();
  cli(env, 'set', 'app', '--notes=make X=1 Y=2');
  assert.equal(cli(env, 'status', '--json', 'app').json().notes, 'make X=1 Y=2');
  cli(env, 'set', 'app', '--notes=--with-dashes');
  assert.equal(cli(env, 'status', 'app', '--json').json().notes, '--with-dashes');
  assert.equal(cli(env, 'set', 'app', '--notes', '').code, 0);
  assert.equal(cli(env, 'status', 'app', '--json').json().notes, undefined);

  cli(env, 'hosts', '--add', 'm1', '--note', 'a note', '--kind', 'vm');
  cli(env, 'hosts', '--add', 'm1', '--note', '');
  const m1 = cli(env, 'hosts', '--where', 'm1', '--json').json();
  assert.equal(m1.notes, undefined);
  assert.equal(m1.kind, 'vm', 'a field that is not passed stays');
});

test('cli: 0 is off and 1 is on, and --decomm 0 lists what is not decommissioned', () => {
  const { env } = setup();
  assert.equal(cli(env, 'decomm', '--undo', 'app').code, 0);
  cli(env, 'decomm', 'app', '--note', 'closed');
  const names = (...a) => cli(env, 'list', ...a, '--json').json().map((r) => r.name);
  assert.deepEqual(names('--decomm', '1'), ['app']);
  assert.deepEqual(names('--decomm'), ['app']);
  assert.deepEqual(names('--decomm', '0'), ['other']);
});

test('cli: --json answers JSON also from the commands that write', () => {
  const { t, env } = setup();
  for (const args of [
    ['set', 'app', '--notes', 'x'],
    ['clear', 'app'],
    ['decomm', 'app'],
    ['decomm', 'app', '--undo'],
    ['scope', '--exclude', 'app', '--reason', 'x'],
    ['scope', '--include', '--pin', 'app', '--reason', 'x'],
    ['hosts', '--add', 'm1'],
    ['hosts', '--link', 'm1'],
    ['hosts', '--remove', 'm1'],
    ['reset', 'app'],
  ]) {
    const r = cli(env, ...args, '--json');
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`);
    assert.equal(typeof r.json(), 'object', args.join(' '));
  }
  rmSync(`${t.root}/other`, { recursive: true, force: true });
  cli(env, 'scan');
  assert.equal(cli(env, 'forget', 'other', '--json').json().name, 'other');
});

test('cli: --version answers name and version even with a broken registry', () => {
  const { t, env } = setup();
  writeFileSync(t.registry, 'repos: [not: closed\n');
  assert.notEqual(cli(env, 'summary').code, 0, 'counter-check: whoever reads this registry fails');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const r = cli(env, '--version');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `git-infra ${pkg.version}\n`);
  assert.equal(r.err, '');
});

test('cli: the local API says when there is no token, and requires it when there is one', async () => {
  const { t, env } = setup();
  const { spawn } = await import('node:child_process');
  const port = 7800 + Math.floor(Math.random() * 90);
  const proc = spawn(process.execPath, [new URL('../dist/index.js', import.meta.url).pathname, 'serve', '--port', String(port)], {
    env: { ...process.env, ...env, GIT_INFRA_TOKEN: 'test-secret' },
  });
  let out = '';
  proc.stdout.on('data', (c) => { out += c; });
  try {
    await new Promise((r) => setTimeout(r, 900));
    assert.match(out, /Protected by GIT_INFRA_TOKEN/, 'declared at startup');

    const without = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(without.status, 401);
    const wrong = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: 'Bearer other' } });
    assert.equal(wrong.status, 401);
    const right = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: 'Bearer test-secret' } });
    assert.equal(right.status, 200);
    assert.equal((await right.json()).ok, true);
  } finally { proc.kill(); }
  assert.ok(t.root);
});

test('cli: scan --repo with a name that is not on the disk exits with 1', () => {
  const { env } = setup();
  const r = cli(env, 'scan', '--repo', 'nope');
  assert.deepEqual([r.code, r.out], [1, '']);
  assert.match(r.err, /Repo not found on the disk/);
  assert.equal(cli(env, 'scan', '--repo', 'app').code, 0);
});

test('cli: "-h" as a value is the value, not a request for help', () => {
  const { env } = setup();
  assert.equal(cli(env, 'set', 'app', '--notes', '-h').code, 0);
  assert.equal(cli(env, 'status', 'app', '--json').json().notes, '-h');
  for (const args of [['set', 'app', '-h'], ['set', 'app', '--json', '-h'], ['serve', '--help'], ['serve', '-h'], ['set', '--notes=x', '-h']]) {
    const r = cli(env, ...args);
    assert.equal(r.code, 0, args.join(' '));
    assert.match(r.out, /git-infra scan/, args.join(' '));
  }
});

test('cli: scope --include says what it did', () => {
  const { env } = setup();
  cli(env, 'scope', '--exclude', 'app', '--reason', 'not mine');
  assert.match(cli(env, 'scope', '--include', 'app').out, /put back in scope \(it was out: not mine\)/);
  assert.match(cli(env, 'scope', '--include', 'app').out, /was already in scope\.$/m);
  cli(env, 'scope', '--include', 'app', '--pin', '--reason', 'mine');
  assert.match(cli(env, 'scope', '--include', 'app').out, /was already in scope\. The judgement on it was dropped \(mine\)/);
});

test('cli: ask refuses a repo that does not exist, instead of losing the answers', async () => {
  const { env } = setup();
  const r = await converse(env, ['ask', 'nope'], ['none']);
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.match(cli(env, 'ask', 'nope').err, /Repo not found/);
});

test('cli: ask to the end fills in the repo', async () => {
  const { env } = setup();
  const r = await converse(env, ['ask', 'other'], ['none', 'vault', '-', '.', 'lab', 'lxc on node1', 'ssh node1', 'amd64', 'docker', 'rsync', 'make e2e', 'no', '-']);
  assert.equal(r.code, 0, r.out);
  const v = cli(env, 'status', 'other', '--json').json();
  assert.equal(v.status, 1);
  assert.equal(v.envs[0].test, 'make e2e');
  assert.deepEqual(v.skipped, ['runbook', 'envs.add']);
});

for (const signal of [undefined, 'SIGINT']) {
  test(`cli: an interview interrupted by ${signal ?? 'the end of the input'} keeps the answers already given`, async () => {
    const { env } = setup();
    const r = await converse(env, ['ask', 'other'], ['none', 'in the vault', 'docs/ops.md'], signal);
    const v = cli(env, 'status', 'other', '--json').json();
    assert.deepEqual([v.ci?.provider, v.secrets, v.runbook], ['none', 'in the vault', 'docs/ops.md']);
    if (!signal) {
      assert.equal(r.code, 1);
      assert.match(r.out, /Interrupted\. Answers saved: 3\./);
    }
  });
}
