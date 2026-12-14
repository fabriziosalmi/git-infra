import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cli, loadCore, makeRoot } from './helpers.mjs';

// The first versions of this tool spoke Italian. Registries and scripts written then must
// keep working: the Italian in this file is on purpose, see src/legacy.ts.

/** The same registry in the two languages: only the words the code recognises differ. */
const IT = {
  noCi: 'nessuna', noProxy: 'nessuno', direct: 'diretto', both: 'entrambe', local: 'locale', nowhere: 'non gira', nothing: 'niente', noMachine: 'nessuna macchina',
  dead: "remote morto: il repo non esiste (piu') su github", notGithub: 'non su github (gitlab.example.com)',
  otherForge: 'vive su gitlab.example.com: un giro su github non lo sa giudicare', archive: 'archivio trovato in decomm/',
};
const EN = {
  noCi: 'none', noProxy: 'none', direct: 'direct', both: 'both', local: 'local', nowhere: 'does not run', nothing: 'nowhere', noMachine: 'none',
  dead: 'dead remote: the repo does not exist on github', notGithub: 'not on github (gitlab.example.com)',
  otherForge: 'lives on gitlab.example.com: a round on github cannot judge it', archive: 'archive found in decomm/',
};

const REPOS = ['proxy', 'app', 'direct', 'inherits', 'contradiction', 'judged', 'excluded', 'other-forge', 'dead', 'stopped', 'stopped-too', 'stopped-three', 'live', 'untouched'];

function registry(root, w) {
  const at = "checked_at: '2026-09-08T13:57:28.483Z'";
  return `version: 1
root: ${root}
hosts:
  node-b:
    access: ssh node-b
    address: 192.0.2.11
    egress_proxy: http://192.0.2.10:3128
    egress_via: proxy
repos:
  proxy:
    status: 1
    ci: { provider: ${w.noCi} }
    envs: [{ name: ci, target: lxc, access: ssh ci, test: ./status.sh }]
  app:
    status: 1
    ci: { provider: ${w.noCi} }
    envs: [{ name: mac, target: mac, access: ${w.local}, arch: ${w.both}, test: make test, egress_proxy: ${w.noProxy}, egress_via: proxy }]
    confirmed_at: '2026-09-08T13:57:28.483Z'
  direct:
    status: 0
    envs: [{ name: lab, egress_proxy: ${w.direct}, egress_via: proxy }]
  inherits:
    status: 1
    ci: { provider: ${w.noCi} }
    envs: [{ name: lab, host: node-b, test: make test }]
  contradiction:
    status: 0
    ci: { provider: ${w.noCi}, file: ci.yml }
  judged:
    status: 0
    ci: { provider: ${w.noCi} }
  excluded:
    status: 0
    scope: { in: false, reason: "${w.dead}", ${at} }
    envs: [{ name: lab, test: make e2e }]
  other-forge:
    status: 0
    scope: { in: true, verified: false, reason: "${w.otherForge}", ${at} }
  dead:
    status: 0
    decommissioned: { at: '2026-09-08T13:57:28.483Z', note: ${w.archive} }
  stopped:
    status: 0
    runtime: { host: ${w.nowhere}, deploy: make deploy }
  stopped-too:
    status: 0
    runtime: { host: ${w.nothing}, deploy: make deploy }
  stopped-three:
    status: 0
    runtime: { host: ${w.noMachine}, deploy: make deploy }
  live:
    status: 0
    runtime: { host: node-c, deploy: make deploy }
`;
}

/** Everything the code derives from an entry, without the free text. */
function facts(core) {
  const out = {};
  for (const name of REPOS) {
    const v = core.show(name);
    const i = core.interview(name);
    const w = core.where(name);
    const t = core.whereToTest(name);
    out[name] = {
      status: v.status, missing: v.missing, candidate: v.candidate, judged: v.judged_no_env,
      envs: (v.envs ?? []).map((e) => e.name), pending: i.pending.map((q) => q.id), silenced: Boolean(i.note),
      warnings: w.warnings.length, targets: t.targets.map((x) => x.env),
      dependents: (t.egress_dependents ?? []).map((d) => `${d.repo}/${d.env}`),
    };
  }
  const { registry: _r, root: _o, scope_age_days: _d, written_by: _w, reader_is_older: _i, ...summary } = core.summary();
  return { ...out, summary, listed: core.list().map((v) => v.name), unverified: core.list({ unverified: true }).map((v) => v.name) };
}

/** The statuses as they are on disk, before any scan recomputes them. */
const onDisk = (core) => core.list({ decommissioned: false }).map((v) => [v.name, v.status, v.missing]);

async function load(words) {
  const t = makeRoot();
  for (const r of REPOS) {
    const host = r === 'other-forge' ? 'gitlab.example.com' : 'github.com';
    t.repo(r, { remotes: { origin: `https://${host}/me/${r}.git` }, files: r === 'untouched' || r === 'judged' ? { Dockerfile: 'FROM scratch\n' } : {} });
  }
  writeFileSync(t.registry, registry(t.root, words));
  const core = await loadCore({ GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root });
  return { t, core };
}

test('legacy: a registry written in Italian gives the same statuses and answers as an English one', async () => {
  const it = await load(IT);
  const beforeScan = onDisk(it.core);
  await it.core.scan();
  const italian = facts(it.core);
  const en = await load(EN);
  assert.deepEqual(onDisk(en.core), beforeScan);
  await en.core.scan();
  assert.deepEqual(italian, facts(en.core));

  // And not only equal to each other: these are the values the Italian versions gave.
  assert.deepEqual(Object.fromEntries(REPOS.map((r) => [r, italian[r].status])), {
    proxy: 1, app: 1, direct: 0, inherits: 1, contradiction: 0, judged: 0, excluded: 0, 'other-forge': 0, dead: 0, stopped: 0, 'stopped-too': 0, 'stopped-three': 0, live: 0, untouched: 0,
  });
  assert.deepEqual(italian.proxy.dependents, ['inherits/lab'], '"nessuno" and "diretto" mean that there is no proxy');
  assert.ok(!italian.judged.pending.some((id) => id.startsWith('ci.')), 'with "nessuna" the CI questions are not asked');
  assert.equal(italian.contradiction.warnings, 2, 'no CI but a CI file filled in, and the scope never verified');
  assert.deepEqual(italian.stopped.envs, [], '"non gira" is not an environment');
  assert.deepEqual(italian['stopped-too'].envs, []);
  assert.deepEqual(italian['stopped-three'].envs, []);
  assert.deepEqual(italian.live.envs, ['prod']);
  assert.match(it.core.where('app').headline, /no CI; environments: mac/);
  assert.equal(it.core.where('app').warnings.some((x) => /does not match any git remote/.test(x)), false);
});

test('legacy: a judgement in Italian left by an old round is replaced, a human one is not', async () => {
  const { t, core } = await load(IT);
  writeFileSync(t.registry, registry(t.root, IT)
    .replace('  app:\n    status: 1\n', `  app:\n    status: 0\n    scope: { in: false, manual: true, verified: true, reason: non lo rilascio, checked_at: '2026-09-08T13:57:28.483Z' }\n`)
    .replace(`"${IT.otherForge}"`, `"${IT.notGithub}"`).replace('in: true, verified: false', 'in: false'));
  await core.scan();
  assert.equal(core.show('other-forge').scope.in, false, 'the premise: silenced by an old round');
  core.scopeToGithub('me', []);
  assert.equal(core.show('other-forge').scope.in, true);
  assert.match(core.show('other-forge').scope.reason, /^lives on gitlab\.example\.com/, 'new writes are in English');
  assert.equal(core.show('app').scope.in, false);
  assert.equal(core.show('app').scope.reason, 'non lo rilascio', 'the words of a human are not translated');
});

test('legacy: answering "nessuna" still means no CI, and is written as "none"', async () => {
  const { t, core } = await load(IT);
  await core.scan();
  core.answer('live', { 'ci.provider': 'github.com', 'ci.file': 'ci.yml' });
  const v = core.answer('live', { 'ci.provider': 'nessuna' });
  assert.deepEqual(v.dropped, ['ci.file'], 'it discards the same fields, and says so');
  assert.deepEqual(v.ci, { provider: 'none' });
  assert.equal(core.answer('live', { 'ci.provider': 'nessuna', 'ci.file': 'ci.yml' }).ci.provider, 'none');

  // The same answer in the other language is not a new confirmation.
  const before = core.show('app').confirmed_at;
  assert.equal(core.show('app').ci.provider, 'nessuna', 'reading does not rewrite the value');
  assert.equal(core.answer('app', { 'ci.provider': 'nessuna' }).confirmed_at, before);
  assert.equal(core.answer('app', { 'ci.provider': 'none' }).confirmed_at, before);
  assert.match(readFileSync(t.registry, 'utf8'), /^  judged:\n    status: 0\n    ci: \{ provider: nessuna \}$/m, 'entries nobody touched stay as they were');
});

/** Each case: the old invocation, the current one, and the steps needed before it. */
const add = ['hosts', '--add', 'node-b', '--address', '192.0.2.11'];
const CASES = [
  [['scan', '--incrementale'], ['scan', '--incremental']],
  [['list', '--senzaambiente', '1'], ['list', '--without-env', '1'], [['set', 'app', '--ci.provider', 'none']]],
  [['list', '--fuori', '1'], ['list', '--out-of-scope', '1'], [['scope', '--exclude', 'app', '--reason', 'x']]],
  [['list', '--fuori', '0'], ['list', '--out-of-scope', '0'], [['scope', '--exclude', 'app', '--reason', 'x']]],
  [['list', '--spariti', '1'], ['list', '--gone', '1'], ['remove other']],
  [['list', '--daverificare', '1'], ['list', '--unverified', '1']],
  [['scope', '--escludi', 'app', '--motivo', 'x y'], ['scope', '--exclude', 'app', '--reason', 'x y']],
  [['scope', '--escludi', 'app'], ['scope', '--exclude', 'app']],
  [['scope', '--includi', 'app'], ['scope', '--include', 'app'], [['scope', '--exclude', 'app', '--reason', 'x']]],
  [['scope', '--includi', '--sempre', 'app', '--motivo=x'], ['scope', '--include', '--pin', 'app', '--reason=x']],
  [['forget', 'other', '--anche-le-risposte'], ['forget', 'other', '--with-answers'], [['set', 'other', '--notes', 'x'], 'remove other']],
  [['hosts', '--scopri'], ['hosts', '--discover'], [['set', 'app', '--envs.add', 'ci'], ['set', 'app', '--envs.0.target', 'lxc on node-b']]],
  [['hosts', '--aggiungi', 'm1', '--tipo', 'LXC', '--indirizzo', '192.0.2.12', '--accesso', 'ssh m1', '--note', 'n'],
    ['hosts', '--add', 'm1', '--kind', 'LXC', '--address', '192.0.2.12', '--access', 'ssh m1', '--note', 'n']],
  [['hosts', '--dove', 'node-b'], ['hosts', '--where', 'node-b'], [add]],
  [['hosts', '--collega', 'node-b'], ['hosts', '--link', 'node-b'], [add, ['set', 'app', '--envs.add', 'ci'], ['set', 'app', '--envs.0.target', 'lxc on node-b']]],
  [['hosts', '--togli', 'node-b'], ['hosts', '--remove', 'node-b'], [add]],
  [['doppioni'], ['duplicates'], ['copy of app']],
];

/** Runs one invocation on a fresh root; returns what it printed and what it left on disk. */
function play(args, steps = []) {
  const t = makeRoot();
  const app = { remotes: { origin: 'https://github.com/me/app.git' }, files: { Dockerfile: 'FROM scratch\n' } };
  t.repo('app', app);
  t.repo('other', { remotes: { origin: 'https://gitlab.example.com/me/other.git' } });
  if (steps.includes('copy of app')) t.repo('app-copy', app);
  const env = { GIT_INFRA_REGISTRY: t.registry, GIT_INFRA_ROOT: t.root };
  assert.equal(cli(env, 'scan').code, 0);
  for (const s of steps) {
    if (s === 'remove other') { rmSync(`${t.root}/other`, { recursive: true }); assert.equal(cli(env, 'scan').code, 0); }
    else if (Array.isArray(s)) assert.equal(cli(env, ...s).code, 0, s.join(' '));
  }
  const clean = (s) => s.replaceAll(t.root, '<root>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<date>').replace(/"fingerprint": "[^"]+"/g, '"fingerprint": "<mtimes>"');
  const text = cli(env, ...args);
  const json = cli(env, ...args, '--json');
  return { code: text.code, out: clean(text.out), err: clean(text.err), json: clean(json.out), registry: clean(readFileSync(t.registry, 'utf8')) };
}

for (const [old, current, steps] of CASES) {
  test(`legacy: "${old.join(' ')}" is "${current.join(' ')}"`, () => {
    const a = play(old, steps);
    assert.deepEqual(a, play(current, steps));
    assert.notEqual(a.code, 2, `the old form is accepted: ${a.err}`);
  });
}

test('legacy: every alias in the table is covered above, works, and stays out of the help', async () => {
  const { COMMAND_ALIASES, OPTION_ALIASES } = await import('../dist/legacy.js');
  const used = new Set(CASES.flatMap(([[cmd, ...args]]) => [cmd, ...args.filter((a) => a.startsWith('--')).map((a) => `${cmd} ${a.split('=')[0]}`)]));
  const help = cli({}, '--help').out;
  for (const old of Object.keys(COMMAND_ALIASES)) {
    assert.ok(used.has(old), `no case for the command ${old}`);
    assert.doesNotMatch(help, new RegExp(`git-infra ${old}\\b`));
  }
  for (const [cmd, table] of Object.entries(OPTION_ALIASES)) {
    for (const [old, current] of Object.entries(table)) {
      assert.ok(used.has(`${cmd} --${old}`), `no case for ${cmd} --${old}`);
      assert.doesNotMatch(help, new RegExp(`--${old}\\b`));
      assert.match(help, new RegExp(`--${current}\\b`), `--${current} is in the help`);
    }
  }
  // An alias belongs to its command: elsewhere the same word is still an unknown option.
  assert.equal(cli({}, 'summary', '--motivo', 'x').code, 2);
});
