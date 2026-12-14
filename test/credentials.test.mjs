import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { Mcp, cli, makeRoot } from './helpers.mjs';

// Fake, and without the shape of a real token: a test must not set off a secret scanner.
const SECRET = 'not-a-real-one';
const cacheOf = (t) => t.registry.replace(/\.yaml$/, '.cache.yaml');

const CASES = [
  ['user and password', `https://oauth2:${SECRET}@git.example.com/me/app.git`, 'https://git.example.com/me/app.git'],
  ['secret in place of the user', `https://${SECRET}@git.example.com/me/app.git`, 'https://git.example.com/me/app.git'],
  ['secret in the query', `https://git.example.com/me/app.git?private_token=${SECRET}`, 'https://git.example.com/me/app.git'],
  ['port kept', `https://me:${SECRET}@git.example.com:8443/me/app.git`, 'https://git.example.com:8443/me/app.git'],
  ['ssh: the user stays, the password does not', `ssh://git:${SECRET}@git.example.com:2222/me/app.git`, 'ssh://git@git.example.com:2222/me/app.git'],
  ['url that the parser rejects', `https://me:${SECRET}/x@git.example.com/me/app.git`, 'https://git.example.com/me/app.git'],
  ['scp form, nothing to remove', 'git@git.example.com:me/app.git', 'git@git.example.com:me/app.git'],
  ['git quotes a value with a semicolon', `"https://oauth2:${SECRET};x@git.example.com/me/app.git"`, 'https://git.example.com/me/app.git'],
  ['git quotes a value with a hash', `"https://oauth2:x#${SECRET}@git.example.com/me/app.git"`, 'https://git.example.com/me/app.git'],
  ['a comment after the value', `https://git.example.com/me/app.git ; ${SECRET}`, 'https://git.example.com/me/app.git'],
  ['behind a remote helper', `gcrypt::https://oauth2:${SECRET}@git.example.com/me/app.git`, 'gcrypt::https://git.example.com/me/app.git'],
  ['user and password in the scp form', `me:${SECRET}@git.example.com:me/app.git`, 'git.example.com:me/app.git'],
  ['clean url, unchanged', 'https://git.example.com/me/app.git', 'https://git.example.com/me/app.git'],
];

for (const [name, url, expected] of CASES) {
  test(`credentials: ${name}`, () => {
    const t = makeRoot();
    t.repo('app', { remotes: { origin: url } });
    const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
    assert.equal(cli(env, 'scan').code, 0);
    assert.doesNotMatch(readFileSync(cacheOf(t), 'utf8'), new RegExp(SECRET), 'the cache on disk');
    assert.doesNotMatch(readFileSync(t.registry, 'utf8'), new RegExp(SECRET), 'the registry on disk');
    const r = cli(env, 'where', 'app', '--json');
    assert.doesNotMatch(r.out + r.err, new RegExp(SECRET), 'the CLI');
    const [remote] = r.json().remotes;
    assert.equal(remote.url, expected);
    assert.equal(remote.host, 'git.example.com', 'the forge is still recognised');
    assert.equal(remote.project, 'me/app');
  });
}

test('credentials: a cache written by an old version is cleaned', async () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://git.example.com/me/app.git' } });
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  cli(env, 'scan');
  const dirty = readFileSync(cacheOf(t), 'utf8').replace('https://git.example.com', `https://oauth2:${SECRET}@git.example.com`);
  assert.match(dirty, new RegExp(SECRET), 'the premise of the test');
  writeFileSync(cacheOf(t), dirty);

  const m = new Mcp(env);
  try {
    await m.start();
    const r = await m.call('infra_where', { repo: 'app' });
    assert.match(r.text, /git\.example\.com/);
    assert.doesNotMatch(r.text, new RegExp(SECRET), 'an assistant does not receive it');
  } finally { m.stop(); }

  // Incremental: the repo has not changed and is skipped, but the file is rewritten clean.
  assert.equal(cli(env, 'scan', '--incremental').code, 0);
  assert.doesNotMatch(readFileSync(cacheOf(t), 'utf8'), new RegExp(SECRET));
});

test('credentials: an old registry, with the remotes inline, is served clean and rewritten clean', () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://git.example.com/me/app.git' } });
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  writeFileSync(t.registry, `version: 1\nroot: ${t.root}\nrepos:\n  app:\n    status: 0\n    notes: hello\n    remotes:\n      - name: origin\n        url: https://oauth2:${SECRET}@git.example.com/me/app.git\n        host: git.example.com\n`);
  assert.doesNotMatch(cli(env, 'where', 'app', '--json').out, new RegExp(SECRET));
  assert.equal(cli(env, 'set', 'app', '--notes', 'other').code, 0);
  assert.doesNotMatch(readFileSync(t.registry, 'utf8') + readFileSync(cacheOf(t), 'utf8'), new RegExp(SECRET));
});

test('credentials: what ext:: runs is a command line, and only the helper is kept', () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: `ext::sh -c "curl -H token:${SECRET} %S"` } });
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  cli(env, 'scan');
  assert.equal(cli(env, 'where', 'app', '--json').json().remotes[0].url, 'ext::');
  assert.doesNotMatch(readFileSync(cacheOf(t), 'utf8'), new RegExp(SECRET));
});

test('credentials: what version 0.1.2 left in the cache is cleaned, project included', () => {
  const t = makeRoot();
  t.repo('app', { remotes: { origin: 'https://git.example.com/me/app.git' } });
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  cli(env, 'scan');
  writeFileSync(cacheOf(t), `repos:
  app:
    path: ${t.root}/app
    remotes:
      - { name: origin, url: '"https://oauth2:a;${SECRET}@git.example.com/me/app.git"' }
      - { name: two, url: 'gcrypt::https://oauth2:${SECRET}@git.example.com/me/app.git', host: gcrypt, project: ':https://oauth2:${SECRET}@git.example.com/me/app' }
      - { name: three, url: 'ext::sh ${SECRET}', host: ext, project: ':sh ${SECRET}' }
`);
  const r = cli(env, 'where', 'app', '--json');
  assert.doesNotMatch(r.out, new RegExp(SECRET));
  assert.deepEqual(r.json().remotes.map((x) => x.host), ['git.example.com', 'git.example.com', undefined]);
  cli(env, 'set', 'app', '--notes', 'x');
  assert.doesNotMatch(readFileSync(cacheOf(t), 'utf8'), new RegExp(SECRET));
});
