import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { test } from 'node:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BIN, cli, loadCore, makeRoot } from './helpers.mjs';

// What a stranger can put in a repo that somebody clones and scans.

/** Runs a scan that is stopped after a few seconds: an endless read would fill the memory. */
const scanWithin = (env, ms) => new Promise((done) => {
  const proc = spawn(process.execPath, ['--max-old-space-size=256', BIN, 'scan'], { env: { ...process.env, ...env } });
  const timer = setTimeout(() => proc.kill('SIGKILL'), ms);
  proc.once('close', (code, signal) => { clearTimeout(timer); done(signal ?? code); });
});

for (const name of ['Makefile', 'package.json', '.gitlab-ci.yml']) {
  test(`hostile: ${name} as a link to an endless device does not stop the scan`, { skip: process.platform === 'win32' }, async () => {
    const t = makeRoot();
    const dir = t.repo('hostile');
    symlinkSync('/dev/zero', join(dir, name));
    assert.equal(await scanWithin({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root }, 1500), 0);
  });
}

for (const name of ['Makefile', 'package.json', '.gitlab-ci.yml']) {
  test(`hostile: ${name} as a pipe nobody writes to does not stop the scan`, { skip: process.platform === 'win32' }, async () => {
    const t = makeRoot();
    const dir = t.repo('hostile');
    // The walk lists links and files, so the pipe is behind a link.
    execFileSync('mkfifo', [join(dir, 'pipe')]);
    symlinkSync('pipe', join(dir, name));
    assert.equal(await scanWithin({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root }, 3000), 0);
  });
}

test('hostile: a link out of the repo and a file too large are not read, a link inside is', async () => {
  const t = makeRoot();
  const make = 'test:\n\techo\n';
  writeFileSync(join(t.root, 'outside'), make);
  symlinkSync('../outside', join(t.repo('linked'), 'Makefile'));
  t.repo('large', { files: { Makefile: make + '#'.repeat(1024 * 1024) } });
  symlinkSync('real.mk', join(t.repo('within', { files: { 'real.mk': make } }), 'Makefile'));
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  assert.equal((await core.scan()).scanned, 3);
  const hint = (r) => {
    core.answer(r, { 'envs.add': 'lab' });
    return core.interview(r).pending.find((q) => q.id === 'envs.0.test').suggestion;
  };
  assert.deepEqual(['linked', 'large', 'within'].map(hint), [undefined, undefined, 'make test']);
});

test('hostile: a pipeline file built to be slow is read in time', async () => {
  const t = makeRoot();
  t.repo('slow', { files: { '.gitlab-ci.yml': `tags:${'\n'.repeat(500_000)}x` } });
  t.repo('slow2', { files: { '.gitlab-ci.yml': `${' \n'.repeat(400_000)}tags:${' \n#'.repeat(50_000)}` } });
  // A carriage return inside a line: a pattern that stops there starts again at every character.
  t.repo('slow3', { files: { '.gitlab-ci.yml': `tags: ${'#'.repeat(900_000)}\rx` } });
  t.repo('slow4', { remotes: { origin: `${' '.repeat(900_000)}a\rb` } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  const from = Date.now();
  await core.scan();
  assert.ok(Date.now() - from < 2000);
});

test('hostile: control characters in names are shown, not sent to the terminal', { skip: process.platform === 'win32' }, () => {
  const t = makeRoot();
  const dir = t.repo('app\x1b]0;one\x07');
  mkdirSync(join(dir, 'a\x1b[2Jb\r\nc\x9b31m'));
  writeFileSync(join(dir, 'a\x1b[2Jb\r\nc\x9b31m', 'Dockerfile'), '');
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  cli(env, 'scan');
  for (const args of [['list'], ['list', '--json'], ['where'], ['status'], ['test'], ['where', '--json'], ['forget']]) {
    const r = cli(env, { cwd: dir }, ...args);
    assert.doesNotMatch(r.out + r.err, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/, args.join(' '));
  }
  const line = cli(env, { cwd: dir }, 'where').out.split('\n').find((l) => l.includes('Dockerfile'));
  assert.match(line, /a\\x1b\[2Jb\\x0d\\nc\\x9b31m\/Dockerfile/, 'on one line, and readable');
  assert.ok(cli(env, 'list', '--json').json()[0].name.includes('\x1b'), 'in JSON the name is still exact');
});

test('hostile: a line break in a name does not print a line of its own', { skip: process.platform === 'win32' }, () => {
  const t = makeRoot();
  const fake = 'b  [1]  where to test it before releasing:';
  const dir = t.repo(`app\n${fake}`);
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  cli(env, 'scan');
  for (const args of [['list'], ['where'], ['status'], ['test'], ['clear'], ['decomm']]) {
    const r = cli(env, { cwd: dir }, ...args);
    assert.equal(r.code, 0, args[0]);
    assert.ok(![...r.out.split('\n'), ...r.err.split('\n')].some((l) => l.startsWith('b  [1]')), `${args[0]}: ${r.out}`);
  }
});

test('hints: the tag of the runner is the one under "tags:"', async () => {
  const t = makeRoot();
  const files = (ci) => ({ remotes: { origin: 'https://gitlab.example.com/me/x.git' }, files: { '.gitlab-ci.yml': ci } });
  t.repo('list', files('stages:\n  - build\njob:\n  tags:\n    # ours\n    - big-runner\n'));
  t.repo('inline', files('stages: [build]\njob:\n  tags: ["small.runner", x]\n'));
  t.repo('unclear', files('stages:\n  - build\njob:\n  tags: !reference [.base, tags]\n'));
  t.repo('shared', files('stages:\n  - build\n'));
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  const hint = (r) => {
    core.answer(r, { 'ci.provider': 'gitlab.example.com' });
    return core.interview(r).pending.find((q) => q.id === 'ci.runner').suggestion;
  };
  assert.deepEqual(['list', 'inline', 'unclear', 'shared'].map(hint),
    ['self-hosted runner (tag: big-runner)', 'self-hosted runner (tag: small.runner)', undefined, 'shared runner on gitlab.example.com']);
});

test('forge: a personal ssh alias that adds a suffix is read as the real forge', async () => {
  const t = makeRoot();
  t.repo('work', { remotes: { origin: 'git@github.com-work:me/work.git' }, files: { '.github/workflows/ci.yml': 'on: push\n' } });
  t.repo('url', { remotes: { origin: 'ssh://git@gitlab.example.com_2/me/url.git' } });
  t.repo('own', { remotes: { origin: 'git@my-server:me/own.git' } });
  t.repo('dashed', { remotes: { origin: 'https://git-lab.example.com/me/dashed.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  assert.deepEqual(['work', 'url', 'own', 'dashed'].map((r) => core.show(r).remotes[0].host), ['github.com', 'gitlab.example.com', 'my-server', 'git-lab.example.com']);
  assert.equal(core.interview('work').pending.find((q) => q.id === 'ci.provider').suggestion, 'github.com');
  // An answer given to an old version, which took the alias for a forge.
  core.answer('work', { 'ci.provider': 'github.com-work' });
  assert.ok(!core.where('work').warnings.some((w) => /does not match/.test(w)));
});

test('scope: a remote without an owner does not stop the round', async () => {
  const t = makeRoot();
  t.repo('good', { remotes: { origin: 'https://github.com/me/good.git' } });
  t.repo('odd', { remotes: { origin: 'git@github.com:lonely.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  const r = core.scopeToGithub('me', [{ name: 'good', isFork: false, isArchived: false, isPrivate: false, url: '' }]);
  assert.deepEqual([r.in, r.out, r.unassessed], [1, 0, 1]);
  assert.match(core.show('odd').scope.reason, /cannot be judged/);
  assert.equal(cli({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root, PATH: '/nonexistent' }, 'scope', '--github=--web').err, 'git-infra: "--web" is not the name of a GitHub account\n');
});

test('scan --incremental sees a remote that was changed', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://gitlab.example.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  writeFileSync(join(t.root, 'app', '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/me/app.git\n');
  await core.scan({ incremental: true });
  assert.equal(core.show('app').remotes[0].host, 'github.com');
});
