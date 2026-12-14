import { existsSync } from 'node:fs';
import { decommArchive, detect, fingerprint, findRepos, forgeHost, type Detection } from './detect.js';
import { confirm, ensureEntry, InputError, loadRegistry, remotesChanged, registryPath, repoExists, resolveRepoName, saveRegistry, setRegistryPath, withRegistry } from './registry.js';
import { ADD_ENV, REMOVE_ENV, QUESTIONS, allQuestions, computeStatus, hasProxy, isAnswered, isTestCommand, judgedNoEnv, missingRequired, pendingQuestions, reindexSkipped, setAnswer, writableQuestions, type PendingQuestion } from './questions.js';
import type { EnvEntry, Registry, RepoEntry, Scope, Status, Host } from './types.js';
import { listGithubRepos, type GithubRepo } from './github.js';
import { isNoCi, NO_CI } from './legacy.js';
import { VERSION } from './version.js';

export { InputError, registryPath, setRegistryPath, loadRegistry, saveRegistry, withRegistry };
export { defaultRoot } from './registry.js';
export { QUESTIONS } from './questions.js';
export type { PendingQuestion } from './questions.js';
export type { RepoEntry, Registry, Status, Evidence } from './types.js';

export interface RepoView extends RepoEntry {
  name: string;
  /** Fields removed by this call, when declaring "no CI" cleared stale answers. */
  dropped?: string[];
  /**
   * Environments that name a machine not declared in the inventory. The name stays
   * written but fills in nothing: without saying so, a mistyped host would look like a
   * good link.
   */
  unknown_hosts?: string[];
  /** Required questions still open; empty means the entry can be status 1. */
  missing: string[];
  /** To be filled in: at 0, with evidence on the disk or with an environment half described. */
  candidate: boolean;
  /**
   * Judged by a human and still at 0: it has no environment to be tested in. This is an
   * answer, not something to do, and must not be confused with a repo nobody looked at.
   */
  judged_no_env: boolean;
}

function view(name: string, entry: RepoEntry, inventory?: Record<string, Host>): RepoView {
  const inv = inventory ?? loadRegistry().hosts ?? {};
  const missing = missingRequired(entry, inv);
  const status = computeStatus(entry, inv);
  const open = status === 0 && !entry.decommissioned && !entry.missing_since && entry.scope?.in !== false;
  const judged = judgedNoEnv(entry);
  const unknownHosts = (entry.envs ?? [])
    .filter((e) => e.host && !inv[e.host])
    .map((e) => `${e.name} → ${e.host}`);
  return {
    ...(unknownHosts.length ? { unknown_hosts: unknownHosts } : {}),
    name,
    ...entry,
    status,
    missing: entry.decommissioned || entry.scope?.in === false ? [] : missing,
    // `!judged`: a repo judged to have no place to be tested leaves the pile even if it
    // stays at 0, otherwise the list of candidates never shrinks and stops measuring anything.
    candidate: open && !judged && ((entry.detected?.length ?? 0) > 0 || (entry.envs?.length ?? 0) > 0),
    judged_no_env: open && judged,
  };
}

/** `scanned` and `skipped` both at 0 with a repo asked for: there is no such repo on the disk. */
export interface ScanResult { root: string; scanned: number; skipped: number; vanished: number; changed: string[]; repos: RepoView[] }

/**
 * Walking many repos can take over a second. In the VS Code extension that runs on the
 * extension host thread, so yield between repos and let the UI breathe.
 */
export async function scan(opts: { repo?: string; incremental?: boolean; onProgress?: (done: number, total: number, name: string) => void } = {}): Promise<ScanResult> {
  const reg = loadRegistry();
  const all = findRepos(reg.root);
  const wanted = opts.repo !== undefined ? resolveRepoName(reg, opts.repo) : undefined;
  const targets = opts.repo !== undefined ? all.filter((r) => r.name === wanted || r.path === opts.repo) : all;
  const everyName = new Set([...all.map((r) => r.name), ...Object.keys(reg.repos)]);
  const changed: string[] = [];
  const repos: RepoView[] = [];
  const detections = new Map<string, { d: Detection; archive?: string; print: string }>();

  let done = 0;
  let skipped = 0;
  for (const r of targets) {
    const print = fingerprint(r.path);
    const previous = reg.repos[r.name];
    if (opts.incremental && previous?.fingerprint === print && previous.detected) {
      skipped++;
      continue;
    }
    const d = detect(r.path);
    detections.set(r.name, { d, archive: decommArchive(reg.root, r.name, everyName), print });
    if (++done % 25 === 0) {
      opts.onProgress?.(done, targets.length, r.name);
      await new Promise((r2) => setImmediate(r2));
    }
  }

  // Only now take the lock, so a long walk never blocks the panel or the MCP server.
  return withRegistry((live) => {
    for (const r of targets) {
      const found = detections.get(r.name);
      if (!found) continue;
      const entry = ensureEntry(live, r.name);
      const before = JSON.stringify([entry.path, entry.kinds, entry.detected, entry.remotes]);
      entry.path = r.path;
      entry.kinds = found.d.kinds;
      entry.remotes = found.d.remotes;
      entry.detected = found.d.evidence;
      entry.detected_at = new Date().toISOString();
      entry.fingerprint = found.print;
      if (found.d.truncated) entry.truncated = true;
      else delete entry.truncated;
      // An archive that a human has already overruled does not retire the repo again.
      if (found.archive && !entry.decommissioned && entry.archive_ignored !== found.archive) {
        entry.decommissioned = { at: new Date().toISOString(), archive: found.archive, note: 'archive found in decomm/' };
      }
      delete entry.missing_since;
      if (JSON.stringify([entry.path, entry.kinds, entry.detected, entry.remotes]) !== before) changed.push(r.name);
      repos.push(view(r.name, entry, live.hosts ?? {}));
    }
    // Entries whose folder is gone: their evidence describes something that no longer
    // exists, which is worse than no evidence. Keep the answers, drop the facts.
    let vanished = 0;
    if (opts.repo === undefined) {
      const seen = new Set(targets.map((r) => r.name));
      for (const [name, entry] of Object.entries(live.repos)) {
        if (seen.has(name) || !entry.path || existsSync(entry.path)) continue;
        entry.missing_since ??= new Date().toISOString();
        if (entry.detected || entry.kinds) {
          delete entry.detected;
          delete entry.detected_at;
          delete entry.kinds;
          changed.push(name);
        }
        vanished++;
      }
    }
    return { root: live.root, scanned: targets.length - skipped, skipped, vanished, changed, repos };
  });
}

export function list(filter: { status?: Status; kind?: string; query?: string; candidates?: boolean; judgedNoEnv?: boolean; decommissioned?: boolean; outOfScope?: boolean; gone?: boolean; unverified?: boolean } = {}): RepoView[] {
  const reg = loadRegistry();
  const inv = reg.hosts ?? {};
  return Object.entries(reg.repos)
    .map(([name, entry]) => view(name, entry, inv))
    .filter((v) => {
      // Asking for a category explicitly beats the defaults. Without this, "--gone 1" hid
      // most of the gone entries: the implicit exclusion of the repos out of scope was
      // still applied on top of the filter that was asked for.
      const explicit = filter.outOfScope !== undefined || filter.gone !== undefined
        || filter.decommissioned !== undefined;
      if (filter.unverified !== undefined && isUnverified(v) !== filter.unverified) return false;
      if (filter.gone !== undefined && Boolean(v.missing_since) !== filter.gone) return false;
      if (filter.outOfScope !== undefined && (v.scope?.in === false) !== filter.outOfScope) return false;
      if (!explicit && v.scope?.in === false) return false;
      if (filter.decommissioned !== undefined && Boolean(v.decommissioned) !== filter.decommissioned) return false;
      if (!explicit && v.decommissioned) return false;
      if (!explicit && v.missing_since) return false;
      if (filter.status !== undefined && v.status !== filter.status) return false;
      if (filter.candidates && !v.candidate) return false;
      if (filter.judgedNoEnv && !v.judged_no_env) return false;
      if (filter.kind && !(v.kinds ?? []).includes(filter.kind)) return false;
      if (filter.query && !name_matches(v, filter.query)) return false;
      return true;
    })
    .sort((a, b) => b.status - a.status || a.name.localeCompare(b.name));
}

function name_matches(v: RepoView, q: string): boolean {
  const hay = [v.name, v.runtime?.host, v.ci?.provider, ...(v.kinds ?? []), ...(v.runtime?.urls ?? [])].join(' ').toLowerCase();
  return hay.includes(q.toLowerCase());
}

export function show(hint?: string): RepoView | undefined {
  const reg = loadRegistry();
  const name = resolveRepoName(reg, hint);
  if (!name) return undefined;
  const entry = reg.repos[name];
  return entry ? view(name, entry, reg.hosts ?? {}) : undefined;
}

/** The short answer to "where is the infra for this repo, and how does CI work". */
export function where(hint?: string): {
  name: string;
  status: Status;
  headline: string;
  ci?: RepoEntry['ci'];
  runtime?: RepoEntry['runtime'];
  files: string[];
  envs?: EnvEntry[];
  remotes?: RepoEntry['remotes'];
  warnings: string[];
  missing: string[];
} | undefined {
  const v = show(hint);
  if (!v) return undefined;
  const files = (v.detected ?? []).map((e) => `${e.file} (${e.kind})`);
  let headline: string;
  if (v.missing_since) {
    headline = `The folder ${v.path ?? ''} no longer exists (missing since ${v.missing_since.slice(0, 10)}). Only the answers given by hand remain; the evidence from the disk was dropped because it can no longer be verified.`;
  } else if (v.scope?.in === false) {
    headline = `Out of scope: ${v.scope.reason ?? 'excluded'}. It is neither asked about nor proposed for a release.`;
  } else if (v.decommissioned) {
    headline = `Repo DECOMMISSIONED${v.decommissioned.note ? ` (${v.decommissioned.note})` : ''}${v.decommissioned.archive ? `, archived in ${v.decommissioned.archive}` : ''}. It is not released and not deployed: do not ask anything else.`;
  } else if (v.status === 1) {
    const envs = (v.envs ?? []).map((e) => `${e.name}${e.target ? ` (${e.target})` : ''}`);
    const bits = [
      !v.ci?.provider ? 'CI not recorded' : isNoCi(v.ci.provider) ? 'no CI' : `CI on ${v.ci.provider}${v.ci.file ? ` (${v.ci.file})` : ''}`,
      envs.length ? `environments: ${envs.join(', ')}` : undefined,
    ].filter(Boolean);
    headline = `Infra defined: ${bits.join('; ')}.`;
  } else if (v.envs?.length) {
    headline = `Infra only PARTLY defined: environments: ${v.envs.map((e) => e.name).join(', ')}. Still missing: ${v.missing.join(', ') || 'a test command'}.`;
  } else if (v.candidate) {
    headline = `Infra NOT defined: the scan found evidence (${(v.kinds ?? []).join(', ')}) but nobody has confirmed it. Missing: ${v.missing.join(', ') || 'confirmation'}.`;
  } else if (v.judged_no_env) {
    headline = `Judged, and it has NO environment to be tested in: ${v.ci?.provider && !isNoCi(v.ci.provider) ? `the CI on ${v.ci.provider} is the only test there is` : v.ci?.provider ? 'there is neither a CI nor a place to run it' : 'the question was skipped for good'}. The 0 here is an answer, not an open question.`;
  } else {
    headline = 'Infra not defined, and no evidence on the disk.';
  }
  const warnings: string[] = [];
  const other = remotesChanged(v);
  if (other) warnings.push(other);
  const hosts = (v.remotes ?? []).filter((r) => r.host).map((r) => r.host as string);
  // An answer written when a personal ssh alias was still read as a forge of its own.
  const provider = v.ci?.provider && forgeHost(v.ci.provider);
  if (provider && !isNoCi(provider) && hosts.length && !hosts.includes(provider)) {
    warnings.push(`ci.provider = "${provider}" does not match any git remote of the repo (${hosts.join(', ')}): check on which instance the CI really runs.`);
  }
  const archivedOnly = (v.remotes ?? []).filter((r) => r.host === provider && r.archived);
  if (provider && archivedOnly.length && archivedOnly.length === (v.remotes ?? []).filter((r) => r.host === provider).length) {
    warnings.push(`The only remote on ${provider} is archived or has no push: that CI probably no longer runs.`);
  }
  if (v.truncated) {
    warnings.push('The scanner stopped at its file limit on this repo: the list of evidence is incomplete, so a file missing here does NOT prove that it does not exist. Check by hand before you conclude.');
  }
  if (isUnverified(v) && v.scope?.in !== false) {
    warnings.push(v.scope?.reason
      ? `Scope not judged: ${v.scope.reason}. It is in by default, not because it was verified.`
      : 'Scope never verified: it is in by default. Run "git-infra scope" or decide by hand with --include/--exclude.');
  }
  const ciFields = Object.entries(v.ci ?? {}).filter(([k, x]) => k !== 'provider' && x).map(([k]) => `ci.${k}`);
  if (isNoCi(v.ci?.provider) && ciFields.length) {
    warnings.push(`ci.provider says "${v.ci?.provider}" but ${ciFields.join(', ')} ${ciFields.length === 1 ? 'is' : 'are'} filled in: one of the two is wrong.`);
  }
  if (v.unknown_hosts?.length) {
    warnings.push(`These environments name a machine that is NOT in the inventory: ${v.unknown_hosts.join(', ')}. The name is written but fills in no field, so a typo here looks like a good link. Declare it with "git-infra hosts --add NAME" or correct the field.`);
  }
  const dependents = egressDependents(v.name);
  if (dependents.length) warnings.push(egressWarning(dependents));
  if (v.status === 0 && hosts.length > 1) {
    warnings.push(`The repo has remotes on several forges (${[...new Set(hosts)].join(', ')}): the CI instance must be chosen by hand, it cannot be deduced.`);
  }
  const inv = loadRegistry().hosts ?? {};
  return { name: v.name, status: v.status, headline, ci: v.ci, runtime: v.runtime, envs: (v.envs ?? []).map((e) => resolveEnv(e, inv)), files, remotes: v.remotes, warnings, missing: v.missing };
}

export interface TestTarget {
  env: string;
  target?: string;
  access?: string;
  arch?: string;
  tech?: string;
  push?: string;
  test?: string;
  egress_proxy?: string;
  egress_via?: string;
}

function egressWarning(d: ReturnType<typeof egressDependents>): string {
  const envs = d.filter((x) => x.repo).map((x) => `${x.repo}/${x.env}`);
  const hosts = d.filter((x) => !x.repo).map((x) => x.host as string);
  const who = [envs.length && `${envs.length} ${envs.length === 1 ? 'environment' : 'environments'} (${envs.join(', ')})`, hosts.length && `${hosts.length} ${hosts.length === 1 ? 'machine' : 'machines'} (${hosts.join(', ')})`].filter(Boolean).join(' and ');
  // What really breaks depends on how each one uses the proxy: its egress_proxy says so,
  // and this text does not generalise.
  return `WARNING: ${who} ${d.length === 1 ? 'reaches' : 'reach'} the internet through a proxy of this repo. A release that breaks it cuts off whatever passes through it: for them it is production. What passes through the proxy, for each one, is in its egress_proxy field.`;
}

/** "Where can I test this repo before releasing it?": the answer, or why there is none. */
export function whereToTest(hint?: string): {
  name: string;
  status: Status;
  answer: string;
  targets: TestTarget[];
  missing: string[];
  /** Environments and machines that reach the internet through a proxy of this repo. */
  egress_dependents?: ReturnType<typeof egressDependents>;
} | undefined {
  const v = show(hint);
  if (!v) return undefined;
  const inventory = loadRegistry().hosts ?? {};
  const targets: TestTarget[] = (v.envs ?? []).map((raw) => resolveEnv(raw, inventory)).map((e) => ({
    env: e.name, target: e.target, access: e.access, arch: e.arch, tech: e.tech, push: e.push, test: e.test,
    egress_proxy: e.egress_proxy, egress_via: e.egress_via,
  }));
  const runnable = targets.filter((t) => isTestCommand(t.test));
  const commands = runnable
    .map((t) => `${t.env}: ${t.test}${t.access ? `  (access: ${t.access}` : ''}${t.target ? `${t.access ? ', ' : '  ('}${t.target}` : ''}${t.access || t.target ? ')' : ''}`)
    .join('\n');

  // Being left out of the automatic round does NOT mean that nobody knows where to test.
  //
  // Both branches used to return `targets: []` BEFORE looking at the environments, so a
  // fully documented repo got the same answer as one nobody knows anything about. The
  // scope decides which repos to ASK about unprompted, not whether to ANSWER a direct
  // question.
  // A DECOMMISSIONED repo is put to rest: it is not tested and not released, and the
  // answer stays short. Out of scope is different: it means "I do not propose it
  // unprompted", and if somebody wrote where it is tested, that answer exists and is
  // given.
  if (v.decommissioned) {
    return {
      name: v.name,
      status: 0,
      answer: `Repo decommissioned${v.decommissioned.note ? ` (${v.decommissioned.note})` : ''}: it must not be tested or released.`,
      targets: [],
      missing: [],
    };
  }
  if (v.scope?.in === false) {
    const outside = `Out of scope (${v.scope.reason ?? 'excluded'}): it is not among the repos whose release is proposed.`;
    return runnable.length
      ? { name: v.name, status: v.status, answer: `${outside}\nThe declared environments still say where it is tested:\n${commands}`, targets, missing: [] }
      : { name: v.name, status: 0, answer: outside, targets: [], missing: [] };
  }

  // The folder was not there at the last scan. It can be back since then.
  if (v.missing_since && !(v.path && existsSync(v.path))) {
    const gone = `The folder ${v.path ?? ''} no longer exists (missing since ${v.missing_since.slice(0, 10)}): there is nothing to test on this disk.`;
    return runnable.length
      ? { name: v.name, status: 0, answer: `${gone}\nThe answers given by hand still say where it was tested:\n${commands}`, targets, missing: [] }
      : { name: v.name, status: 0, answer: gone, targets: [], missing: [] };
  }

  const base = runnable.length
    ? commands
    : targets.length
      ? `Environments are declared (${targets.map((t) => t.env).join(', ')}) but none says how to test: ask the user and save with infra_answer.`
      : 'No environment declared for this repo: nobody knows where to test it before releasing. Ask the user and save with infra_answer.';
  const dependents = egressDependents(v.name);
  const other = remotesChanged(v);
  const answer = [base, other && `WARNING: ${other}`, dependents.length && egressWarning(dependents)].filter(Boolean).join('\n');
  return { name: v.name, status: v.status, answer, targets, missing: v.missing, ...(dependents.length ? { egress_dependents: dependents } : {}) };
}

export interface InterviewState {
  name: string;
  status: Status;
  pending: PendingQuestion[];
  answered: Record<string, unknown>;
  missing: string[];
  /**
   * Why there is nothing to ask, when `pending` is empty for a reason other than "done".
   * Without this field a SILENCED interview and a COMPLETE one look the same: both answer
   * `pending: []` and `missing: []`.
   */
  note?: string;
}

export function interview(hint?: string): InterviewState | undefined {
  const reg = loadRegistry();
  const name = resolveRepoName(reg, hint);
  // Without this check the interview of a mistyped name would look real, and lose every answer.
  if (!name || !repoExists(reg, name)) return undefined;
  const entry = ensureEntry(reg, name);
  if (entry.scope?.in === false) {
    return {
      name,
      status: 0,
      pending: [],
      answered: { out_of_scope: entry.scope },
      missing: [],
      note: `No questions because the repo is out of scope (${entry.scope.reason ?? 'excluded'}), not because the interview is finished. To bring it back in: 'git-infra scope --include ${name}'.`,
    };
  }
  if (entry.decommissioned) {
    return {
      name,
      status: 0,
      pending: [],
      answered: { decommissioned: entry.decommissioned },
      missing: [],
      note: 'No questions because the repo is decommissioned, not because the interview is finished.',
    };
  }
  const { suggestions, choices } = freshHints(entry);
  const answered: Record<string, unknown> = {};
  for (const q of allQuestions(entry)) if (isAnswered(entry, q.id)) answered[q.id] = deepGet(entry, q.id);
  return {
    name,
    status: computeStatus(entry, reg.hosts ?? {}),
    pending: pendingQuestions(entry, suggestions, choices),
    answered,
    missing: missingRequired(entry, reg.hosts ?? {}),
  };
}

function deepGet(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const p of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

export function freshHints(entry: RepoEntry): { suggestions: Record<string, string>; choices: Record<string, string[]> } {
  const inventory = Object.keys(loadRegistry().hosts ?? {});
  const fromInventory: Record<string, string[]> = inventory.length ? { 'envs.*.host': inventory } : {};
  if (!entry.path || !existsSync(entry.path)) return { suggestions: {}, choices: fromInventory };
  const d: Detection = detect(entry.path);
  return { suggestions: d.suggestions, choices: { ...d.choices, ...fromInventory } };
}

/** What `confirmed_at` certifies: the CI and the environments, without the annotations. */
function confirmableFacts(entry: RepoEntry): string {
  const envs = (entry.envs ?? []).map(({ egress_proxy: _p, egress_via: _v, ...e }) => e);
  // The Italian value rewritten as "none" is the same answer, not a new confirmation.
  const ci = isNoCi(entry.ci?.provider) ? { ...entry.ci, provider: NO_CI } : entry.ci ?? {};
  return JSON.stringify({ ci, envs });
}

/** Answers come from a model or from HTTP too: anything that is not text is refused, not stored. */
function checkInput(answers: unknown, skip: unknown): { answers: Record<string, string | string[]>; skip: string[] } {
  if (typeof answers !== 'object' || answers === null || Array.isArray(answers)) throw new InputError('the answers must be an object, as in {"notes": "text"}');
  const scalar = (v: unknown) => ['string', 'number', 'boolean'].includes(typeof v);
  const clean = Object.create(null) as Record<string, string | string[]>;
  for (const [id, v] of Object.entries(answers)) {
    if (Array.isArray(v) && v.every(scalar)) clean[id] = v.map(String);
    else if (scalar(v)) clean[id] = String(v);
    else throw new InputError(`${id}: the value must be a text or a list of texts`);
  }
  if (!Array.isArray(skip) || !skip.every((x) => typeof x === 'string')) throw new InputError('skip must be a list of question names, as in ["notes"]');
  return { answers: clean, skip };
}

/**
 * Record answers (and explicit skips), then recompute status. A field of an environment goes
 * by index: `asked` is the name the environment had when the question was asked, because
 * another process can have removed one since then, and the answer would land on the next.
 */
export function answer(hint: string | undefined, given: Record<string, string | string[]>, toSkip: string[] = [], asked?: string): RepoView | undefined {
  const { answers, skip } = checkInput(given, toSkip);
  return withRegistry((reg) => {
  const name = resolveRepoName(reg, hint);
  // Answering from a random directory must not invent a repo in the registry.
  if (!name || !repoExists(reg, name)) return undefined;
  const entry = ensureEntry(reg, name);
  if (asked !== undefined) {
    for (const id of [...Object.keys(answers), ...skip]) {
      const at = /^envs\.(\d+)\./.exec(id)?.[1];
      if (at !== undefined && entry.envs?.[Number(at)]?.name !== asked) throw new InputError(`the environments of ${name} changed while the question about "${asked}" was open: this answer was not saved`);
    }
  }
  const wasConfirmed = entry.status === 1;
  const before = confirmableFacts(entry);
  // Adding environments first: the new ones bring their own questions along.
  const addValue = answers[ADD_ENV];
  if (addValue !== undefined) {
    const names = (Array.isArray(addValue) ? addValue : String(addValue).split(',')).map((n) => n.trim()).filter(Boolean);
    entry.envs ??= [];
    for (const n of names) {
      if (entry.envs.some((e) => e.name.toLowerCase() === n.toLowerCase())) continue;
      // A new environment is asked about from the start, whatever was skipped at its index.
      const mine = `envs.${entry.envs.push({ name: n }) - 1}.`;
      entry.skipped = entry.skipped?.filter((id) => !id.startsWith(mine));
    }
    if (names.length) entry.skipped = (entry.skipped ?? []).filter((id) => id !== ADD_ENV);
  }
  const removeValue = answers[REMOVE_ENV];
  if (removeValue !== undefined && entry.envs) {
    const names = (Array.isArray(removeValue) ? removeValue : String(removeValue).split(',')).map((n) => n.trim().toLowerCase()).filter(Boolean);
    const kept = entry.envs.map((_, i) => i).filter((i) => !names.includes(entry.envs![i].name.toLowerCase()));
    entry.skipped = reindexSkipped(entry.skipped ?? [], kept);
    entry.envs = kept.map((i) => entry.envs![i]);
    if (entry.envs.length === 0) delete entry.envs;
  }
  // Any known field can be written, whether or not the interview would ask it now:
  // correcting an answer must not require first re-opening the question.
  const writable = new Set(writableQuestions(entry).map((q) => q.id));
  const incoming = Object.entries(answers).filter(([id]) => id !== ADD_ENV && id !== REMOVE_ENV);
  const unknown = incoming.filter(([id]) => !writable.has(id)).map(([id]) => id);
  unknown.push(...skip.filter((id) => !writable.has(id) && id !== ADD_ENV));
  if (unknown.length > 0) throw new InputError(explainUnknown(entry, unknown));
  for (const [id, value] of incoming) {
    setAnswer(entry, id, id === 'ci.provider' && typeof value === 'string' && isNoCi(value) ? NO_CI : value);
  }
  if (skip.length) {
    const set = new Set([...(entry.skipped ?? []), ...skip]);
    entry.skipped = [...set];
  }
  // Answering a question un-skips it.
  if (entry.skipped) entry.skipped = entry.skipped.filter((id) => !Object.hasOwn(answers, id));
  if (entry.skipped?.length === 0) delete entry.skipped;
  // Declaring "no CI" must not leave stale pipeline answers behind, but it must not
  // silently eat answers given in the very same call either.
  const dropped: string[] = [];
  const declaringNoCi = isNoCi(String(answers['ci.provider'] ?? ''));
  const alsoSetsCiFields = incoming.some(([id]) => id.startsWith('ci.') && id !== 'ci.provider');
  if (declaringNoCi && !alsoSetsCiFields && entry.ci) {
    for (const [k, v] of Object.entries(entry.ci)) if (k !== 'provider' && v) dropped.push(`ci.${k}`);
    entry.ci = { provider: NO_CI };
  }
  const status = computeStatus(entry, reg.hosts ?? {});
  // The date says when a human confirmed WHERE and HOW the repo is tested: an annotation
  // (proxy, notes, runbook) or an identical rewrite does not move it.
  if (status === 1 && (!wasConfirmed || confirmableFacts(entry) !== before || remotesChanged(entry))) confirm(entry);
  entry.status = status;
  const result = view(name, entry, reg.hosts ?? {});
  if (dropped.length) result.dropped = dropped;
  return result;
  });
}

/** An unknown field is usually a wrong environment index: say so, don't just refuse. */
function explainUnknown(entry: RepoEntry, ids: string[]): string {
  const parts: string[] = [];
  for (const id of ids) {
    const env = /^envs\.(\d+)\./.exec(id);
    if (env) {
      const have = (entry.envs ?? []).map((e, i) => `${i}=${e.name}`);
      parts.push(
        `${id}: environment ${env[1]} does not exist. ` +
        (have.length ? `Current environments: ${have.join(', ')}. ` : 'This repo has no environments. ') +
        `To create one use "${ADD_ENV}" with its name.`,
      );
    } else {
      parts.push(`${id}: no such field. Valid fields: ${QUESTIONS.map((q) => q.id).join(', ')}, envs.N.<field>.`);
    }
  }
  return parts.join(' | ');
}

/** Retire a repo: it stops being asked about and stops being a release target. */
export function decommission(hint: string | undefined, note?: string, undo = false): RepoView | undefined {
  return withRegistry((reg) => {
  const name = resolveRepoName(reg, hint);
  if (!name || !reg.repos[name]) return undefined;
  const entry = reg.repos[name];
  const archive = decommArchive(reg.root, name, Object.keys(reg.repos));
  if (undo) {
    delete entry.decommissioned;
    // The archive is still there: without this the next scan would retire the repo again.
    if (archive) entry.archive_ignored = archive;
  } else {
    delete entry.archive_ignored;
    entry.decommissioned = {
      at: new Date().toISOString(),
      note,
      archive,
    };
  }
  return view(name, entry, reg.hosts ?? {});
  });
}

/** Drop the human answers and go back to status 0, keeping scan evidence. */
export function clear(hint?: string): RepoView | undefined {
  return withRegistry((reg) => {
  const name = resolveRepoName(reg, hint);
  if (!name || !reg.repos[name]) return undefined;
  const entry = reg.repos[name];
  delete entry.ci;
  delete entry.envs;
  delete entry.runtime;
  delete entry.secrets;
  delete entry.runbook;
  delete entry.notes;
  delete entry.skipped;
  delete entry.confirmed_at;
  delete entry.confirmed_remotes;
  return view(name, entry, reg.hosts ?? {});
  });
}

/**
 * Assess the repos that live on GitHub under the given account: forks, archived, private,
 * dead remotes and repos owned by someone else fall out of scope and stop being
 * asked about.
 *
 * A round on GitHub has nothing to say about a repo that does not live on GitHub: such a
 * repo is **left alone**, and a judgement left by an earlier round is replaced, otherwise
 * the repo would stay silenced for good. An early version marked everything without a
 * github.com remote as out of scope, which forced the status to 0, emptied the answers of
 * `whereToTest` and `interview`, and hid the repo from the lists, even when it was fully
 * documented. A repo **without any remote** stays excluded, because for it "before
 * releasing" never happens.
 */
export function scopeToGithub(owner: string, repos?: GithubRepo[]): {
  in: number; out: number; unassessed: number; manual: number;
  /** Repos that would be in scope but have no copy on this disk. */
  not_cloned: string[];
  reasons: Record<string, number>;
} {
  const listed = repos ?? listGithubRepos(owner);
  const gh = new Map(listed.map((r) => [r.name.toLowerCase(), r]));
  return withRegistry((reg) => {
    const reasons: Record<string, number> = {};
    let inside = 0;
    let unassessed = 0;
    let manual = 0;
    for (const [name, entry] of Object.entries(reg.repos)) {
      // A human decision outranks a rule: the recompute does not touch it.
      if (entry.scope?.manual) {
        manual++;
        if (entry.scope.in) inside++;
        continue;
      }
      const hosts = (entry.remotes ?? []).filter((r) => r.host).map((r) => r);
      const ghRemote = hosts.find((r) => r.host === 'github.com');
      const ghOwner = ghRemote?.project?.split('/')[0];
      const base = (ghRemote?.project?.split('/')[1] ?? name.split('/').pop() ?? name).replace(/\.git$/, '');
      const meta = gh.get(base.toLowerCase());

      if (!ghRemote && hosts.length) {
        // It lives on another forge: this round cannot judge it, so it does not. But it
        // writes that down, instead of deleting the field and losing the difference
        // between "looked at, cannot be judged" and "never looked at".
        const others = [...new Set(hosts.map((h) => h.host))].join(', ');
        entry.scope = {
          in: true,
          verified: false,
          reason: `lives on ${others}: a round on github cannot judge it`,
          checked_at: new Date().toISOString(),
        };
        unassessed++;
        continue;
      }

      if (ghRemote && !ghRemote.project?.includes('/')) {
        entry.scope = { in: true, verified: false, reason: `the remote ${ghRemote.url} does not name an owner and a repo: it cannot be judged`, checked_at: new Date().toISOString() };
        unassessed++;
        continue;
      }

      let reason: string | undefined;
      if (!ghRemote) reason = 'no git remote';
      else if (ghOwner && ghOwner.toLowerCase() !== owner.toLowerCase()) reason = `not yours (owner ${ghOwner})`;
      else if (!meta) reason = 'dead remote: the repo does not exist on github';
      else if (meta.isFork) reason = 'fork';
      else if (meta.isArchived) reason = 'archived on github';
      else if (meta.isPrivate) reason = 'private on github';

      entry.scope = { in: !reason, verified: true, reason, checked_at: new Date().toISOString() };
      if (reason) reasons[reason.replace(/\(.*\)/, '').trim()] = (reasons[reason.replace(/\(.*\)/, '').trim()] ?? 0) + 1;
      else inside++;
    }
    const cloned = new Set<string>();
    for (const entry of Object.values(reg.repos)) {
      for (const r of entry.remotes ?? []) {
        const repo = r.host === 'github.com' ? r.project?.split('/')[1] : undefined;
        if (repo) cloned.add(repo.toLowerCase());
      }
    }
    const not_cloned = listed
      .filter((r) => !r.isFork && !r.isArchived && !r.isPrivate && !cloned.has(r.name.toLowerCase()))
      .map((r) => r.name)
      .sort();
    return { in: inside, out: Object.keys(reg.repos).length - inside - unassessed, unassessed, manual, not_cloned, reasons };
  });
}

/**
 * Brings a repo back into scope by deleting the judgement that kept it out. Without it, a
 * repo excluded by mistake could only come back by editing the registry by hand.
 *
 * Removes the judgment so the repo stops being silenced *now*. Deliberately not sticky:
 * the repo may still be a fork, and the next round is entitled to say so again. For a
 * decision that must survive, use `pinScope`.
 */
export function includeInScope(hint?: string): { name: string; previous: Scope | undefined } | undefined {
  return withRegistry((reg) => {
    const name = resolveRepoName(reg, hint);
    if (!name || !reg.repos[name]) return undefined;
    const entry = reg.repos[name];
    const previous = entry.scope;
    delete entry.scope;
    return { name, previous };
  });
}

export function excludeFromScope(hint: string | undefined, reason: string): { name: string; previous: Scope | undefined } | undefined {
  // A hand-made exclusion has to stick: the rule said "in", so a non-sticky one would
  // evaporate at the very next round and mean nothing.
  return pinScope(hint, false, reason);
}

/**
 * A pinned decision is marked `manual` and survives every recompute, with the reason the
 * human gave. This is what `includeInScope` deliberately is not.
 */
export function pinScope(hint: string | undefined, inside: boolean, reason: string): { name: string; previous: Scope | undefined } | undefined {
  return withRegistry((reg) => {
    const name = resolveRepoName(reg, hint);
    if (!name || !reg.repos[name]) return undefined;
    const entry = reg.repos[name];
    const previous = entry.scope;
    entry.scope = { in: inside, verified: true, manual: true, reason, checked_at: new Date().toISOString() };
    return { name, previous };
  });
}

/** Neither judged by a rule nor by a human: visible, but counted apart. */
export function isUnverified(entry: RepoEntry): boolean {
  return !entry.scope || entry.scope.verified !== true;
}

/** Wipe the human answers, keeping the facts (scan evidence, remotes, scope). */
export function reset(hint?: string): number {
  return withRegistry((reg) => {
    const names = hint !== undefined ? [resolveRepoName(reg, hint)].filter((n): n is string => Boolean(n) && Boolean(reg.repos[n as string])) : Object.keys(reg.repos);
    for (const name of names) {
      const entry = reg.repos[name];
      delete entry.ci;
      delete entry.envs;
      delete entry.runtime;
      delete entry.secrets;
      delete entry.runbook;
      delete entry.notes;
      delete entry.skipped;
      delete entry.confirmed_at;
      delete entry.confirmed_remotes;
    }
    return names.length;
  });
}

/**
 * Removes an entry for good. Refuses while the folder is still on disk (the next scan
 * would bring it straight back) and refuses to throw away human answers unless told to:
 * the answers are the only part nobody can rebuild.
 */
export function forget(hint: string | undefined, alsoAnswers = false): { name: string; refused?: string } | undefined {
  return withRegistry((reg) => {
    const name = resolveRepoName(reg, hint);
    if (!name || !reg.repos[name]) return undefined;
    const entry = reg.repos[name];
    if (entry.path && existsSync(entry.path)) {
      return { name, refused: `the folder ${entry.path} still exists: the next scan would bring the entry back. To leave the repo out of the round use "scope --exclude".` };
    }
    const answers = [entry.ci, entry.envs, entry.secrets, entry.runbook, entry.notes].some(Boolean);
    if (answers && !alsoAnswers) {
      return { name, refused: 'the entry contains answers given by hand, which no scan can rebuild. Repeat with --with-answers if you want to discard them.' };
    }
    delete reg.repos[name];
    return { name };
  });
}

/**
 * Entries sharing a git remote: one of them is a copy of the other. Deliberately only
 * reported, never judged: guessing which is the original would hide a real repo, and a
 * wrong "it's a copy" is exactly the silent failure this registry exists to avoid.
 */
export function duplicates(): Array<{ remote: string; entries: Array<{ name: string; gone: boolean; decided: boolean; status: Status; answered: boolean }> }> {
  const reg = loadRegistry();
  const groups = new Map<string, string[]>();
  for (const [name, entry] of Object.entries(reg.repos)) {
    for (const r of entry.remotes ?? []) {
      if (!r.host || !r.project) continue;
      const key = `${r.host}/${r.project}`;
      const list = groups.get(key) ?? [];
      if (!list.includes(name)) list.push(name);
      groups.set(key, list);
    }
  }
  return [...groups.entries()]
    .filter(([, names]) => names.length > 1)
    .map(([remote, names]) => ({
      remote,
      entries: names.sort().map((n) => ({
        name: n,
        gone: Boolean(reg.repos[n].missing_since),
        // Already settled by a human: not counted any more among those to decide.
        decided: Boolean(reg.repos[n].scope?.manual || reg.repos[n].decommissioned),
        status: reg.repos[n].status,
        answered: [reg.repos[n].ci, reg.repos[n].envs, reg.repos[n].notes].some(Boolean),
      })),
    }))
    .sort((a, b) => a.remote.localeCompare(b.remote));
}

// ---------------------------------------------------------------------------
// Host inventory
// ---------------------------------------------------------------------------

/** A host plus the references to it, direct or named in the free text. */
export interface HostView extends Host {
  name: string;
  /** Environments that name it in the `host` field: real references. */
  usedBy: Array<{ repo: string; env: string }>;
  /** Environments that mention it only in the free text: candidates for a link. */
  mentionedBy: Array<{ repo: string; env: string }>;
}

function envText(env: EnvEntry): string {
  return [env.target, env.access, env.tech, env.push, env.test].filter(Boolean).join(' ');
}

function names(name: string, host: Host): string[] {
  return [name, ...(host.aliases ?? []), host.address].filter((x): x is string => Boolean(x));
}

export function hosts(): HostView[] {
  const reg = loadRegistry();
  const out: HostView[] = [];
  for (const [name, host] of Object.entries(reg.hosts ?? {})) {
    const usedBy: HostView['usedBy'] = [];
    const mentionedBy: HostView['mentionedBy'] = [];
    const needles = names(name, host).map((x) => x.toLowerCase());
    for (const [repo, entry] of Object.entries(reg.repos)) {
      for (const env of entry.envs ?? []) {
        if (env.host === name) usedBy.push({ repo, env: env.name });
        else if (!env.host && needles.some((n) => envText(env).toLowerCase().includes(n))) mentionedBy.push({ repo, env: env.name });
      }
    }
    out.push({ name, ...host, usedBy, mentionedBy });
  }
  return out.sort((a, b) => b.usedBy.length + b.mentionedBy.length - (a.usedBy.length + a.mentionedBy.length) || a.name.localeCompare(b.name));
}

/**
 * Links to the host every environment that names it in the text and has no host yet. It
 * only adds: descriptions written by hand are not touched, and the host fills in only the
 * fields left empty.
 */
export function linkHost(name: string): {
  name: string;
  linked: Array<{ repo: string; env: string }>;
  ambiguous: Array<{ repo: string; env: string; hosts: string[] }>;
  refused?: string;
} {
  const inventory = hosts();
  const h = inventory.find((x) => x.name === name);
  if (!h) return { name, linked: [], ambiguous: [], refused: 'machine not in the inventory' };

  // Which machines of the inventory each environment names: if there is more than one,
  // linking would mean guessing, and the choice belongs to a human.
  const mentions = new Map<string, string[]>();
  for (const host of inventory) {
    for (const m of host.mentionedBy) {
      const key = `${m.repo}\u0000${m.env}`;
      mentions.set(key, [...(mentions.get(key) ?? []), host.name]);
    }
  }

  const linked: Array<{ repo: string; env: string }> = [];
  const ambiguous: Array<{ repo: string; env: string; hosts: string[] }> = [];
  for (const m of h.mentionedBy) {
    const named = mentions.get(`${m.repo}\u0000${m.env}`) ?? [name];
    if (named.length > 1) ambiguous.push({ ...m, hosts: named });
    else linked.push(m);
  }
  // Only what was really written is reported: saying "linked" for a write that was
  // skipped is the kind of false statement this registry exists to avoid.
  const written = withRegistry((reg) => {
    const done: Array<{ repo: string; env: string }> = [];
    for (const { repo, env } of linked) {
      const e = (reg.repos[repo]?.envs ?? []).find((x) => x.name === env);
      if (e && !e.host) { e.host = name; done.push({ repo, env }); }
    }
    return done;
  });
  return { name, linked: written, ambiguous };
}

export function setHost(name: string, fields: Partial<Host>): HostView | undefined {
  withRegistry((reg) => {
    reg.hosts ??= {};
    const host = reg.hosts[name] ?? {};
    // Not passed = not touched; passed empty = deleted.
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      if (v === '') delete (host as Record<string, unknown>)[k];
      else (host as Record<string, unknown>)[k] = v;
    }
    reg.hosts[name] = host;
  });
  return hosts().find((h) => h.name === name);
}

export function removeHost(name: string): { name: string; refused?: string } {
  const used = hosts().find((h) => h.name === name)?.usedBy ?? [];
  if (used.length) {
    return { name, refused: `used by ${used.length} ${used.length === 1 ? 'environment' : 'environments'} (${used.slice(0, 3).map((u) => `${u.repo}/${u.env}`).join(', ')}): unlink ${used.length === 1 ? 'it' : 'them'} first.` };
  }
  withRegistry((reg) => { if (reg.hosts) delete reg.hosts[name]; });
  return { name };
}

/**
 * Candidate hosts taken from the text humans have already written in the entries. It
 * proposes and touches nothing: the descriptions stay where they are, and linking an
 * environment to a host is a decision to confirm.
 */
export function discoverHosts(): Array<{ candidate: string; kind: string; where: Array<{ repo: string; env: string }>; known?: string }> {
  const reg = loadRegistry();
  // Common names for a numbered machine, plus the naming scheme already in use in the
  // inventory: with "box7" declared, "box8" in a description is a machine too.
  const prefixes = new Set(['pve', 'node', 'host', 'server', 'srv', 'mini']);
  for (const name of Object.keys(reg.hosts ?? {})) {
    const numbered = /^([a-z][a-z-]{2,})\d+$/i.exec(name);
    if (numbered) prefixes.add(numbered[1].toLowerCase());
  }
  const patterns: Array<[string, RegExp]> = [
    // At least one digit is needed: "node" alone is a word, not a machine.
    ['node/host', new RegExp(`\\b(?:${[...prefixes].join('|')})\\d+\\b`, 'gi')],
    ['address', /\b(?:\d{1,3}\.){3}(?!0\b)\d{1,3}\b/g],
    ['container', /\b(?:lxc|ct|vm)\s*#?(\d{3,4})\b/gi],
  ];
  const found = new Map<string, { kind: string; where: Array<{ repo: string; env: string }> }>();
  for (const [repo, entry] of Object.entries(reg.repos)) {
    for (const env of entry.envs ?? []) {
      const text = envText(env);
      for (const [kind, re] of patterns) {
        for (const m of text.matchAll(re)) {
          const key = m[0].toLowerCase().replace(/\s+/g, ' ');
          const slot = found.get(key) ?? { kind, where: [] };
          if (!slot.where.some((w) => w.repo === repo && w.env === env.name)) slot.where.push({ repo, env: env.name });
          found.set(key, slot);
        }
      }
    }
  }
  const inventory = Object.entries(reg.hosts ?? {});
  return [...found.entries()]
    .map(([candidate, v]) => {
      const known = inventory.find(([n, h]) => names(n, h).some((x) => x.toLowerCase() === candidate))?.[0];
      return { candidate, kind: v.kind, where: v.where, known };
    })
    .sort((a, b) => b.where.length - a.where.length || a.candidate.localeCompare(b.candidate));
}

/** The environment as it must be read: the host fields only fill the gaps, never the reverse. */
export function resolveEnv(env: EnvEntry, inventory: Record<string, Host> = loadRegistry().hosts ?? {}): EnvEntry & { from_host?: string[] } {
  const host = env.host ? inventory[env.host] : undefined;
  if (!host) return env;
  const merged: EnvEntry & { from_host?: string[] } = { ...env };
  const from: string[] = [];
  for (const k of ['access', 'arch', 'tech', 'egress_proxy', 'egress_via'] as const) {
    if (!merged[k] && host[k]) { merged[k] = host[k]; from.push(k); }
  }
  if (!merged.target && (host.kind || host.address)) {
    merged.target = [host.kind, host.address].filter(Boolean).join(' ');
    from.push('target');
  }
  if (from.length) merged.from_host = from;
  return merged;
}

/**
 * Who reaches the internet through a proxy run by this repo. The entry of the provider
 * does not show this dependency: one of its "test" environments can be production for
 * somebody else, and a release there can cut all of these off.
 */
export function egressDependents(repo: string): Array<{ repo?: string; env?: string; host?: string; via: string; proxy?: string }> {
  const reg = loadRegistry();
  const inventory = reg.hosts ?? {};
  const serves = (via: string | undefined) => !!via && via.split('/')[0].trim() === repo;
  const out: Array<{ repo?: string; env?: string; host?: string; via: string; proxy?: string }> = [];
  const viaEnv = new Set<string>();
  for (const [name, entry] of Object.entries(reg.repos)) {
    if (entry.decommissioned) continue;
    for (const raw of entry.envs ?? []) {
      const e = resolveEnv(raw, inventory);
      if (!hasProxy(e.egress_proxy) || !serves(e.egress_via)) continue;
      out.push({ repo: name, env: e.name, via: e.egress_via as string, proxy: e.egress_proxy });
      if (raw.host) viaEnv.add(raw.host);
    }
  }
  // A machine declared with the proxy but without environments on it still depends on it.
  for (const [name, h] of Object.entries(inventory)) {
    if (!viaEnv.has(name) && hasProxy(h.egress_proxy) && serves(h.egress_via)) out.push({ host: name, via: h.egress_via as string, proxy: h.egress_proxy });
  }
  return out;
}

/** Rough semver comparison: enough for "the writer is newer than the reader". */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

/** How old the most recent scope check is: repos change state. */
function scopeAge(views: RepoView[]): { scope_checked_at?: string; scope_age_days?: number } {
  const dates = views.map((v) => v.scope?.checked_at).filter((x): x is string => Boolean(x)).sort();
  const latest = dates[dates.length - 1];
  if (!latest) return {};
  return { scope_checked_at: latest, scope_age_days: Math.floor((Date.now() - Date.parse(latest)) / 86_400_000) };
}

export function summary(): { total: number; inScope: number; defined: number; candidates: number; judgedNoEnv: number; empty: number; decommissioned: number; outOfScope: number; gone: number; unverified: number; registry: string; root: string;
  version: string; written_by?: string; reader_is_older?: boolean; scope_checked_at?: string; scope_age_days?: number } {
  const reg: Registry = loadRegistry();
  const views = Object.entries(reg.repos).map(([n, e]) => view(n, e, reg.hosts ?? {}));
  return {
    total: views.length,
    defined: views.filter((v) => v.status === 1 && v.scope?.in !== false).length,
    candidates: views.filter((v) => v.candidate).length,
    // Kept out of `empty`: "judged, cannot be tested anywhere" is an answer, while "empty"
    // means that there is not even a piece of evidence on the disk.
    judgedNoEnv: views.filter((v) => v.judged_no_env && !v.decommissioned).length,
    empty: views.filter((v) => v.status === 0 && !v.candidate && !v.judged_no_env && !v.decommissioned && !v.missing_since && v.scope?.in !== false).length,
    decommissioned: views.filter((v) => v.decommissioned && v.scope?.in !== false).length,
    inScope: views.filter((v) => v.scope?.in !== false).length,
    outOfScope: views.filter((v) => v.scope?.in === false).length,
    gone: views.filter((v) => v.missing_since).length,
    // `!v.decommissioned`: a decommissioned repo is not judged any more. "list" leaves them
    // out by default, so without this the count here would not match the list that summary
    // itself suggests.
    unverified: views.filter((v) => isUnverified(v) && v.scope?.in !== false && !v.missing_since && !v.decommissioned).length,
    version: VERSION,
    written_by: reg.written_by,
    // Older than the writer: a copy that lags behind must not write unnoticed.
    reader_is_older: reg.written_by ? compareVersions(reg.written_by, VERSION) > 0 : false,
    ...scopeAge(views),
    registry: registryPath(),
    root: reg.root,
  };
}
