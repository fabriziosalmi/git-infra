import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { cli, loadCore, makeRoot } from './helpers.mjs';

const mode = (p) => statSync(p).mode & 0o777;
const cacheOf = (t) => t.registry.replace(/\.yaml$/, '.cache.yaml');
const envOf = (t) => ({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });

test('file: a new registry is only for its owner, and a write never widens the permissions', () => {
  const t = makeRoot();
  t.repo('app');
  cli(envOf(t), 'scan');
  assert.equal(mode(t.registry), 0o600);
  assert.equal(mode(cacheOf(t)), 0o600);

  chmodSync(t.registry, 0o640);
  chmodSync(cacheOf(t), 0o644);
  cli(envOf(t), 'set', 'app', '--notes', 'x');
  assert.equal(mode(t.registry), 0o640, 'the choice of the owner stays');
  assert.equal(mode(cacheOf(t)), 0o640, 'the cache is not open to more people than the registry');
});

test('file: a registry that is a link is written where it points', () => {
  const t = makeRoot();
  t.repo('app');
  cli(envOf(t), 'scan');
  mkdirSync(join(t.root, 'private'));
  const real = join(t.root, 'private', 'real.yaml');
  renameSync(t.registry, real);
  symlinkSync('private/real.yaml', t.registry);
  assert.equal(cli(envOf(t), 'set', 'app', '--notes', 'through the link').code, 0);
  assert.ok(lstatSync(t.registry).isSymbolicLink());
  assert.match(readFileSync(real, 'utf8'), /through the link/);
  assert.ok(!existsSync(`${real}.lock`) && !existsSync(`${real}.tmp`));
});

const BY_HAND = (root) => `# The machines of the lab.
version: 1
root: ${root}

hosts:
  box: { kind: LXC, access: ssh box } # under the desk
repos:
  # Ask before touching this one.
  beta:
    # never on a Friday
    notes: first
    ci: { provider: none }
    envs:
      # the old one
      - name: a
        test: run-a
      - name: b # the good one
        test: run-b
my_own_key: kept # mine
`;

test('file: what was written by hand stays: comments, layout, keys the program does not know', () => {
  const t = makeRoot();
  t.repo('beta'); t.repo('alpha');
  writeFileSync(t.registry, BY_HAND(t.root));
  const env = envOf(t);
  assert.equal(cli(env, 'set', 'beta', '--notes', 'second').code, 0);
  assert.equal(cli(env, 'set', 'beta', '--envs.remove', 'a').code, 0);
  assert.equal(cli(env, 'set', 'alpha', '--notes', 'new').code, 0);
  const text = readFileSync(t.registry, 'utf8');
  for (const c of ['# The machines of the lab.', '  box: { kind: LXC, access: ssh box } # under the desk', '    # never on a Friday', '      - name: b # the good one', 'my_own_key: kept # mine', '    notes: second', '    ci: { provider: none }']) {
    assert.ok(text.split('\n').includes(c), `lost: ${c}\n${text}`);
  }
  assert.doesNotMatch(text, /run-a/);
  assert.match(text, /\n  alpha:\n[^#]*\n  # Ask before touching this one\.\n  beta:/, `the comment follows its repo\n${text}`);
});

test('file: with anchors, a change to one repo does not move the others', () => {
  const t = makeRoot();
  t.repo('a'); t.repo('b'); t.repo('c');
  // The shared part is written in b: the alias in c is saved after it, the one in a before.
  writeFileSync(t.registry, `version: 1\nroot: ${t.root}\nmine: 1\nrepos:\n  b:\n    ci: &same { provider: gitlab.example.com, file: ci.yml }\n  a:\n    ci: *same\n  c:\n    ci: *same\n`);
  assert.equal(cli(envOf(t), 'set', 'b', '--ci.file', 'other.yml').code, 0);
  const file = (r) => cli(envOf(t), 'status', r, '--json').json().ci.file;
  assert.deepEqual(['a', 'b', 'c'].map(file), ['ci.yml', 'other.yml', 'ci.yml']);
  assert.match(readFileSync(t.registry, 'utf8'), /^mine: 1$/m);
});

test('file: an anchor shared by a repo and a machine is not changed for both', () => {
  const t = makeRoot();
  t.repo('app');
  writeFileSync(t.registry, `version: 1\nroot: ${t.root}\nrepos:\n  app:\n    envs:\n      - { name: lab, host: node-a, access: &in ssh old, test: make test }\nhosts:\n  node-a: { access: *in }\n`);
  assert.equal(cli(envOf(t), 'set', 'app', '--envs.0.access', 'ssh new').code, 0);
  const reg = YAML.parse(readFileSync(t.registry, 'utf8'));
  assert.deepEqual([reg.repos.app.envs[0].access, reg.hosts['node-a'].access], ['ssh new', 'ssh old']);
});

test('file: repos called like something every object has are repos like the others', async () => {
  const t = makeRoot();
  const names = ['constructor', '__proto__', 'toString', 'victim'];
  for (const n of names) t.repo(n, { remotes: { origin: `https://gitlab.example.com/me/${n}.git` } });
  const core = await loadCore(envOf(t));
  await core.scan();
  assert.deepEqual(core.list().map((v) => v.name).sort(), [...names].sort());
  core.answer('__proto__', { 'ci.provider': 'none', 'envs.add': 'lab', notes: 'precious' });
  core.answer('constructor', { notes: 'precious' });
  core.setHost('__proto__', { kind: 'LXC' });
  assert.equal({}.notes, undefined, 'nothing reaches the other objects of the process');
  assert.equal(core.show('victim').envs, undefined);

  const again = await loadCore(envOf(t));
  assert.equal(again.show('__proto__').notes, 'precious', 'and the answers are in the file');
  assert.equal(again.show('constructor').notes, 'precious');
  assert.deepEqual(again.hosts().map((h) => h.name), ['__proto__']);
});

test('file: a name nobody registered is not found, even when every object has it', async () => {
  const t = makeRoot();
  t.repo('app');
  const core = await loadCore(envOf(t));
  await core.scan();
  for (const n of ['__proto__', 'constructor', 'toString']) {
    assert.equal(core.show(n), undefined, n);
    assert.equal(core.answer(n, { notes: 'planted' }), undefined, n);
  }
  core.answer('app', { 'envs.add': 'lab', 'envs.0.host': 'constructor' });
  assert.deepEqual(core.show('app').unknown_hosts, ['lab → constructor']);
});

test('file: what is not a registry is refused with its place, and not replaced', async () => {
  const t = makeRoot();
  t.repo('app');
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  for (const [text, says] of [
    ['notes of mine, not a registry\n', /not a registry/], ['- a\n- b\n', /not a registry/], ['42\n', /not a registry/], ['repos: [app]\n', /"repos" must be a map/], ['repos:\n  app: testable\n', /"app" must be a map/],
    ['repos:\n  app: { envs: lab }\n', /"app" → "envs" must be a list/], ['repos:\n  app: { envs: [{ test: make }] }\n', /each with a name/], ['repos:\n  app: { ci: none }\n', /"ci" must be a map/],
    ['repos:\n  app: { skipped: notes }\n', /"skipped" must be a list/], ['repos:\n  app: { scope: { in: no } }\n', /"scope.in" must be true or false/],
  ]) {
    writeFileSync(t.registry, text);
    for (const args of [['set', 'app', '--notes', 'x'], ['scan'], ['list']]) {
      const r = cli(env, ...args);
      assert.equal(r.code, 1, `${args[0]}: ${text}`);
      assert.match(r.err, says);
      assert.equal(readFileSync(t.registry, 'utf8'), text);
    }
  }
  // Nothing written yet is an empty registry: an empty file, only comments, a name with no fields.
  for (const text of ['', '# mine\n', 'repos:\n', 'repos:\n  app:\n', 'hosts:\n  box:\nrepos:\n  app: { envs: , ci: }\n']) {
    writeFileSync(t.registry, text);
    assert.equal(cli(env, 'set', 'app', '--notes', 'x').code, 0, text);
    assert.match(readFileSync(t.registry, 'utf8'), /notes: x/);
  }
});

test('file: a lock left by a process that died is taken over, a live one is respected', () => {
  const t = makeRoot();
  t.repo('app');
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  const lock = `${t.registry}.lock`;
  writeFileSync(lock, '');
  assert.match(cli(env, 'set', 'app', '--notes', 'x').err, /registry busy/);
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  assert.equal(cli(env, 'set', 'app', '--notes', 'x').code, 0);
  assert.equal(existsSync(lock), false);
});
