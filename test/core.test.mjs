import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCore, makeRoot, runAsync, DIST } from './helpers.mjs';

test('the forge is read from the remotes, not guessed', async () => {
  const t = makeRoot();
  t.repo('one', { remotes: { origin: 'https://gitlab.example.com/me/one.git' }, files: { '.gitlab-ci.yml': 'stages: [test]\n' } });
  t.repo('two', { remotes: { origin: 'git@github.com:me/two.git' }, files: { '.github/workflows/ci.yml': 'on: push\n' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  assert.equal(core.show('one').remotes[0].host, 'gitlab.example.com');
  assert.equal(core.show('one').remotes[0].project, 'me/one');
  assert.equal(core.show('two').remotes[0].host, 'github.com', 'the scp form of ssh must be resolved too');

  const q = core.interview('one').pending.find((x) => x.id === 'ci.provider');
  assert.equal(q.suggestion, 'gitlab.example.com', "the suggestion is the exact instance, not 'gitlab'");
  assert.deepEqual(q.choices, ['gitlab.example.com', 'none']);
});

test('an archived remote does not count as a live forge, but raises a warning', async () => {
  const t = makeRoot();
  t.repo('archived', {
    remotes: { origin: 'https://github.com/me/archived.git', 'gitlab-archive': 'https://gitlab.example.com/me/archived.git' },
    files: { '.gitlab-ci.yml': 'stages: [test]\n' },
  });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  const q = core.interview('archived').pending.find((x) => x.id === 'ci.provider');
  assert.equal(q.suggestion, 'github.com', 'the only live forge can be proposed');
  assert.deepEqual(q.choices, ['github.com', 'gitlab.example.com', 'none'], 'but both can still be chosen');
  assert.match(core.where('archived').warnings.join(' '), /forge/, 'and the ambiguity must be stated');
});

test('with two live forges the choice stays with the human', async () => {
  const t = makeRoot();
  t.repo('double', {
    remotes: { origin: 'https://github.com/me/double.git', other: 'https://gitlab.example.com/me/double.git' },
    files: { '.gitlab-ci.yml': 'stages: [test]\n' },
  });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  const q = core.interview('double').pending.find((x) => x.id === 'ci.provider');
  assert.equal(q.suggestion, undefined, 'two live forges: no guessing');
  assert.match(core.where('double').warnings.join(' '), /several forges/);
});

test('the status becomes 1 only when an environment says how to test', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://gitlab.example.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  assert.equal(core.answer('app', { 'ci.provider': 'none' }).status, 0);
  assert.equal(core.answer('app', { 'envs.add': 'integration' }).status, 0, 'an environment without a test command is not enough');
  assert.equal(core.answer('app', { 'envs.0.target': 'lxc on node-a', 'envs.0.access': 'ssh node-a' }).status, 0);
  const v = core.answer('app', { 'envs.0.test': 'make e2e' });
  assert.equal(v.status, 1);
  assert.match(core.whereToTest('app').answer, /make e2e/);
});

test('a wrong environment can be removed', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://gitlab.example.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'ci.provider': 'none', 'envs.add': 'good' });
  core.answer('app', { 'envs.0.target': 'x', 'envs.0.access': 'y', 'envs.0.test': 'make test' });
  core.answer('app', { 'envs.add': 'wrong' });
  assert.equal(core.show('app').status, 0, 'an incomplete environment blocks');
  assert.equal(core.answer('app', { 'envs.remove': 'wrong' }).status, 1, 'removing it unblocks');
});

test('a decommissioned repo is not tested and not released', async () => {
  const t = makeRoot();
  t.repo('dead', { remotes: { origin: 'https://gitlab.example.com/me/dead.git' }, files: { 'docker-compose.yml': 'services: {}\n' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  core.decommission('dead', 'replaced');
  assert.match(core.whereToTest('dead').answer, /must not be tested/);
  assert.equal(core.list().find((r) => r.name === 'dead'), undefined, 'it leaves the normal lists');
  assert.equal(core.list({ decommissioned: true }).length, 1);
  assert.equal(core.interview('dead').pending.length, 0, 'it stops asking questions');
  core.decommission('dead', undefined, true);
  assert.ok(core.interview('dead').pending.length > 0, 'it can be made active again');
});

test('an archive in decomm/ marks the repo by itself', async () => {
  const t = makeRoot();
  t.repo('old', { remotes: { origin: 'https://gitlab.example.com/me/old.git' } });
  t.repo('decomm', { files: { 'old-decomm-2026-09-04.zip': 'PK' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  assert.ok(core.show('old').decommissioned, 'the decomm/ convention counts as a declaration');
});

test('answering from any directory does not create phantom repos', async () => {
  const t = makeRoot();
  t.repo('real', { remotes: { origin: 'https://gitlab.example.com/me/real.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  const before = core.summary().total;
  assert.equal(core.answer('/tmp', { 'ci.provider': 'none' }), undefined);
  assert.equal(core.summary().total, before);
});

test('writes from different processes do not overwrite each other', async () => {
  const t = makeRoot();
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  const core = await loadCore(env);
  await core.scan();

  // Every process says that it is ready and waits: they start to write together. Run one
  // after the other, they would pass without any lock.
  const go = join(t.root, 'go');
  const script = (w) => `
    const { existsSync, writeFileSync } = await import('node:fs');
    const core = await import(${JSON.stringify(DIST)});
    writeFileSync(${JSON.stringify(join(t.root, 'ready-'))} + ${JSON.stringify(w)}, '');
    while (!existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 2));
    const from = Date.now();
    for (let i = 0; i < 20; i++) core.withRegistry((reg) => { reg.repos[${JSON.stringify(w)} + i] = { status: 0, notes: 'write ' + i }; });
    console.log(JSON.stringify([from, Date.now()]));
  `;
  const writers = ['X', 'Y', 'Z'];
  const running = writers.map((w) => runAsync(env, script(w)));
  while (!writers.every((w) => existsSync(join(t.root, `ready-${w}`)))) await new Promise((r) => setTimeout(r, 5));
  writeFileSync(go, '');
  const spans = (await Promise.all(running)).map((out) => JSON.parse(out));
  assert.ok(Math.max(...spans.map(([from]) => from)) < Math.min(...spans.map(([, to]) => to)), 'the premise: they really overlap');

  const body = readFileSync(t.registry, 'utf8');
  for (const w of writers) {
    const n = (body.match(new RegExp(`^  ${w}\\d+:`, 'gm')) ?? []).length;
    assert.equal(n, 20, `the 20 writes of ${w} must survive`);
  }
});

test('old runtime entries become an environment, but not if the repo was not running', async () => {
  const t = makeRoot();
  const { writeFileSync } = await import('node:fs');
  writeFileSync(t.registry, [
    'version: 1', `root: ${t.root}`, 'repos:',
    '  live:', '    status: 1', '    runtime:', '      host: node-c', '      deploy: make deploy',
    '  stopped:', '    status: 0', '    runtime:', '      host: does not run anywhere',
  ].join('\n'));
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  assert.equal(core.show('live').envs[0].name, 'prod');
  assert.equal(core.show('live').envs[0].target, 'node-c');
  assert.equal(core.show('stopped').envs, undefined, '"does not run" is not an environment');
});

test('the scope keeps only public repos that are yours, alive and not forks', async () => {
  const t = makeRoot();
  const gh = (name, extra = {}) => ({ name, isFork: false, isArchived: false, isPrivate: false, url: '', ...extra });
  t.repo('good', { remotes: { origin: 'https://github.com/me/good.git' } });
  t.repo('forked', { remotes: { origin: 'https://github.com/me/forked.git' } });
  t.repo('archived', { remotes: { origin: 'https://github.com/me/archived.git' } });
  t.repo('private', { remotes: { origin: 'https://github.com/me/private.git' } });
  t.repo('foreign', { remotes: { origin: 'https://github.com/other/foreign.git' } });
  t.repo('on-gitlab', { remotes: { origin: 'https://gitlab.example.com/me/on-gitlab.git' } });
  t.repo('dead', { remotes: { origin: 'https://github.com/me/dead.git' } });
  t.repo('orphan', {});

  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  const r = core.scopeToGithub('me', [
    gh('good'), gh('forked', { isFork: true }), gh('archived', { isArchived: true }),
    gh('private', { isPrivate: true }), gh('foreign'),
  ]);

  assert.equal(r.in, 1, 'only one good GitHub repo');
  // `on-gitlab` lives on another forge: this round cannot judge it, so it leaves it in
  // instead of silencing it. It used to get the reason 'not on github', and from then on it
  // was invisible to where_to_test, to the interview and to the lists.
  assert.equal(r.unassessed, 1, 'a repo on another forge is not judged');
  assert.deepEqual(core.list().map((v) => v.name).sort(), ['good', 'on-gitlab']);
  // No NEGATIVE judgement: that is the point of this line. The field is no longer deleted
  // but filled with "looked at, cannot be judged by a round on github", which is the same
  // thing for on-gitlab and a different thing from "never looked at" for the counts.
  const sg = core.show('on-gitlab').scope;
  assert.equal(sg.in, true, 'in, not silenced');
  assert.equal(sg.verified, false, 'and without a judgement this round cannot give');

  const why = Object.fromEntries(core.list({ outOfScope: true }).map((v) => [v.name, v.scope.reason]));
  assert.match(why.forked, /fork/);
  assert.match(why.archived, /archived/);
  assert.match(why.private, /private/);
  assert.match(why.foreign, /not yours/);
  assert.match(why.dead, /dead remote/);
  assert.match(why.orphan, /no git remote/, 'without a remote there is nowhere to release');
  assert.equal(why['on-gitlab'], undefined, 'it must not be among the excluded ones');
  assert.equal(core.interview('forked').pending.length, 0, 'out of scope = no questions');
});

test('a round on GitHub REPLACES a judgement that is not its own to give', async () => {
  // This is what makes the fix useful on a real machine: entries already carrying the
  // reason 'not on github' would otherwise stay silenced for good, even with correct code.
  const t = makeRoot();
  t.repo('on-gitlab', { remotes: { origin: 'https://gitlab.example.com/me/on-gitlab.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  // Every required field, not only the test command: status 1 wants them all.
  core.answer('on-gitlab', {
    'ci.provider': 'gitlab.example.com', 'ci.file': '.gitlab-ci.yml', 'ci.deploy_stage': 'no, build only',
    'envs.add': 'prod',
  });
  core.answer('on-gitlab', { 'envs.0.target': 'lxc 903 on node-a', 'envs.0.access': 'ssh node-a', 'envs.0.test': 'make e2e' });
  assert.equal(core.show('on-gitlab').status, 1, 'fully documented');

  // The starting state MUST REALLY BE BUILT, by writing into the registry the judgement an
  // earlier round had left. A first draft of this test only had a comment saying "excluded
  // by an earlier round" and a line that excluded nothing: it passed even with the fix
  // removed, so it guarded nothing.
  // This is the state real entries have on the disk: `scope.in: false` AND `status: 0`,
  // because the round wrote them together. The status is not recomputed on read, so
  // injecting only `scope` would not reproduce the real case.
  const raw = readFileSync(t.registry, 'utf8');
  assert.match(raw, /^  on-gitlab:\n    status: 1$/m, 'the registry has the shape this test assumes');
  writeFileSync(t.registry, raw.replace(/^  on-gitlab:\n    status: 1$/m,
    "  on-gitlab:\n    status: 0\n    scope:\n      in: false\n      reason: not on github (gitlab.example.com)\n      checked_at: '2026-09-08T13:57:28.483Z'"));

  const core2 = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  assert.equal(core2.show('on-gitlab').scope.in, false, 'it really starts out of scope');
  assert.equal(core2.show('on-gitlab').status, 0, 'with the status switched off, like the real entries');

  core2.scopeToGithub('me', []);
  // The judgement is not its own to give, so it is not kept. The field is not deleted,
  // though: it says that the repo was looked at and CANNOT be judged by a round on github.
  // Deleting it would make this case look the same as "never looked at". What this test
  // protects stays the same: the repo is not silenced, `in: true`, and the status is 1 again.
  assert.equal(core2.show('on-gitlab').scope.verified, false, 'looked at, cannot be judged');
  assert.equal(core2.show('on-gitlab').scope.in, true, 'and so NOT silenced');
  assert.equal(core2.show('on-gitlab').status, 1, 'and the status tells the truth again');
  assert.match(core2.whereToTest('on-gitlab').answer, /make e2e/);
});

test('out of scope does not hide the test commands somebody wrote', async () => {
  // A fully documented repo used to get `targets: []` and the same answer as one nobody
  // knows anything about. The scope decides which repos to ASK about unprompted, not
  // whether to ANSWER a direct question.
  const t = makeRoot();
  t.repo('forked', { remotes: { origin: 'https://github.com/me/forked.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('forked', { 'envs.add': 'lab', 'envs.0.test': 'pytest -q', 'envs.0.access': 'ssh lab1' });
  core.scopeToGithub('me', [{ name: 'forked', isFork: true, isArchived: false, isPrivate: false, url: '' }]);

  const w = core.whereToTest('forked');
  assert.match(w.answer, /Out of scope/, 'it still says so');
  assert.match(w.answer, /pytest -q/, 'but does not hide the command');
  assert.equal(w.targets.length, 1, 'and returns the environment');
  assert.equal(w.targets[0].access, 'ssh lab1');
});

test('out of scope without environments stays a short answer', async () => {
  const t = makeRoot();
  t.repo('forked', { remotes: { origin: 'https://github.com/me/forked.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.scopeToGithub('me', [{ name: 'forked', isFork: true, isArchived: false, isPrivate: false, url: '' }]);

  const w = core.whereToTest('forked');
  assert.match(w.answer, /Out of scope/);
  assert.deepEqual(w.targets, [], 'nothing to return: here the empty list is honest');
});

test('a silenced interview says so, it does not pretend to be finished', async () => {
  // `pending: []` and `missing: []` are the same answer as a completed interview. Without a
  // note the caller cannot tell them apart.
  const t = makeRoot();
  t.repo('forked', { remotes: { origin: 'https://github.com/me/forked.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.scopeToGithub('me', [{ name: 'forked', isFork: true, isArchived: false, isPrivate: false, url: '' }]);

  const i = core.interview('forked');
  assert.equal(i.pending.length, 0);
  assert.match(i.note, /out of scope/i);
  assert.match(i.note, /not because/, 'it must say that it is NOT finished');
});

test('scope --include brings back a repo excluded by mistake', async () => {
  const t = makeRoot();
  t.repo('forked', { remotes: { origin: 'https://github.com/me/forked.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('forked', {
    'ci.provider': 'github.com', 'ci.file': '.github/workflows/ci.yml', 'ci.deploy_stage': 'no',
    'envs.add': 'lab',
  });
  core.answer('forked', { 'envs.0.target': 'local mac', 'envs.0.access': 'local', 'envs.0.test': 'pytest -q' });
  core.scopeToGithub('me', [{ name: 'forked', isFork: true, isArchived: false, isPrivate: false, url: '' }]);
  assert.equal(core.show('forked').scope.in, false);

  const r = core.includeInScope('forked');
  assert.match(r.previous.reason, /fork/, 'it says what it was taken out of');
  assert.equal(core.show('forked').scope, undefined);
  assert.equal(core.summary().unverified, 1, 'dropping the judgement makes it "unverified", which is the truth');
  assert.equal(core.show('forked').status, 1, 'the status counts the content again');
  assert.doesNotMatch(core.whereToTest('forked').answer, /Out of scope/);

  // Not sticky on purpose: it is still a fork, and the next round excludes it again.
  core.scopeToGithub('me', [{ name: 'forked', isFork: true, isArchived: false, isPrivate: false, url: '' }]);
  assert.equal(core.show('forked').scope.in, false);
});

test('reset deletes the answers but not the facts', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' }, files: { 'docker-compose.yml': 'services: {}\n' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'ci.provider': 'none', 'envs.add': 'local' });
  core.answer('app', { 'envs.0.target': 'mac', 'envs.0.access': 'local', 'envs.0.test': 'npm test' });
  assert.equal(core.show('app').status, 1);

  core.reset();
  const v = core.show('app');
  assert.equal(v.status, 0);
  assert.equal(v.envs, undefined);
  assert.equal(v.ci, undefined);
  assert.ok(v.remotes.length, 'the remotes are facts, they stay');
  assert.ok(v.detected.length, 'the scan evidence is facts, it stays');
});

test('a question and the ones it unlocks can be answered in one go', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' }, files: { '.github/workflows/ci.yml': 'on: push\n' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  // ci.file exists only after ci.provider says that there is a CI: the order in the object must not matter.
  const v = core.answer('app', {
    'ci.file': '.github/workflows/ci.yml',
    'ci.provider': 'github.com',
    'ci.deploy_stage': 'no, tests only',
  });
  assert.equal(v.ci.file, '.github/workflows/ci.yml');
  assert.deepEqual(v.missing, ['envs.add']);
  assert.throws(() => core.answer('app', { 'made.up': 'x' }), /no such field/);
});

test('an answered field can be rewritten, even if the interview would not ask it', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' }, files: { '.github/workflows/ci.yml': 'on: push\n' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  core.answer('app', { 'ci.provider': 'github.com', 'ci.file': '.github/workflows/ci.yml', 'ci.deploy_stage': 'no' });
  // rewriting an answer must not require opening the question again
  assert.equal(core.answer('app', { 'ci.file': 'other.yml' }).ci.file, 'other.yml');

  // with provider "none" the CI questions are no longer asked, but stay writable: if a human
  // corrects ci.file, the provider is what is wrong, not the correction.
  core.answer('app', { 'ci.provider': 'none' });
  assert.equal(core.interview('app').pending.find((q) => q.id === 'ci.file'), undefined, 'no longer asked');
  const v = core.answer('app', { 'ci.file': '.github/workflows/ci.yml' });
  assert.equal(v.ci.file, '.github/workflows/ci.yml', 'but it can be written');
  assert.match(core.where('app').warnings.join(' '), /none.*but ci\.file is filled in/, 'and the contradiction is visible');
});

test('declaring "no CI" says which answers it is discarding', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' }, files: { '.github/workflows/ci.yml': 'on: push\n' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'ci.provider': 'github.com', 'ci.file': 'ci.yml', 'ci.runner': 'github-hosted' });

  const v = core.answer('app', { 'ci.provider': 'none' });
  assert.deepEqual(v.dropped.sort(), ['ci.file', 'ci.runner'], 'nothing disappears silently');
  // ...but it must not eat what arrives in the same call
  const v2 = core.answer('app', { 'ci.provider': 'none', 'ci.file': 'ci.yml' });
  assert.equal(v2.ci.file, 'ci.yml');
  assert.equal(v2.dropped, undefined);
});

test('a wrong environment index explains what to do', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'envs.add': 'local' });

  assert.throws(() => core.answer('app', { 'envs.7.test': 'x' }), /environment 7 does not exist.*0=local.*envs\.add/s);
  assert.throws(() => core.answer('app', { 'made.up': 'x' }), /no such field/);
});

test('worktrees do not count as infrastructure of the repo', async () => {
  const t = makeRoot();
  t.repo('app', {
    remotes: { origin: 'https://github.com/me/app.git' },
    files: {
      'docker-compose.yml': 'services: {}\n',
      // old worktrees: full copies of the checkout, not extra infrastructure
      '.claude/worktrees/old/docker-compose.yml': 'services: {}\n',
      '.claude/worktrees/old/Dockerfile': 'FROM scratch\n',
      '.worktrees/other/Dockerfile': 'FROM scratch\n',
    },
  });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  const files = core.show('app').detected.map((e) => e.file);
  assert.deepEqual(files, ['docker-compose.yml']);
  assert.equal(files.filter((f) => f.includes('worktree')).length, 0);
});

test('if the folder disappears, the evidence expires but the answers stay', async () => {
  const t = makeRoot();
  const { rmSync } = await import('node:fs');
  const dir = t.repo('app', {
    remotes: { origin: 'https://github.com/me/app.git' },
    files: { 'docker-compose.yml': 'services: {}\n' },
  });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'ci.provider': 'none', 'envs.add': 'prod' });
  core.answer('app', { 'envs.0.target': 'node-c', 'envs.0.access': 'ssh node-c', 'envs.0.test': 'make e2e' });
  assert.ok(core.show('app').detected.length);

  rmSync(dir, { recursive: true, force: true });
  const r = await core.scan();
  assert.equal(r.vanished, 1);

  const v = core.show('app');
  assert.ok(v.missing_since, 'the entry is marked');
  assert.equal(v.detected, undefined, 'evidence about a folder that is gone is worth nothing');
  assert.equal(v.envs[0].test, 'make e2e', 'the human answers stay: they are the value of the registry');
  assert.equal(v.candidate, false);
  assert.equal(core.list().find((x) => x.name === 'app'), undefined, 'out of the normal lists');
  assert.equal(core.list({ gone: true }).length, 1);
  assert.match(core.where('app').headline, /no longer exists/);
});

test('the answers go to the registry, the evidence goes to a cache that can be rebuilt', async () => {
  const t = makeRoot();
  const { readFileSync, existsSync } = await import('node:fs');
  const yaml = (p) => readFileSync(p, 'utf8');
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' }, files: { 'docker-compose.yml': 'services: {}\n' } });
  t.repo('mute', { remotes: { origin: 'https://github.com/me/mute.git' }, files: { 'Dockerfile': 'FROM scratch\n' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'ci.provider': 'none', 'envs.add': 'local' });
  core.answer('app', { 'envs.0.target': 'mac', 'envs.0.access': 'local', 'envs.0.test': 'npm test' });

  const answers = yaml(t.registry);
  const cache = t.registry.replace(/\.yaml$/, '.cache.yaml');
  assert.ok(existsSync(cache), 'the cache exists next to the registry');

  // the answers are in the registry file...
  assert.match(answers, /npm test/);
  // ...the evidence is not: a scan can rebuild it
  assert.doesNotMatch(answers, /docker-compose\.yml/, 'no evidence in the registry file');
  assert.match(yaml(cache), /docker-compose\.yml/, 'the evidence is in the cache');
  assert.doesNotMatch(answers, /mute/, 'a repo without decisions is not written there');

  // and on reading again, the entry is complete
  const core2 = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  const v = core2.show('app');
  assert.equal(v.envs[0].test, 'npm test');
  assert.ok(v.detected.some((e) => e.file === 'docker-compose.yml'), 'evidence and answers are put together again');
  assert.ok(core2.show('mute'), 'the repo without decisions exists anyway, from the cache');
});

test('a PINNED scope decision survives the recompute (--pin), unlike --include', async () => {
  const t = makeRoot();
  const gh = (name, extra = {}) => ({ name, isFork: false, isArchived: false, isPrivate: false, url: '', ...extra });
  t.repo('forked', { remotes: { origin: 'https://github.com/me/forked.git' } });
  t.repo('good', { remotes: { origin: 'https://github.com/me/good.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  const rules = [gh('forked', { isFork: true }), gh('good')];
  core.scopeToGithub('me', rules);
  assert.equal(core.show('forked').scope.in, false);

  core.pinScope('forked', true, 'I still work on it');
  core.excludeFromScope('good', 'I do not release it any more');

  const r = core.scopeToGithub('me', rules);
  assert.equal(r.manual, 2, 'human decisions are counted and left alone');
  assert.equal(core.show('forked').scope.in, true, 'included by hand: it stays in');
  assert.equal(core.show('forked').scope.reason, 'I still work on it', 'with the reason of whoever decided');
  assert.equal(core.show('good').scope.in, false, 'excluded by hand: it stays out even if the rule would say yes');
});

test('the scope has three states, and the third is not confused with the first', async () => {
  const t = makeRoot();
  t.repo('on-github', { remotes: { origin: 'https://github.com/me/on-github.git' } });
  t.repo('other-forge', { remotes: { origin: 'https://gitlab.example.com/me/other-forge.git' } });
  t.repo('never-seen', { remotes: { origin: 'https://github.com/me/never-seen.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  // before any round: none has been judged, but all are visible
  assert.equal(core.summary().unverified, 3);
  assert.equal(core.list().length, 3, 'unverified != hidden');

  core.scopeToGithub('me', [{ name: 'on-github', isFork: false, isArchived: false, isPrivate: false, url: '' }]);

  assert.equal(core.show('on-github').scope.verified, true, 'judged by the rule');
  const other = core.show('other-forge');
  assert.equal(other.scope.verified, false, 'looked at but cannot be judged: it is written down');
  assert.equal(other.scope.in, true, 'and meanwhile it stays in: one question too many is better than losing a repo');
  assert.match(other.scope.reason, /gitlab\.example\.com/, 'with why it cannot be judged');

  // 'never-seen' has a github remote but is not in the list: it is a dead remote, judged
  assert.equal(core.show('never-seen').scope.in, false);

  assert.equal(core.summary().unverified, 1, 'only other-forge is left to verify');
  assert.deepEqual(core.list({ unverified: true }).map((v) => v.name), ['other-forge']);
  assert.match(core.where('other-forge').warnings.join(' '), /not judged/, 'and it says so instead of leaving it implicit');
});

test('when the scanner truncates it says so, instead of passing a gap off as a fact', async () => {
  const t = makeRoot();
  const files = { 'docker-compose.yml': 'services: {}\n' };
  for (let i = 0; i < 40; i++) files[`data/file-${i}.txt`] = 'x';
  t.repo('big', { remotes: { origin: 'https://github.com/me/big.git' }, files });
  t.repo('normal', { remotes: { origin: 'https://github.com/me/normal.git' }, files: { 'Dockerfile': 'FROM scratch\n' } });

  // a very low limit: it reproduces in a test what would take a huge repo on a real disk
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root, GIT_INFRA_MAX_ENTRIES: '5' });
  await core.scan();

  assert.equal(core.show('big').truncated, true, 'declared');
  assert.match(core.where('big').warnings.join(' '), /does NOT prove that it does not exist/, 'and explained to the reader');
  assert.equal(core.show('normal').truncated, undefined, 'a repo that is not truncated does not carry the flag');

  // and when the repo fits within the limit again, the flag must go away
  const core2 = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root, GIT_INFRA_MAX_ENTRIES: '5000' });
  await core2.scan();
  assert.equal(core2.show('big').truncated, undefined, 'the flag does not stick');
});

test('forget drops an entry that is gone, but does not discard answers by mistake', async () => {
  const t = makeRoot();
  const { rmSync } = await import('node:fs');
  const empty = t.repo('empty', { remotes: { origin: 'https://github.com/me/empty.git' } });
  const full = t.repo('full', { remotes: { origin: 'https://github.com/me/full.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('full', { 'ci.provider': 'none', notes: 'there is human knowledge here' });

  // as long as the folder exists, forgetting is pointless: the scan brings it back
  assert.match(core.forget('empty').refused, /still exists/);

  rmSync(empty, { recursive: true, force: true });
  rmSync(full, { recursive: true, force: true });
  await core.scan();

  assert.equal(core.forget('empty').refused, undefined, 'an entry without answers is forgotten');
  assert.equal(core.show('empty'), undefined);

  assert.match(core.forget('full').refused, /no scan can rebuild/, 'the answers are not discarded silently');
  assert.ok(core.show('full'), 'and it is still there');
  assert.equal(core.forget('full', true).refused, undefined, 'but one can insist');
  assert.equal(core.show('full'), undefined);
});

test('duplicates are reported, not judged', async () => {
  const t = makeRoot();
  // two folders, the same remote: one is a copy of the other, but nobody can tell which
  t.repo('original', { remotes: { origin: 'https://github.com/me/x.git' } });
  t.repo('copy-maybe', { remotes: { origin: 'https://github.com/me/x.git' } });
  t.repo('on-its-own', { remotes: { origin: 'https://github.com/me/y.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  const g = core.duplicates();
  assert.equal(g.length, 1, 'one group only');
  assert.deepEqual(g[0].entries.map((e) => e.name), ['copy-maybe', 'original']);
  assert.equal(g[0].remote, 'github.com/me/x');

  // and neither is excluded automatically: guessing would hide a real repo
  assert.equal(core.show('original').scope?.in, undefined);
  assert.equal(core.list().length, 3, 'all three stay visible');
});

test('an explicit filter is not silenced by the defaults', async () => {
  const t = makeRoot();
  const { rmSync } = await import('node:fs');
  const d = t.repo('gone-excluded', { remotes: { origin: 'https://github.com/me/gone-excluded.git' } });
  t.repo('live', { remotes: { origin: 'https://github.com/me/live.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  // the entry is gone AND out of scope: the two states add up
  core.excludeFromScope('gone-excluded', 'I do not need it any more');
  rmSync(d, { recursive: true, force: true });
  await core.scan();

  assert.deepEqual(core.list().map((v) => v.name), ['live'], 'by default it stays hidden, rightly');
  assert.deepEqual(core.list({ gone: true }).map((v) => v.name), ['gone-excluded'], 'but asking for it explicitly shows it');
  assert.deepEqual(core.list({ outOfScope: true }).map((v) => v.name), ['gone-excluded']);
});

test('the host fills the gaps of the environment and never rewrites what is there', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'ci.provider': 'none', 'envs.add': 'ci' });
  core.answer('app', {
    'envs.0.target': 'LXC 900 on node-b, a description written by hand that must be left alone',
    'envs.0.access': 'ssh root@192.0.2.12 with my key',
    'envs.0.test': 'make test',
  });
  core.setHost('node-b', { kind: 'Proxmox node', address: '192.0.2.11', access: 'ssh root@192.0.2.11', arch: 'amd64' });
  core.answer('app', { 'envs.0.host': 'node-b' });

  const e = core.where('app').envs[0];
  assert.match(e.target, /written by hand/, 'the human description is not touched');
  assert.match(e.access, /192\.0\.2\.12/, 'nor is the access, which is more specific than that of the host');
  assert.equal(e.arch, 'amd64', 'but arch, which was missing, comes from the inventory');
  assert.deepEqual(e.from_host, ['arch'], 'and it is known which fields come from there');

  // and the registry can answer "what runs on node-b"
  const h = core.hosts().find((x) => x.name === 'node-b');
  assert.deepEqual(h.usedBy, [{ repo: 'app', env: 'ci' }]);
  assert.match(core.removeHost('node-b').refused, /used by 1 environment/, 'and a machine in use cannot be deleted');
});

test('bulk linking does not guess when an environment names two machines', async () => {
  const t = makeRoot();
  t.repo('one', { remotes: { origin: 'https://github.com/me/one.git' } });
  t.repo('two', { remotes: { origin: 'https://github.com/me/two.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.setHost('node-a', { address: '192.0.2.10' });
  core.setHost('node-b', { address: '192.0.2.11' });
  for (const r of ['one', 'two']) core.answer(r, { 'ci.provider': 'none', 'envs.add': 'ci' });
  core.answer('one', { 'envs.0.target': 'runs on node-b', 'envs.0.access': 'ssh', 'envs.0.test': 'x' });
  core.answer('two', { 'envs.0.target': 'build on node-b, deploy on node-a', 'envs.0.access': 'ssh', 'envs.0.test': 'x' });

  const r = core.linkHost('node-b');
  assert.deepEqual(r.linked, [{ repo: 'one', env: 'ci' }], 'it links only the case without doubts');
  assert.equal(r.ambiguous.length, 1);
  assert.deepEqual(r.ambiguous[0].hosts.sort(), ['node-a', 'node-b']);
  assert.equal(core.show('two').envs[0].host, undefined, 'and the ambiguous one stays without a host');

  // linking again must not claim to have written what was already written
  assert.deepEqual(core.linkHost('node-b').linked, [], 'it reports only real writes');
});

test('the host question is asked only if the inventory exists', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'ci.provider': 'none', 'envs.add': 'ci' });
  assert.equal(core.interview('app').pending.find((q) => q.id === 'envs.0.host'), undefined, 'empty inventory: nothing to choose');

  core.setHost('node-c', { arch: 'arm64' });
  const q = core.interview('app').pending.find((q2) => q2.id === 'envs.0.host');
  assert.deepEqual(q.choices, ['node-c'], 'with the inventory, the choices come from there');
});

test('discovery proposes numbered machines, addresses and containers, and learns the names in use', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'envs.add': 'ci' });
  core.answer('app', { 'envs.0.target': 'LXC 900 on pve1, then tower3, a node of mine', 'envs.0.access': 'ssh root@192.0.2.12', 'envs.0.tech': 'python3 on amd64' });
  const found = () => Object.fromEntries(core.discoverHosts().map((x) => [x.candidate, x]));

  assert.deepEqual(Object.keys(found()).sort(), ['192.0.2.12', 'lxc 900', 'pve1'], '"node" alone, python3 and amd64 are not machines');
  assert.deepEqual(Object.values(found()).map((x) => x.kind).sort(), ['address', 'container', 'node/host']);

  // With "tower2" declared, the naming scheme is known: "tower3" is a machine too.
  core.setHost('tower2', {});
  core.setHost('pve1', {});
  assert.deepEqual(found().tower3.where, [{ repo: 'app', env: 'ci' }]);
  assert.equal(found().tower3.known, undefined);
  assert.equal(found().pve1.known, 'pve1', 'a declared machine is marked as known');
});

test('the version in src/version.ts cannot diverge from package.json', async () => {
  const { readFileSync } = await import('node:fs');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const src = readFileSync(new URL('../src/version.ts', import.meta.url), 'utf8');
  const m = /VERSION = '([^']+)'/.exec(src);
  assert.ok(m, 'src/version.ts must declare VERSION');
  assert.equal(m[1], pkg.version, 'bumping package.json without bumping version.ts makes the stamp false');
});

test('an old copy that reads a newer registry is warned', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  const mine = core.summary();
  assert.equal(mine.written_by, mine.version, 'the writer signs');
  assert.equal(mine.reader_is_older, false);

  const { readFileSync, writeFileSync } = await import('node:fs');
  writeFileSync(t.registry, readFileSync(t.registry, 'utf8').replace(/written_by: .*/, 'written_by: 99.0.0'));
  const core2 = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  assert.equal(core2.summary().reader_is_older, true, 'and a reader that lags behind finds out');
});

test('the scope declares its own age', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://github.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  assert.equal(core.summary().scope_age_days, undefined, 'without checks there is no age');
  core.scopeToGithub('me', [{ name: 'app', isFork: false, isArchived: false, isPrivate: false, url: '' }]);
  assert.equal(core.summary().scope_age_days, 0, 'just verified');

  const { readFileSync, writeFileSync } = await import('node:fs');
  const old = new Date(Date.now() - 90 * 86400000).toISOString();
  writeFileSync(t.registry, readFileSync(t.registry, 'utf8').replace(/checked_at: .*/g, `checked_at: '${old}'`));
  const core2 = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  assert.equal(core2.summary().scope_age_days, 90);
});

test('the incremental scan skips what has not changed, and admits its limit', async () => {
  const t = makeRoot();
  const { writeFileSync } = await import('node:fs');
  t.repo('one', { remotes: { origin: 'https://github.com/me/one.git' }, files: { 'Dockerfile': 'FROM scratch\n' } });
  t.repo('two', { remotes: { origin: 'https://github.com/me/two.git' }, files: { 'deep/down/things.txt': 'x' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });

  const full = await core.scan();
  assert.equal(full.scanned, 2);
  assert.equal(full.skipped, 0);

  const again = await core.scan({ incremental: true });
  assert.equal(again.skipped, 2, 'nothing has changed: nothing to scan again');
  assert.equal(again.scanned, 0);

  // a change in the root changes the fingerprint, and the repo is scanned again
  writeFileSync(`${t.root}/one/docker-compose.yml`, 'services: {}\n');
  const after = await core.scan({ incremental: true });
  assert.equal(after.scanned, 1);
  assert.equal(after.skipped, 1);
  assert.ok(core.show('one').kinds.includes('docker-compose'), 'and the new evidence is seen');

  // The limit, written down instead of found by surprise: a deeper change that does not
  // touch the root can be missed. This is why --incremental is opt-in and not the default.
  writeFileSync(`${t.root}/two/deep/down/Dockerfile`, 'FROM scratch\n');
  // This reproduces the condition in which the scan skips: the recorded fingerprint equal to
  // the current one. Restoring the mtimes by hand would not be enough, because utimes loses
  // the fraction of a millisecond and would change the fingerprint anyway.
  const { fingerprint } = await import('../dist/detect.js');
  core.withRegistry((reg) => { reg.repos.two.fingerprint = fingerprint(`${t.root}/two`); });
  const missed = await core.scan({ incremental: true });
  assert.equal(missed.skipped, 2, 'skipped: the fingerprint of the root did not move');
  assert.ok(!(core.show('two').kinds ?? []).includes('docker'), 'so the new evidence is NOT seen');
  // ...and a full scan finds it
  await core.scan();
  assert.ok(core.show('two').kinds.includes('docker'), 'the full scan sees it');
});

test('a repo on github without a local copy is reported, not invented', async () => {
  const t = makeRoot();
  const gh = (name, extra = {}) => ({ name, isFork: false, isArchived: false, isPrivate: false, url: '', ...extra });
  t.repo('cloned', { remotes: { origin: 'https://github.com/me/cloned.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  const r = core.scopeToGithub('me', [
    gh('cloned'), gh('never-cloned'),
    gh('fork-not-cloned', { isFork: true }), gh('private-not-cloned', { isPrivate: true }),
  ]);
  assert.deepEqual(r.not_cloned, ['never-cloned'], 'only those that would be in scope');
  assert.equal(core.show('never-cloned'), undefined, 'no entry invented for what cannot be looked at');
});

test('an entry that was filled in leaves the pile even if it stays at 0, the scope alone does not', async () => {
  const t = makeRoot();
  t.repo('judged', { remotes: { origin: 'https://github.com/me/judged.git' }, files: { '.github/workflows/ci.yml': 'on: push\n' } });
  t.repo('untouched', { remotes: { origin: 'https://github.com/me/untouched.git' }, files: { '.github/workflows/ci.yml': 'on: push\n' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  assert.equal(core.show('judged').candidate, true, 'two repos with evidence and no answers');
  assert.equal(core.show('untouched').candidate, true);
  assert.equal(core.summary().candidates, 2);

  // The scope is another question: having decided it does not mean having looked at the
  // infra. Real candidates have the scope written by a round of "scope --github" and
  // nothing else.
  const gh = (name) => ({ name, isFork: false, isArchived: false, isPrivate: false, url: '' });
  core.scopeToGithub('me', [gh('judged'), gh('untouched')]);
  assert.ok(core.show('untouched').scope, 'the scope was written');
  assert.equal(core.show('untouched').candidate, true, 'deciding the scope is not judging the infra');
  assert.equal(core.summary().candidates, 2, 'the scope alone moves nothing');

  // Really judged: it has no environment to be tested in, and this is the answer.
  core.answer('judged', { 'ci.provider': 'github.com', 'ci.file': '.github/workflows/ci.yml',
    notes: 'no integration environment: the CI on GitHub is the only test there is' });
  const v = core.show('judged');
  assert.equal(v.status, 0, 'without an env with a test command it stays at 0');
  assert.equal(v.candidate, false, 'but it is no longer to be filled in');
  assert.equal(v.judged_no_env, true);
  assert.match(core.where('judged').headline, /has NO environment to be tested in/,
    'the reader must understand that it is an answer, not an open question');

  const s = core.summary();
  assert.equal(s.candidates, 1, 'only the one nobody looked at is left');
  assert.equal(s.judgedNoEnv, 1);
  assert.equal(s.empty, 0, '"empty" means without evidence on the disk: this is not the case');
  assert.deepEqual(core.list({ judgedNoEnv: true }).map((x) => x.name), ['judged']);
  assert.deepEqual(core.list({ candidates: true }).map((x) => x.name), ['untouched']);
});

test('a host that is not in the inventory does not go through silently', async () => {
  const t = makeRoot();
  t.repo('one', { remotes: { origin: 'https://github.com/me/one.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  core.setHost('node-b', { kind: 'Proxmox node', address: '192.0.2.11', arch: 'amd64' });
  core.answer('one', { 'envs.add': 'ci' });
  // Written by hand with a typo: the name stays, but fills in nothing.
  const r = core.answer('one', { 'envs.0.host': 'node-bb', 'envs.0.target': 'the lxc', 'envs.0.access': 'ssh', 'envs.0.test': 'make test' });
  assert.deepEqual(r.unknown_hosts, ['ci → node-bb']);
  assert.match(core.where('one').warnings.join(' '), /NOT in the inventory/,
    'the reader must know that this link links nothing');
  assert.equal(core.where('one').envs[0].from_host, undefined, 'and indeed it fills in no field');

  // Corrected: no warning, and the host fills the gaps.
  const ok = core.answer('one', { 'envs.0.host': 'node-b' });
  assert.equal(ok.unknown_hosts, undefined);
  assert.equal(core.where('one').warnings.filter((w) => /inventory/.test(w)).length, 0);
  assert.deepEqual(core.where('one').envs[0].from_host, ['arch']);
});

test('summary and "list --unverified" answer the same number', async () => {
  const t = makeRoot();
  t.repo('live', { remotes: { origin: 'https://github.com/me/live.git' } });
  t.repo('dead', { remotes: { origin: 'https://github.com/me/dead.git' } });
  t.repo('vanished', { remotes: { origin: 'https://github.com/me/vanished.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();

  // None of the three has ever been judged: the scope does not exist yet.
  core.decommission('dead', 'finished');
  rmSync(join(t.root, 'vanished'), { recursive: true, force: true });
  await core.scan();

  const listed = core.list({ unverified: true }).map((v) => v.name);
  assert.deepEqual(listed, ['live'], 'a decommissioned repo and one that is gone are not judged');
  assert.equal(core.summary().unverified, listed.length,
    'the number in summary must be that of the command summary suggests');
});

test('the repo that runs the proxy knows who is cut off if it breaks', async () => {
  const t = makeRoot();
  for (const n of ['proxy', 'app', 'svc', 'laptop']) t.repo(n, { remotes: { origin: `https://gitlab.example.com/me/${n}.git` } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('proxy', { 'ci.provider': 'none', 'envs.add': 'ci' });
  core.answer('proxy', { 'envs.0.target': 'CT 900', 'envs.0.access': 'pct exec 900', 'envs.0.test': 'deploy-status.sh' });
  // Directly on the environment.
  core.answer('app', { 'ci.provider': 'none', 'envs.add': 'lab' });
  core.answer('app', { 'envs.0.egress_proxy': 'http://192.0.2.10:3128', 'envs.0.egress_via': 'proxy/ci' });
  // Inherited from the machine: the environment writes nothing about the proxy.
  core.setHost('ct-demo', { kind: 'LXC', egress_proxy: 'http://192.0.2.10:3128', egress_via: 'proxy' });
  core.answer('svc', { 'ci.provider': 'none', 'envs.add': 'ci' });
  core.answer('svc', { 'envs.0.host': 'ct-demo' });
  // It goes out directly: it does not depend on it.
  core.answer('laptop', { 'ci.provider': 'none', 'envs.add': 'mac' });
  core.answer('laptop', { 'envs.0.egress_proxy': 'no', 'envs.0.egress_via': 'proxy' });

  const w = core.whereToTest('proxy');
  const who = (w.egress_dependents ?? []).map((d) => `${d.repo}/${d.env}`).sort();
  assert.deepEqual(who, ['app/lab', 'svc/ci']);
  assert.match(w.answer, /deploy-status\.sh/, 'the test command stays');
  assert.match(w.answer, /2 environments \(app\/lab, svc\/ci\) reach/);
  assert.ok(core.where('proxy').warnings.some((x) => /app\/lab/.test(x)));
  assert.equal(core.whereToTest('app').egress_dependents, undefined, 'a user of the proxy does not become its provider');
});

test('who runs the proxy is asked only if there is a proxy', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://gitlab.example.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'ci.provider': 'none', 'envs.add': 'lab' });
  const ids = () => core.interview('app').pending.map((q) => q.id);
  assert.ok(ids().includes('envs.0.egress_proxy'));
  assert.ok(!ids().includes('envs.0.egress_via'), 'without a proxy the question makes no sense');
  core.answer('app', { 'envs.0.egress_proxy': 'no' });
  assert.ok(!ids().includes('envs.0.egress_via'));
  core.answer('app', { 'envs.0.egress_proxy': 'http://192.0.2.1:3128' });
  assert.ok(ids().includes('envs.0.egress_via'));
});

test('updating one field of a machine does not delete the others', async () => {
  const t = makeRoot();
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  core.setHost('box', { kind: 'LXC', address: '192.0.2.1', access: 'ssh box' });
  core.setHost('box', { kind: undefined, egress_proxy: 'http://192.0.2.2:3128' });
  const h = core.hosts().find((x) => x.name === 'box');
  assert.equal(h.address, '192.0.2.1');
  assert.equal(h.kind, 'LXC', 'not passed = not touched');
  assert.equal(h.egress_proxy, 'http://192.0.2.2:3128');
  core.setHost('box', { access: '' });
  assert.equal(core.hosts().find((x) => x.name === 'box').access, undefined, 'passed empty = deleted');
});

test('confirmed_at moves when where and how to test changes, not for an annotation', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://gitlab.example.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.answer('app', { 'ci.provider': 'none', 'envs.add': 'lab' });
  const first = core.answer('app', { 'envs.0.target': 'lxc', 'envs.0.access': 'ssh lab', 'envs.0.test': 'make test' }).confirmed_at;
  assert.ok(first, 'reaching 1 sets it');
  const after = async (answers) => { await new Promise((r) => setTimeout(r, 5)); return core.answer('app', answers).confirmed_at; };
  assert.equal(await after({ 'envs.0.egress_proxy': 'http://192.0.2.1:3128', 'envs.0.egress_via': 'proxy' }), first, 'the proxy is an annotation');
  assert.equal(await after({ notes: 'watch the disk', runbook: 'docs/ops.md' }), first);
  assert.equal(await after({ 'envs.0.test': 'make test' }), first, 'rewriting the same value confirms nothing new');
  assert.notEqual(await after({ 'envs.0.test': 'make e2e' }), first, 'a new test command does');
});

test('a name that does not exist does not become the repo of the current directory', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://gitlab.example.com/me/app.git' } });
  // The real path: on macOS the tmp folder is /var -> /private/var, and process.cwd() after
  // chdir returns that one. With an unresolved root the bug does not show and the test lies.
  const root = realpathSync(t.root);
  const dir = join(root, 'app');
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: root });
  await core.scan();
  assert.equal(core.show('app').path, dir);
  const before = process.cwd();
  process.chdir(dir);
  try {
    assert.equal(core.where('phantom.example'), undefined, 'asked for a repo that does not exist, it must not answer with app');
    assert.equal(core.whereToTest('phantom.example'), undefined);
    assert.equal(core.where()?.name, 'app', 'without a name the current directory still counts');
    assert.equal(core.where('.')?.name, 'app', 'and so does a path that exists');
  } finally {
    process.chdir(before);
  }
});

test('an environment linked to a machine does not need its access and address again', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://gitlab.example.com/me/app.git' } });
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  await core.scan();
  core.setHost('box', { kind: 'LXC 901', address: '192.0.2.5', access: 'pct exec 901' });
  core.answer('app', { 'ci.provider': 'none', 'envs.add': 'lab' });
  const v = core.answer('app', { 'envs.0.host': 'box', 'envs.0.test': './smoke.sh' });
  assert.equal(v.status, 1, 'target and access come from the machine');
  assert.deepEqual(v.missing, []);
  core.setHost('bare', { kind: 'LXC 902' });
  const w = core.answer('app', { 'envs.0.host': 'bare' });
  assert.equal(w.status, 0, 'a machine without an access cannot provide it');
  assert.deepEqual(w.missing, ['envs.0.access']);
});
