import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, loadCore, makeRoot } from './helpers.mjs';

const ready = { 'ci.provider': 'none', 'envs.add': 'lab' };
const described = { 'envs.0.target': 'lxc', 'envs.0.access': 'ssh lab', 'envs.0.test': 'make e2e' };

async function start(...names) {
  const t = makeRoot();
  for (const n of names) t.repo(n, { remotes: { origin: `https://gitlab.example.com/me/${n.replace('/', '-')}.git` } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  return { t, core };
}

test('status: a repo that comes back from decommissioned has its old status', async () => {
  const { core } = await start('app');
  core.answer('app', ready);
  core.answer('app', described);
  core.decommission('app', 'a mistake');
  assert.equal(core.decommission('app', undefined, true).status, 1);
  assert.equal(core.show('app').status, 1);
  assert.match(core.where('app').headline, /^Infra defined/);
});

test('status: a placeholder is not a test command', async () => {
  const { t, core } = await start('app');
  core.answer('app', ready);
  core.answer('app', described);
  const none = ['', '   ', '\t\n', 'TODO', 'to do', 'todo!', 'TBD', 'fixme', '?', '???', '-', '...', '\u2014', '\u2026', 'n/a', 'N/A', 'na', 'none', 'No', 'unknown', 'to be defined', 'manual', 'da definire', 'boh', 'nessuno',
    'TODO: write it', 'TODO write it', 'todo, ask', 'tbd, see wiki', 'n.a.', 'no tests', 'no tests yet', 'not available', 'to be defined by ops', '<command>'];
  for (const v of none) {
    const r = core.answer('app', { 'envs.0.test': v });
    assert.equal(r.status, 0, JSON.stringify(v));
    assert.deepEqual(r.missing, ['envs.0.test'], JSON.stringify(v));
    assert.match(core.whereToTest('app').answer, /none says how to test/, JSON.stringify(v));
    assert.ok(core.interview('app').pending.some((q) => q.id === 'envs.0.test'), `${JSON.stringify(v)} is asked again`);
    assert.equal(core.answer('app', described).status, 1);
  }
  // Real commands that look like one of those words stay commands.
  for (const v of ['make', 'true', './todo.sh', 'todo-app --self-test', 'npm test', 'node -e 0', 'nox', 'task none', 'todo check', 'TODO/run.sh', 'no-mistakes test', 'cat <in >out', 'xxx --version', 'make e2e\nmake smoke']) {
    assert.equal(core.answer('app', { 'envs.0.test': v }).status, 1, v);
    assert.equal(core.whereToTest('app').targets[0].test, v);
  }
  // The other required fields cannot be a placeholder either, but "no" and "none" answer them.
  assert.deepEqual(core.answer('app', { 'envs.0.target': 'TBD' }).missing, ['envs.0.target']);
  assert.equal(core.answer('app', { 'envs.0.target': 'none' }).status, 1);
  // One written by an older version, or by hand, is read the same way.
  writeFileSync(t.registry, `version: 1\nroot: ${t.root}\nrepos:\n  app:\n    status: 1\n    ci: { provider: none }\n    envs: [{ name: lab, target: lxc, access: ssh, test: TODO }]\n`);
  const again = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  assert.equal(again.show('app').status, 0);
  assert.equal(again.whereToTest('app').status, 0);
});

test('status: it follows the machine the environment is linked to', async () => {
  const { core } = await start('app');
  core.setHost('box', { kind: 'LXC', access: 'ssh box' });
  core.answer('app', ready);
  assert.equal(core.answer('app', { 'envs.0.host': 'box', 'envs.0.test': 'make e2e' }).status, 1);

  core.setHost('box', { access: '' });
  assert.deepEqual(core.show('app').missing, ['envs.0.access']);
  assert.equal(core.show('app').status, 0, 'nobody can reach it any more');
  assert.deepEqual(core.list({ status: 1 }), []);

  core.setHost('box', { access: 'ssh box' });
  assert.equal(core.show('app').status, 1);
});

test('status: a wrong one left in the file by an old version is not believed', async () => {
  const { t } = await start('app');
  writeFileSync(t.registry, `version: 1\nroot: ${t.root}\nwritten_by: 0.1.2\nhosts:\n  box: { kind: LXC }\nrepos:\n  app:\n    status: 1\n    ci: { provider: none }\n    envs: [{ name: lab, host: box, test: make e2e }]\n`);
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  assert.equal(core.show('app').status, 0);
  assert.equal(core.whereToTest('app').status, 0);
  assert.equal(core.interview('app').status, 0);
  assert.equal(core.summary().defined, 0);
  assert.equal(core.loadRegistry().repos.app.status, 0, 'for every reader of the file');
});

test('status: "no environment to be tested in" is never said of a repo that has one', async () => {
  const { core } = await start('app');
  core.answer('app', { 'envs.add': 'lab', ...described });
  const w = core.where('app');
  assert.match(w.headline, /PARTLY defined: environments: lab\. Still missing: ci\.provider/);
  assert.equal(core.show('app').judged_no_env, false);
  assert.equal(core.show('app').candidate, true, 'it is still to be completed');
  assert.equal(core.summary().judgedNoEnv, 0);
  assert.equal(core.answer('app', { 'ci.provider': 'none', 'envs.0.test': '' }).judged_no_env, false, 'nor when the CI question is closed');
});

test('status: a note or a runbook is not a judgement on where the repo is tested', async () => {
  const { core } = await start('app');
  assert.equal(core.answer('app', { runbook: 'docs/ops.md', notes: 'watch the disk' }).judged_no_env, false);
  assert.doesNotMatch(core.where('app').headline, /Judged/);
  assert.equal(core.answer('app', {}, ['envs.add']).judged_no_env, true, 'saying that there is no environment is');
});

test('status: a skipped question follows its environment, and does not silence the next one', async () => {
  const { core } = await start('app');
  core.answer('app', { 'ci.provider': 'none', 'envs.add': ['a', 'b'] });
  core.answer('app', { 'envs.0.target': 'x', 'envs.0.access': 'x', 'envs.0.test': 'run-a', 'envs.1.target': 'x', 'envs.1.access': 'x' }, ['envs.1.test']);
  assert.equal(core.show('app').status, 1);
  core.answer('app', { 'envs.remove': 'b' });
  core.answer('app', { 'envs.add': 'prod' });
  const v = core.answer('app', { 'envs.1.target': 'x', 'envs.1.access': 'x' });
  assert.deepEqual([v.status, v.missing], [0, ['envs.1.test']], 'nobody skipped the question about prod');

  core.answer('app', {}, ['envs.1.arch']);
  core.answer('app', { 'envs.remove': 'a' });
  assert.deepEqual(core.show('app').skipped, ['envs.0.arch'], 'prod is now the first one');
});

test('status: a skip left behind by an old version does not touch a new environment', async () => {
  const { t } = await start('app');
  writeFileSync(t.registry, `version: 1\nroot: ${t.root}\nrepos:\n  app:\n    status: 1\n    ci: { provider: none }\n    envs: [{ name: a, target: x, access: x, test: x }]\n    skipped: [envs.1.test]\n`);
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  assert.equal(core.show('app').status, 1);
  assert.ok(core.answer('app', { 'envs.add': 'prod' }).missing.includes('envs.1.test'));
});

test('decomm: --undo holds against the archive that is still there, a newer archive counts', async () => {
  const { t, core } = await start('old');
  mkdirSync(join(t.root, 'decomm'));
  writeFileSync(join(t.root, 'decomm', 'old-decomm-2026-01-01.zip'), 'PK');
  await core.scan();
  assert.ok(core.show('old').decommissioned);
  core.decommission('old', undefined, true);
  await core.scan();
  assert.equal(core.show('old').decommissioned, undefined);
  assert.equal(core.show('old').judged_no_env, false, 'and this is not an answer about its infra');

  core.decommission('old', 'now for real');
  assert.equal(core.show('old').archive_ignored, undefined);
});

test('decomm: an archive retires only the repo it can be about', async () => {
  const { t, core } = await start('other', 'GRP/other', 'GRP/single', 'A/twin', 'B/twin', 'B/named');
  mkdirSync(join(t.root, 'decomm'));
  for (const n of ['other', 'single', 'twin', 'B-named']) writeFileSync(join(t.root, 'decomm', `${n}-decomm-2026-01-01.zip`), 'PK');
  await core.scan();
  const retired = core.list({ decommissioned: true }).map((v) => v.name).sort();
  assert.deepEqual(retired, ['B/named', 'GRP/single', 'other']);
});

test('names: a name is not the folder with that name inside the repo you are in', async () => {
  const { t, core } = await start('app');
  mkdirSync(join(t.root, 'app', 'docs'));
  core.answer('app', { notes: 'precious' });
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  const inApp = (...args) => cli(env, { cwd: join(t.root, 'app') }, ...args);
  for (const args of [['clear', 'docs'], ['reset', 'docs'], ['test', 'docs'], ['set', 'docs', '--notes', 'x']]) {
    assert.equal(inApp(...args).code, 1, args.join(' '));
  }
  assert.equal(cli(env, 'status', 'app', '--json').json().notes, 'precious');
  assert.match(inApp('test', './docs').out, /^app /, 'an explicit path still works');
  assert.match(inApp('test').out, /^app /);
});

test('names: a folder elsewhere with the same name is not the repo of the registry', async () => {
  const { t, core } = await start('app');
  core.answer('app', { notes: 'precious' });
  const away = makeRoot().repo('app');
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  assert.equal(cli(env, { cwd: away }, 'test').code, 1);
  assert.equal(cli(env, { cwd: away }, 'set', '.', '--notes', 'x').code, 1);
  assert.equal(core.show('app').notes, 'precious');
  assert.match(readFileSync(t.registry, 'utf8'), /precious/);
});

test('names: a repo under the root that was not scanned yet is found from inside it', async () => {
  const { t, core } = await start('app');
  t.repo('GRP/fresh');
  const before = process.cwd();
  process.chdir(join(t.root, 'GRP', 'fresh'));
  try { assert.equal(core.interview()?.name, 'GRP/fresh'); } finally { process.chdir(before); }
  assert.equal(core.interview('GRP/../app'), undefined, 'a name does not climb');
});

test('status: a decommissioned repo is at 0, whatever its answers say', async () => {
  const { core } = await start('app');
  core.answer('app', ready);
  core.answer('app', described);
  assert.equal(core.decommission('app').status, 0);
  assert.equal(core.show('app').status, 0);
  assert.equal(core.loadRegistry().repos.app.status, 0);
  assert.deepEqual(core.whereToTest('app').targets, []);
});

test('status: a repo whose folder is gone is not one to test before a release', async () => {
  const { t, core } = await start('app');
  core.answer('app', ready);
  core.answer('app', described);
  rmSync(join(t.root, 'app'), { recursive: true });
  await core.scan();
  const r = core.whereToTest('app');
  assert.equal(r.status, 0);
  assert.match(r.answer, /no longer exists \(missing since/);
  assert.match(r.answer, /lab: make e2e/, 'what a human wrote is still said');
  // Back on the disk and not scanned yet: the folder is what counts.
  t.repo('app');
  assert.equal(core.whereToTest('app').status, 1);
});

test('status: another repo with the same name does not inherit the answers in silence', async () => {
  const { t, core } = await start('app');
  core.answer('app', ready);
  core.answer('app', described);
  await core.scan();
  assert.doesNotMatch(core.whereToTest('app').answer, /WARNING/);
  t.repo('app', { remotes: { origin: 'https://gitlab.example.com/stranger/app.git' } });
  await core.scan();
  for (const said of [core.whereToTest('app').answer, core.where('app').warnings.join()]) {
    assert.match(said, /confirmed for gitlab\.example\.com\/me\/app, and the repo in this folder is gitlab\.example\.com\/stranger\/app/);
  }
  // A human who confirms the answers again settles it.
  core.answer('app', described);
  assert.doesNotMatch(core.whereToTest('app').answer, /WARNING/);
  // One more remote, or the same one written in another way, is the same repo.
  t.repo('app', { remotes: { origin: 'git@gitlab.example.com:Stranger/app.git', mirror: 'https://github.com/me/app' } });
  await core.scan();
  assert.doesNotMatch(core.whereToTest('app').answer, /WARNING/);
});

test('names: an empty name is refused, and is never the repo you are in', async () => {
  const { t, core } = await start('app', 'other');
  core.answer('app', ready);
  core.answer('app', described);
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  const before = readFileSync(t.registry, 'utf8');
  const cwd = join(t.root, 'app');
  for (const args of [['clear', ''], ['clear', ' '], ['set', '', '--notes', 'x'], ['decomm', ''], ['reset', ''], ['reset', '', '--yes'], ['forget', ''], ['scan', '--repo', ''], ['status', ''], ['test', ''], ['where', ''], ['scope', '--include', ''], ['scope', '--exclude', '', '--reason', 'x']]) {
    const r = cli(env, { cwd }, ...args);
    assert.notEqual(r.code, 0, args.join(' '));
    assert.equal(r.out, '', args.join(' '));
    assert.equal(readFileSync(t.registry, 'utf8'), before, args.join(' '));
  }
  assert.equal(cli(env, { cwd }, 'status').code, 0, 'with no name it is the repo you are in');
});

test('ask: an answer does not land on another environment when one is removed meanwhile', async () => {
  const { core } = await start('app');
  core.answer('app', { 'ci.provider': 'none', 'envs.add': ['a', 'b', 'c'] });
  const q = core.interview('app').pending.find((x) => x.id === 'envs.1.test');
  assert.equal(q.env, 'b');
  core.answer('app', { 'envs.remove': 'a' });
  assert.throws(() => core.answer('app', { [q.id]: 'make only-for-b' }, [], q.env), /changed while the question about "b" was open/);
  assert.throws(() => core.answer('app', {}, ['envs.2.arch'], 'c'), /changed/);
  assert.deepEqual(core.show('app').envs, [{ name: 'b' }, { name: 'c' }]);
  assert.equal(core.answer('app', { 'envs.0.test': 'make only-for-b' }, [], 'b').envs[0].test, 'make only-for-b');
});
