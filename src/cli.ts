import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import * as core from './core.js';
import { ADD_ENV, QUESTIONS, ENV_QUESTIONS } from './questions.js';
import { COMMAND_ALIASES, OPTION_ALIASES } from './legacy.js';
import { B, complain, DIM, GREEN, json as toJson, oneLine, printable, say, YELLOW } from './text.js';
import { VERSION } from './version.js';

const badge = (status: number, candidate: boolean) => (status === 1 ? GREEN('1') : candidate ? YELLOW('0?') : '0');

/** A wrong invocation: exits with 2 and touches nothing. */
export class UsageError extends Error {}

/**
 * What each command accepts. It serves two purposes: to refuse what would be ignored, and
 * to know which options do NOT take a value. Without it, `reset --yes app` read "app" as
 * the value of --yes and deleted the answers of every repo.
 */
interface Spec {
  /** How many arguments without dashes. */
  max: number;
  /** Present or absent: they never take the next word. */
  sw?: string[];
  /** They need a value; empty is a value, and it deletes the field. */
  val?: string[];
  /** On by itself or with 1, off with 0. */
  bin?: string[];
  /** The name can follow at once or be among the arguments: `--include --pin app`. */
  name?: string[];
  /** `set`: the core judges the field names, because it can explain which ones exist. */
  fields?: boolean;
}

const HOST_FIELDS = ['kind', 'address', 'access', 'arch', 'tech', 'egress-proxy', 'egress-via', 'note', 'alias'];
const HOST_ACTIONS = ['discover', 'add', 'remove', 'where', 'link'];
const REPO: Spec = { max: 1, sw: ['json'] };
const COMMANDS: Record<string, Spec> = {
  scan: { max: 0, sw: ['incremental', 'json'], val: ['repo'] },
  list: { max: 0, sw: ['candidates', 'json'], val: ['status', 'kind', 'q'], bin: ['without-env', 'decomm', 'out-of-scope', 'gone', 'unverified'] },
  status: REPO,
  show: REPO,
  where: REPO,
  test: REPO,
  clear: REPO,
  ask: { max: 1 },
  set: { max: 1, sw: ['json'], fields: true },
  scope: { max: 1, sw: ['pin', 'json'], val: ['github', 'reason'], name: ['include', 'exclude'] },
  reset: { max: 1, sw: ['yes', 'json'] },
  forget: { max: 1, sw: ['with-answers', 'json'] },
  hosts: { max: 0, sw: ['discover', 'json'], val: ['add', 'remove', 'where', 'link', ...HOST_FIELDS] },
  duplicates: { max: 0, sw: ['json'] },
  decomm: { max: 1, sw: ['undo', 'json'], val: ['note'] },
  summary: { max: 0, sw: ['json'] },
  serve: { max: 0, val: ['port'] },
  mcp: { max: 0 },
};

/** The current name of a command, also when it is called by its old Italian name. */
export const commandName = (cmd: string): string => (Object.hasOwn(COMMAND_ALIASES, cmd) ? COMMAND_ALIASES[cmd] : cmd);

export function parseArgs(cmd: string, argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const spec = COMMANDS[cmd];
  const aliases = OPTION_ALIASES[cmd] ?? {};
  const positional: string[] = [];
  const flags = Object.create(null) as Record<string, string | boolean>;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-') || a === '-') { positional.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    const typed = name.slice(2);
    const k = Object.hasOwn(aliases, typed) ? aliases[typed] : typed;
    const next = argv[i + 1];
    const hasNext = next !== undefined && !next.startsWith('--');
    if (!name.startsWith('--')) throw new UsageError(`unknown option "${name}" for "${cmd}"`);
    if (Object.hasOwn(flags, k)) throw new UsageError(`"${name}" is given twice`);
    if (spec.sw?.includes(k)) {
      if (inline !== undefined) throw new UsageError(`"${name}" does not take a value`);
      flags[k] = true;
    } else if (spec.bin?.includes(k)) {
      const v = inline ?? (next === '0' || next === '1' ? argv[++i] : '1');
      if (v !== '0' && v !== '1') throw new UsageError(`"${name}" needs 0 or 1, not "${v}"`);
      flags[k] = v === '1';
    } else if (spec.name?.includes(k)) {
      flags[k] = inline ?? (hasNext ? argv[++i] : true);
    } else if (spec.val?.includes(k) || (spec.fields && k)) {
      if (inline === undefined && !hasNext) throw new UsageError(`"${name}" needs a value${spec.fields ? ' (for one that starts with "--" write --field=value)' : ''}`);
      flags[k] = inline ?? argv[++i];
    } else throw new UsageError(`unknown option "${name}" for "${cmd}"`);
  }
  if (cmd === 'scope') {
    const actions = ['github', 'include', 'exclude'].filter((x) => flags[x] !== undefined);
    if (actions.length !== 1) throw new UsageError(actions.length ? `"scope" does one thing at a time: --${actions.join(' and --')}` : '"scope" needs --github USER, --include REPO or --exclude REPO');
    if (flags.pin && flags.include === undefined) throw new UsageError('"--pin" only works with "scope --include"');
    if (flags.reason !== undefined && flags.exclude === undefined && !flags.pin) throw new UsageError('"--reason" only works with "scope --exclude" and with "scope --include --pin"');
  }
  if (cmd === 'decomm' && flags.undo && flags.note !== undefined) throw new UsageError('"--note" does not work with "decomm --undo"');
  if (cmd === 'scope' && (flags.include === true || flags.exclude === true)) {
    if (positional.length === 0) throw new UsageError('"scope --include" and "--exclude" need the name of the repo');
  } else if (cmd === 'scope' && positional.length > 0) {
    throw new UsageError(`unexpected argument "${positional[0]}" for "${cmd}"`);
  }
  if (positional.length > spec.max) throw new UsageError(`unexpected argument "${positional[spec.max]}" for "${cmd}"`);
  if (cmd === 'list' && flags.status !== undefined && flags.status !== '0' && flags.status !== '1') {
    throw new UsageError(`"--status" needs 0 or 1, not "${flags.status}"`);
  }
  if (cmd === 'hosts') {
    const actions = HOST_ACTIONS.filter((x) => flags[x] !== undefined);
    if (actions.length > 1) throw new UsageError(`"hosts" does one thing at a time: --${actions.join(' and --')}`);
    const field = HOST_FIELDS.find((x) => flags[x] !== undefined);
    if (field && flags.add === undefined) throw new UsageError(`"--${field}" only works with "hosts --add NAME"`);
    const empty = actions.find((x) => flags[x] === '');
    if (empty) throw new UsageError(`"--${empty}" needs the name of a machine`);
  }
  if (cmd === 'serve' && flags.port !== undefined) {
    const port = Number(flags.port);
    if (flags.port === '' || !Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`"--port" needs a port, not "${flags.port}"`);
  }
  return { positional, flags };
}

/**
 * Is this a request for help? "-h" right after an option that takes a value is the value:
 * reading it as help printed the help, exited with 0 and saved nothing.
 */
export function wantsHelp(cmd: string, argv: string[]): boolean {
  const spec = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : undefined;
  const takesValue = (a: string | undefined) => {
    if (!spec || !a?.startsWith('--') || a.includes('=')) return false;
    const typed = a.slice(2);
    const aliases = OPTION_ALIASES[cmd] ?? {};
    const k = Object.hasOwn(aliases, typed) ? aliases[typed] : typed;
    return !spec.sw?.includes(k) && Boolean(spec.val?.includes(k) || spec.name?.includes(k) || spec.fields);
  };
  return argv.some((a, i) => a === '--help' || (a === '-h' && !takesValue(argv[i - 1])));
}

export const isCommand = (cmd: string): boolean => Object.hasOwn(COMMANDS, cmd);

export const HELP = `${B('git-infra')}: where the infra of each repo is, and how it is deployed.

  git-infra scan [--repo NAME]        scan the repos and refresh the evidence
  git-infra scan --incremental        skip the repos whose fingerprint is unchanged (see README)
  git-infra list [--status 0|1] [--kind K] [--q TEXT] [--candidates]
  git-infra status [REPO]             state of the repo (default: current directory)
  git-infra where [REPO]              short answer: CI, environments, files
                                      REPO is a name; a path must be absolute or start with "./" or "../"
  git-infra test [REPO]               where and how to test it before releasing
  git-infra ask [REPO]                interview: it asks, you answer
  git-infra set REPO --ci.provider gitlab.example.com --envs.0.test "make test" ...
  git-infra clear REPO                back to status 0 (keeps the scan evidence)
  git-infra decomm REPO [--note ...]  mark the repo as decommissioned (--undo to revert)
  git-infra scope --github USER       judge your repos on GitHub (through gh): leaves out forks,
                                     archived, private, not yours, dead remotes. A repo that
                                     lives on another forge is NOT judged and stays in
  git-infra scope --include REPO      drop the judgement: in now, the next round may say it again
  git-infra scope --include REPO --pin --reason ...   in by your decision, for good
  git-infra scope --exclude REPO --reason ...         out by your decision, for good
  git-infra list --unverified 1       repos in scope that nobody has ever judged
  git-infra reset [REPO] [--yes]      delete the answers, keep the facts (scan, remotes, scope)
  git-infra list --out-of-scope 1     repos out of scope
  git-infra list --decomm 1           decommissioned repos
  git-infra list --gone 1             entries whose repo is no longer on the disk
  git-infra forget REPO               forget an entry that is gone (--with-answers to force)
  git-infra duplicates                entries that share a remote: you decide which one to keep

  git-infra hosts                     inventory of the machines, with who uses them
  git-infra hosts --discover          hosts named in the entries but not declared yet
  git-infra hosts --add NAME [--kind ...] [--address ...] [--access ...] [--egress-proxy URL --egress-via REPO]
                                      [--arch ...] [--tech ...] [--alias a,b] [--note ...]
  git-infra hosts --remove NAME       remove a machine (refused if somebody uses it)
  git-infra hosts --where NAME        what runs on that machine
  git-infra hosts --link NAME         link the environments that name it in their text
  git-infra summary                   how many repos at 0 / 0? / 1
  git-infra list --without-env 1      judged, but with no place to test them
  git-infra serve [--port 7777]       local HTTP API (0 = any free port)
  git-infra mcp                       MCP server on stdio
  git-infra --version                 name and version, without reading the registry

  --json on every command except ask, serve and mcp. An option or an argument that the
  command does not use exits with 2 without touching the registry.

  Repo fields: ${QUESTIONS.map((q) => q.id).join(', ')}
  Fields of each environment: envs.N.${ENV_QUESTIONS.map((q) => q.field).join(', envs.N.')}
  New environment: --envs.add name
`;

async function ask(repo?: string): Promise<void> {
  const state = core.interview(repo);
  if (!state) {
    complain('Repo not found. Run first: git-infra scan');
    process.exitCode = 1;
    return;
  }
  say(`${B(oneLine(state.name))}  current status: ${badge(state.status, false)}`);
  if (state.pending.length === 0) {
    say('No open questions. Everything is answered.');
    return;
  }
  say(DIM('Enter = accept the suggestion · "-" = skip for good · "." = leave open · ctrl-c = stop, what you answered is saved\n'));
  const rl = createInterface({ input: stdin, output: stdout });
  // ctrl-c, ctrl-d or the end of the input: the question would stay without an answer for good.
  const closed = new Promise<undefined>((done) => { rl.once('close', () => done(undefined)); });
  let saved = 0;
  try {
    for (const q of state.pending) {
      const sug = q.suggestion ? ` [${q.suggestion}]` : '';
      if (q.hint) say(DIM(`  ${q.hint}`));
      if (q.research) say(DIM(`  where to look: ${q.research}`));
      const raw = (await Promise.race([rl.question(printable(oneLine(`${q.label}${sug} `))), closed]))?.trim();
      if (raw === undefined) {
        say(`\nInterrupted. Answers saved: ${saved}. Run "git-infra ask ${oneLine(state.name)}" to go on.`);
        process.exitCode = 1;
        return;
      }
      if (raw === '.') continue;
      const value = raw === '' ? (q.suggestion ?? '') : raw;
      const skipped = raw === '-' || value === '';
      // Saved one by one: whatever interrupts the interview, the answers given so far are there.
      if (!core.answer(state.name, skipped ? {} : { [q.id]: value }, skipped ? [q.id] : [], q.env)) {
        complain(`${oneLine(state.name)} is no longer in the registry: the answer was not saved.`);
        process.exitCode = 1;
        return;
      }
      saved++;
      // Answers that unlock further questions: they are asked in the same round.
      if (!skipped && (q.id === 'ci.provider' || q.id === ADD_ENV)) {
        const more = core.interview(state.name);
        if (more) {
          state.pending.push(...more.pending.filter((n) => n.id !== ADD_ENV && !state.pending.some((o) => o.id === n.id)));
          // Ask again whether there is one more environment, after this one is described.
          if (q.id === ADD_ENV) {
            const again = more.pending.find((n) => n.id === ADD_ENV);
            if (again) state.pending.push(again);
          }
        }
      }
    }
  } finally {
    rl.close();
  }
  const v = core.show(state.name);
  if (!v) return;
  say(`\n${B(oneLine(v.name))} → status ${badge(v.status, v.candidate)}${v.missing.length ? `  (missing: ${v.missing.join(', ')})` : ''}`);
  const rest = core.interview(state.name);
  if (rest && rest.pending.length) say(DIM(`Questions still open: ${rest.pending.length}. Run "git-infra ask ${oneLine(v.name)}" again.`));
}

export async function run(argv: string[]): Promise<void> {
  const [typed = 'help', ...rest] = argv;
  const cmd = commandName(typed);
  if (wantsHelp(cmd, rest)) { say(HELP); return; }
  const { positional, flags } = isCommand(cmd) ? parseArgs(cmd, rest) : { positional: [], flags: {} as Record<string, string | boolean> };
  const json = Boolean(flags.json);

  switch (cmd) {
    case 'scan': {
      const r = await core.scan({ repo: typeof flags.repo === 'string' ? flags.repo : undefined, incremental: Boolean(flags.incremental) });
      if (flags.repo !== undefined && r.scanned + r.skipped === 0) { complain(`Repo not found on the disk, under ${r.root}.`); process.exitCode = 1; return; }
      if (json) { console.log(toJson(r)); return; }
      say(`Scanned ${r.scanned} repos in ${r.root}. Updated: ${r.changed.length}.${r.skipped ? ` Skipped because unchanged: ${r.skipped}.` : ''}${r.vanished ? ` Repos gone from the disk: ${r.vanished}.` : ''}`);
      if (r.skipped) say(DIM('The fingerprint looks at the root and at .git: a deeper change that does not touch them can be missed. Run a full scan when it matters.'));
      const s = core.summary();
      if ((s.scope_age_days ?? 0) > 30) say(DIM(`The scope was last verified ${s.scope_age_days} days ago.`));
      if (s.unverified) say(DIM(`Repos in scope that were never judged: ${s.unverified}. Run "git-infra scope --github USER", or use --include/--exclude by hand.`));
      say(`In scope (${s.inScope}/${s.total}): ${s.defined} defined (1) · ${s.candidates} to fill in (0?) · ${s.judgedNoEnv} with no place to test them (0) · ${s.empty} empty (0) · ${s.decommissioned} decommissioned.`);
      return;
    }
    case 'list': {
      const items = core.list({
        status: flags.status !== undefined ? (Number(flags.status) as 0 | 1) : undefined,
        kind: typeof flags.kind === 'string' ? flags.kind : undefined,
        query: typeof flags.q === 'string' ? flags.q : undefined,
        candidates: Boolean(flags.candidates),
        judgedNoEnv: Boolean(flags['without-env']),
        decommissioned: flags.decomm !== undefined ? Boolean(flags.decomm) : undefined,
        outOfScope: flags['out-of-scope'] !== undefined ? Boolean(flags['out-of-scope']) : undefined,
        gone: flags.gone !== undefined ? Boolean(flags.gone) : undefined,
        unverified: flags.unverified !== undefined ? Boolean(flags.unverified) : undefined,
      });
      if (json) { console.log(toJson(items)); return; }
      for (const v of items) {
        const bits = [v.ci?.provider, v.runtime?.host, (v.kinds ?? []).slice(0, 3).join('+')].filter(Boolean).join(' · ');
        say(`${badge(v.status, v.candidate)}${v.candidate ? ' ' : '  '}${oneLine(v.name).padEnd(32)} ${DIM(oneLine(bits))}`);
      }
      say(DIM(`\nRepos: ${items.length}.`));
      return;
    }
    case 'status':
    case 'show': {
      const v = core.show(positional[0]);
      if (!v) { complain('Repo not found.'); process.exitCode = 1; return; }
      if (json) { console.log(toJson(v)); return; }
      say(`${B(oneLine(v.name))}  status ${v.missing_since ? 'FOLDER GONE' : v.scope?.in === false ? 'OUT OF SCOPE' : v.decommissioned ? 'DECOMMISSIONED' : badge(v.status, v.candidate)}`);
      if (v.scope?.in === false) say(`  excluded  ${v.scope.reason}${v.scope.manual ? ' (your decision)' : ''}`);
      else if (core.isUnverified(v)) say(`  scope     ${DIM(v.scope?.reason ?? 'never verified: in by default')}`);
      if (v.decommissioned) say(`  decomm    ${[v.decommissioned.note, v.decommissioned.archive].filter(Boolean).join(' · ')}`);
      if (v.path) say(`  path      ${oneLine(v.path)}`);
      if (v.kinds?.length) say(`  evidence  ${v.kinds.join(', ')}${v.truncated ? `  ${B('(INCOMPLETE: the scanner stopped at its limit)')}` : ''}`);
      if (v.ci) say(`  ci        ${Object.entries(v.ci).map(([k, x]) => `${k}=${x}`).join('  ')}`);
      for (const e of v.envs ?? []) {
        say(`  env       ${B(oneLine(e.name))}${e.target ? `: ${e.target}` : ''}`);
        const row = [e.access && `access: ${e.access}`, e.arch, e.tech, e.push && `push: ${e.push}`, e.test && `test: ${e.test}`, e.egress_proxy && `goes out via: ${e.egress_proxy}${e.egress_via ? ` (${e.egress_via})` : ''}`].filter(Boolean).join('  ·  ');
        if (row) say(`            ${DIM(row)}`);
      }
      if (v.secrets) say(`  secrets   ${v.secrets}`);
      if (v.runbook) say(`  runbook   ${v.runbook}`);
      if (v.notes) say(`  notes     ${v.notes}`);
      if (v.missing.length) say(`  ${DIM(`missing: ${v.missing.join(', ')} → git-infra ask ${oneLine(v.name)}`)}`);
      return;
    }
    case 'where': {
      const w = core.where(positional[0]);
      if (!w) { complain('Repo not found.'); process.exitCode = 1; return; }
      if (json) { console.log(toJson(w)); return; }
      say(`${B(oneLine(w.name))}  [${w.status}]  ${w.headline}`);
      for (const e of w.envs ?? []) say(`  ${oneLine(e.name).padEnd(12)} ${[e.target, e.access, e.arch, e.tech].filter(Boolean).join(' · ')}${e.test ? `\n               ${DIM(`test: ${e.test}`)}` : ''}${e.egress_proxy ? `\n               ${DIM(`goes out via: ${e.egress_proxy}${e.egress_via ? ` (${e.egress_via})` : ''}`)}` : ''}`);
      for (const x of w.warnings) say(`  ${B('!')}  ${x}`);
      for (const f of w.files.slice(0, 20)) say(`  ${DIM(oneLine(f))}`);
      return;
    }
    case 'ask':
      await ask(positional[0]);
      return;
    case 'test': {
      const t = core.whereToTest(positional[0]);
      if (!t) { complain('Repo not found.'); process.exitCode = 1; return; }
      if (json) { console.log(toJson(t)); return; }
      say(`${B(oneLine(t.name))}  [${t.status}]  where to test it before releasing:`);
      say(t.answer.split('\n').map((l) => `  ${l}`).join('\n'));
      return;
    }
    case 'set': {
      const repo = positional[0];
      const answers = Object.create(null) as Record<string, string>;
      for (const [k, v] of Object.entries(flags)) {
        if (k === 'json') continue;
        answers[k] = String(v);
      }
      const skip = typeof flags.skip === 'string' ? flags.skip.split(',') : [];
      delete answers.skip;
      const v = core.answer(repo, answers, skip);
      if (!v) { complain('Repo not found.'); process.exitCode = 1; return; }
      if (json) console.log(toJson(v));
      else say(`${oneLine(v.name)} → status ${v.status}${v.missing.length ? ` (missing: ${v.missing.join(', ')})` : ''}`);
      // A write that discards fields, or that points to a machine that does not exist, must
      // not go through silently.
      if (v.dropped?.length) complain(`${B('WARNING')}: declaring that there is no CI deleted ${v.dropped.join(', ')}.`);
      if (v.unknown_hosts?.length) complain(`${B('WARNING')}: ${v.unknown_hosts.join(', ')}. This machine is not in the inventory, so it fills in nothing. Declare it with "git-infra hosts --add".`);
      return;
    }
    case 'scope': {
      const reason = typeof flags.reason === 'string' ? flags.reason : undefined;
      const exclude = typeof flags.exclude === 'string' ? flags.exclude : flags.exclude === true ? positional[0] : undefined;
      if (exclude) {
        if (!reason) { complain('To exclude by hand --reason "why" is required: in six months an exclusion without a reason is a mystery.'); process.exitCode = 1; return; }
        const re = core.excludeFromScope(exclude, reason);
        if (!re) { complain('Repo not found.'); process.exitCode = 1; return; }
        if (json) { console.log(toJson(re)); return; }
        say(`${oneLine(re.name)} → out of scope by your decision: ${reason}. No recompute will bring it back in.`);
        return;
      }
      // --include brings back a repo that was excluded by mistake.
      const include = typeof flags.include === 'string' ? flags.include : flags.include === true ? positional[0] : undefined;
      if (include && flags.pin) {
        if (!reason) { complain('To pin a decision --reason "why" is required.'); process.exitCode = 1; return; }
        const ri = core.pinScope(include, true, reason);
        if (!ri) { complain('Repo not found.'); process.exitCode = 1; return; }
        if (json) { console.log(toJson(ri)); return; }
        say(`${oneLine(ri.name)} → in by your decision: ${reason}. No recompute takes it out.`);
        return;
      }
      if (include) {
        const ri = core.includeInScope(include);
        if (!ri) { complain('Repo not found.'); process.exitCode = 1; return; }
        if (json) { console.log(toJson(ri)); return; }
        const why = ri.previous?.reason ?? 'excluded';
        say(ri.previous?.in === false ? `${oneLine(ri.name)} put back in scope (it was out: ${why}).`
          : `${oneLine(ri.name)} was already in scope.${ri.previous ? ` The judgement on it was dropped (${ri.previous.reason ?? 'judged by a round on github'}).` : ''}`);
        return;
      }
      const owner = typeof flags.github === 'string' ? flags.github : undefined;
      if (!owner) { complain('"--github" needs the name of an account.'); process.exitCode = 1; return; }
      const r = core.scopeToGithub(owner);
      if (json) { console.log(toJson(r)); return; }
      say(`Scope: ${B(String(r.in))} repos in, ${r.out} out, ${r.unassessed} cannot be judged from here (they live on another forge: left in)${r.manual ? `, ${r.manual} pinned by you and left alone` : ''}.`);
      for (const [reason, n] of Object.entries(r.reasons).sort((a, b) => b[1] - a[1])) say(`  ${String(n).padStart(4)}  ${reason}`);
      if (r.not_cloned.length) {
        say(`\nRepos that would be in scope but have no copy on this disk, so they cannot be scanned or tested: ${B(String(r.not_cloned.length))}`);
        say(`  ${r.not_cloned.join(', ')}`);
        say(DIM('Clone them if you want to work on them: no entry is invented for something that cannot be looked at.'));
      }
      return;
    }
    case 'reset': {
      const target = positional[0];
      if (target === undefined && !flags.yes) {
        complain('This deletes the answers of ALL repos. Repeat with --yes if that is what you want.');
        process.exitCode = 1;
        return;
      }
      const n = core.reset(target);
      if (target !== undefined && n === 0) { complain('Repo not found.'); process.exitCode = 1; return; }
      if (json) { console.log(toJson({ reset: n })); return; }
      say(`Answers deleted. Repos: ${n}. Scan evidence, remotes and scope stay.`);
      return;
    }
    case 'forget': {
      const r = core.forget(positional[0], Boolean(flags['with-answers']));
      if (!r) { complain('Repo not found.'); process.exitCode = 1; return; }
      if (r.refused) { complain(`${oneLine(r.name)}: ${r.refused}`); process.exitCode = 1; return; }
      if (json) { console.log(toJson(r)); return; }
      say(`${oneLine(r.name)} forgotten.`);
      return;
    }
    case 'hosts': {
      if (flags.discover) {
        const c = core.discoverHosts();
        if (json) { console.log(toJson(c)); return; }
        const fresh = c.filter((x) => !x.known);
        say(`Machine names found in the entries: ${c.length}. Not yet in the inventory: ${B(String(fresh.length))}.\n`);
        for (const x of fresh.slice(0, 30)) {
          say(`  ${x.candidate.padEnd(18)} ${DIM(`${x.kind}, environments: ${x.where.length} (${x.where.slice(0, 3).map((w) => `${oneLine(w.repo)}/${oneLine(w.env)}`).join(', ')})`)}`);
        }
        say(DIM('\nNothing is touched: the descriptions you wrote stay where they are. Declare a machine with "hosts --add NAME ...", then link an environment with "set REPO --envs.N.host NAME".'));
        return;
      }
      if (typeof flags.link === 'string') {
        const r = core.linkHost(flags.link);
        if (r.refused) { complain(`${oneLine(r.name)}: ${r.refused}`); process.exitCode = 1; return; }
        if (json) { console.log(toJson(r)); return; }
        say(`${oneLine(r.name)}: environments linked: ${B(String(r.linked.length))}.${r.linked.length ? ` ${r.linked.map((l) => `${l.repo}/${l.env}`).join(', ')}` : ''}`);
        for (const a of r.ambiguous) {
          say(`  ${B('not linked')} ${oneLine(a.repo)}/${oneLine(a.env)}: it names ${a.hosts.join(' and ')}. Link it by hand with "set ${oneLine(a.repo)} --envs.N.host NAME".`);
        }
        say(DIM('The descriptions written by hand were not touched: the host fills in only the empty fields.'));
        return;
      }
      if (typeof flags.remove === 'string') {
        const r = core.removeHost(flags.remove);
        if (r.refused) { complain(`${oneLine(r.name)}: ${r.refused}`); process.exitCode = 1; return; }
        if (json) { console.log(toJson(r)); return; }
        say(`${oneLine(r.name)} removed from the inventory.`);
        return;
      }
      if (typeof flags.add === 'string') {
        const h = core.setHost(flags.add, {
          kind: typeof flags.kind === 'string' ? flags.kind : undefined,
          address: typeof flags.address === 'string' ? flags.address : undefined,
          access: typeof flags.access === 'string' ? flags.access : undefined,
          arch: typeof flags.arch === 'string' ? flags.arch : undefined,
          tech: typeof flags.tech === 'string' ? flags.tech : undefined,
          egress_proxy: typeof flags['egress-proxy'] === 'string' ? flags['egress-proxy'] : undefined,
          egress_via: typeof flags['egress-via'] === 'string' ? flags['egress-via'] : undefined,
          notes: typeof flags.note === 'string' ? flags.note : undefined,
          aliases: typeof flags.alias === 'string' ? flags.alias.split(',').map((x) => x.trim()).filter(Boolean) : undefined,
        });
        if (!h) { complain('Cannot write the machine.'); process.exitCode = 1; return; }
        if (json) { console.log(toJson(h)); return; }
        say(`${oneLine(h.name)}: ${[h.kind, h.address, h.arch].filter(Boolean).join(' · ') || 'declared'}${h.mentionedBy.length ? `. Environments that name it in their text and can be linked: ${h.mentionedBy.length}` : ''}`);
        return;
      }
      if (typeof flags.where === 'string') {
        const h = core.hosts().find((x) => x.name === flags.where);
        if (!h) { complain('Machine not in the inventory.'); process.exitCode = 1; return; }
        if (json) { console.log(toJson(h)); return; }
        say(`${B(oneLine(h.name))}  ${[h.kind, h.address, h.arch, h.tech].filter(Boolean).join(' · ')}`);
        if (h.access) say(`  access    ${h.access}`);
        if (h.egress_proxy) say(`  goes out  ${h.egress_proxy}${h.egress_via ? ` (${h.egress_via})` : ''}`);
        if (h.usedBy.length) { say('  runs here:'); for (const u of h.usedBy) say(`    ${u.repo} / ${u.env}`); }
        if (h.mentionedBy.length) { say(DIM('  named in the text, to be linked:')); for (const u of h.mentionedBy) say(DIM(`    ${u.repo} / ${u.env}`)); }
        return;
      }
      const all = core.hosts();
      if (json) { console.log(toJson(all)); return; }
      if (!all.length) { say('Empty inventory. "git-infra hosts --discover" proposes the machines already named in the entries.'); return; }
      for (const h of all) {
        say(`${oneLine(h.name).padEnd(16)} ${[h.kind, h.address, h.arch].filter(Boolean).join(' · ').padEnd(40)} ${DIM(`${h.usedBy.length} linked, ${h.mentionedBy.length} to link`)}`);
      }
      return;
    }
    case 'duplicates': {
      const g = core.duplicates();
      if (json) { console.log(toJson(g)); return; }
      // To decide = more than one live entry not yet settled by hand.
      const open = g.filter((x) => x.entries.filter((e) => !e.gone && !e.decided).length > 1);
      say(`Groups of entries that share a remote: ${g.length}. With more than one live entry, so to be decided: ${B(String(open.length))}.\n`);
      for (const x of open) {
        say(`  ${x.remote}`);
        for (const e of x.entries) say(`    ${e.gone ? 'gone   ' : e.decided ? 'decided' : 'LIVE   '}  ${oneLine(e.name).padEnd(30)} ${e.answered ? 'has answers' : ''}`);
      }
      const settled = g.length - open.length;
      if (settled) say(DIM(`\nOther groups: ${settled}. They have at most one live entry left to decide; an entry that is gone can be dropped with "git-infra forget NAME".`));
      say(DIM('None of these is judged automatically: guessing which one is the copy would hide a real repo. Decide with "scope --exclude REPO --reason ..." or "forget".'));
      return;
    }
    case 'decomm': {
      const v = core.decommission(positional[0], typeof flags.note === 'string' ? flags.note : undefined, Boolean(flags.undo));
      if (!v) { complain('Repo not found.'); process.exitCode = 1; return; }
      if (json) { console.log(toJson(v)); return; }
      say(v.decommissioned
        ? `${oneLine(v.name)} → decommissioned${v.decommissioned.archive ? ` (archive: ${v.decommissioned.archive})` : ''}. It will no longer be asked about or proposed for a release.`
        : `${oneLine(v.name)} → active again.`);
      return;
    }
    case 'clear': {
      const v = core.clear(positional[0]);
      if (!v) { complain('Repo not found.'); process.exitCode = 1; return; }
      if (json) { console.log(toJson(v)); return; }
      say(`${oneLine(v.name)} → status 0.`);
      return;
    }
    case 'summary': {
      const s = core.summary();
      if (json) { console.log(toJson(s)); return; }
      if (s.reader_is_older) {
        complain(`${B('WARNING')}: the registry was written by git-infra ${s.written_by}, this copy is ${s.version}. Update before you write, or you may save fields that the newer version has changed.`);
      }
      say(`registry: ${s.registry}\nroot:     ${s.root}`);
      say(`Repos: ${s.total} in total, ${B(String(s.inScope))} in scope (${s.outOfScope} out)`);
      say(`in scope: ${s.defined} defined (1) · ${s.candidates} to fill in (0?) · ${s.judgedNoEnv} with no place to test them (0) · ${s.empty} empty (0) · ${s.decommissioned} decommissioned${s.gone ? ` · ${s.gone} gone from the disk` : ''}`);
      if (s.unverified) say(`Never judged: ${B(String(s.unverified))} of the ${s.inScope} in scope. They are in by default (git-infra list --unverified 1)`);
      if ((s.scope_age_days ?? 0) > 30) say(`The scope was verified ${s.scope_age_days} days ago: repos change state, run "git-infra scope --github USER" again`);
      say(DIM(`git-infra ${s.version}`));
      return;
    }
    case '--version':
      // Not through core.summary(): the version must be available even with a broken registry.
      say(`git-infra ${VERSION}`);
      return;
    case 'help':
    case '--help':
    case '-h':
      say(HELP);
      return;
    default:
      // 2 = wrong invocation, 1 = the command exists but did not succeed. Everything goes
      // to stderr: whoever reads stdout expects data, not the help.
      complain(`git-infra: ${cmd.startsWith('-') ? 'unknown option' : 'unknown command'} "${cmd}"\n`);
      complain(HELP);
      process.exitCode = 2;
  }
}
