import { isNoCi, NO_CI, NO_PROXY, NOT_AN_ANSWER } from './legacy.js';
import type { EnvEntry, Host, RepoEntry, Status } from './types.js';

export interface Question {
  id: string;
  /** What a human reads in the terminal and in the panel. */
  label: string;
  hint?: string;
  kind: 'text' | 'enum' | 'list';
  choices?: string[];
  /** Asked only when this returns true. */
  when?: (e: RepoEntry) => boolean;
  /** The environment it is about, when it is about one. */
  env?: string;
  /** Must be answered (or skipped) before status can go to 1. */
  required?: boolean;
  /**
   * Where an agent should look to draft a proposal before asking. The answer is still the
   * human's: this only says what to read so the question arrives with a concrete guess attached.
   */
  research?: string;
}

const hasCi = (e: RepoEntry) => {
  const p = (e.ci?.provider ?? '').toLowerCase();
  return p !== '' && p !== 'no' && !isNoCi(p);
};

/** Repo-level questions. Everything about *where it runs* lives in ENV_QUESTIONS. */
export const QUESTIONS: Question[] = [
  {
    id: 'ci.provider',
    label: 'On which instance does the CI of this repo run?',
    hint: `exact host of the forge (e.g. gitlab.example.com, gitlab.com, github.com) or '${NO_CI}'. The choices come from the git remotes of this repo.`,
    kind: 'enum',
    choices: [NO_CI],
    required: true,
    research: 'Look at the git remotes (already listed in remotes) and check whether the repo has a pipeline file. If the repo has remotes on several forges, or only on an archived one, do not propose: ask.',
  },
  { id: 'ci.file', label: 'Which file defines the pipeline?', hint: 'path relative to the repo', kind: 'text', when: hasCi, required: true, research: 'Look for .gitlab-ci.yml or .github/workflows/*.yml in the repo. If there is more than one, ask which one counts.' },
  { id: 'ci.runner', label: 'Where do the CI jobs run?', hint: 'shared runner / self-hosted runner (which machine) / github-hosted', kind: 'text', when: hasCi, research: 'Read the tags:/runs-on: keys in the pipeline file: they say which runner is chosen.' },
  { id: 'ci.pipeline_url', label: 'URL of the pipelines?', hint: 'the page you open when something breaks', kind: 'text', when: hasCi },
  { id: 'ci.deploy_stage', label: 'Does the CI deploy? If so, where and how?', hint: 'e.g. "deploy stage to prod" or "no, only build and test"', kind: 'text', when: hasCi, required: true, research: 'Read the stages/jobs of the pipeline file and summarise what the last one really does: where it publishes, to which environment, with which command.' },
  { id: 'ci.variables_where', label: 'Where are the CI variables/secrets kept?', hint: 'CI/CD variables of the project, GitHub secrets, vault...', kind: 'text', when: hasCi, research: 'List the variables $VAR / ${{ secrets.X }} used in the pipeline and ask for confirmation of where they are defined. Never read or report the values of secrets.' },
  { id: 'ci.registry', label: 'Which registry does it publish images/artifacts to?', hint: 'empty if it publishes nothing', kind: 'text', when: hasCi, research: 'Look for docker push / registry.* / ghcr.io in the pipeline file.' },
  { id: 'secrets', label: 'Where are the real secrets kept?', hint: '.env on the host, 1Password, vault...', kind: 'text', research: 'Read the .env.example files and the READMEs to learn which variables are needed, and ask where the real ones are kept. Do not open the real .env files and do not report their content.' },
  { id: 'runbook', label: 'Is there a runbook/doc to read before touching anything?', kind: 'text', research: 'Look for docs/OPS*, RUNBOOK*, DEPLOY*, TROUBLESHOOTING* and propose the most relevant one.' },
  { id: 'notes', label: 'Any trap worth remembering?', kind: 'text' },
];

/** Asked once per declared environment. `{env}` is replaced with its name. */
export const ENV_QUESTIONS: Array<Omit<Question, 'id'> & { field: keyof EnvFields; whenEnv?: (e: EnvEntry) => boolean }> = [
  { field: 'host', label: 'Which machine of the inventory is "{env}" on?', hint: 'empty if it is not a declared machine. Linking it saves you from writing its address and access again.', kind: 'enum', choices: [], research: 'Look at "git-infra hosts": if the machine is already there, linking it is better than describing it again.' },
  { field: 'target', label: 'What is the environment "{env}" and where is it?', hint: 'e.g. "lxc app-int on node1", "vm node2", "local mac", "local docker", "k8s namespace prod"', kind: 'text', required: true, research: 'Look at the compose files/manifests of the repo and at the other repos already at status 1 that use the same host: propose the most likely target and have it confirmed.' },
  { field: 'access', label: 'How do you reach "{env}"?', hint: 'ssh alias, tailscale name, "local"', kind: 'text', required: true, research: 'Look for a matching Host in ~/.ssh/config and, if available, in "tailscale status". Propose the exact name you found and say where it comes from.' },
  { field: 'arch', label: 'Which architecture does "{env}" have?', hint: 'it tells whether an artifact built here runs there', kind: 'enum', choices: ['arm64', 'amd64', 'both'], research: 'An Apple Silicon Mac is arm64. Otherwise propose from what you know about the machine and ask for confirmation: a wrong value breaks multi-arch builds.' },
  { field: 'tech', label: 'Which stack does "{env}" run on?', hint: 'docker compose, podman, systemd, python venv, k8s...', kind: 'text', research: 'Work it out from the files of the repo (compose, systemd units, Chart.yaml, pyproject) and ask for confirmation that it also holds for THIS environment: dev and prod often differ.' },
  { field: 'push', label: 'How do you get the code to "{env}"?', hint: 'git push + CI, rsync, docker build && push, scp, make deploy...', kind: 'text', research: 'Look at the deploy targets in the Makefile, deploy.sh scripts, and the deploy stage of the pipeline.' },
  { field: 'test', label: 'Which command do you run on "{env}" to prove that it works?', hint: 'the exact command: it is the answer to "where do I test before releasing"', kind: 'text', required: true, research: 'Look at the test/e2e/integration targets of the Makefile, the scripts in package.json, the presence of pytest/vitest, and the test commands inside the pipeline. Propose the exact command and ask for confirmation that it is the right one for THIS environment.' },
  { field: 'egress_proxy', label: 'Does "{env}" go through a proxy to reach the internet?', hint: '"no" if it goes out directly; otherwise the address and what passes through it, e.g. "http://192.0.2.10:3128 for apt, docker pull and pip"', kind: 'text', research: 'On the machine, look at /etc/environment, /etc/apt/apt.conf.d/*proxy*, the systemd drop-ins of docker (/etc/systemd/system/docker.service.d/) and the HTTP(S)_PROXY variables of the CI jobs. Report the address that is written there, not the one you expect.' },
  { field: 'egress_via', label: 'Which repo runs the proxy of "{env}"?', hint: 'name of the repo, or repo/environment: e.g. proxy/ci. It tells who is cut off when that proxy breaks.', kind: 'text', whenEnv: (e) => hasProxy(e.egress_proxy), research: 'Look for the address of the proxy in the environments of the other registered repos: "git-infra list --json" and infra_list print them in full.' },
];

interface EnvFields { host: string; target: string; access: string; arch: string; tech: string; push: string; test: string; egress_proxy: string; egress_via: string }

/** "no", "direct" or empty: the environment goes out directly. */
export function hasProxy(v: string | undefined): boolean {
  return !NO_PROXY.has((v ?? '').trim().toLowerCase());
}

/** Pseudo-question that appends a new environment. Never stored as a field. */
export const ADD_ENV = 'envs.add';
/** Pseudo-field that deletes environments by name. Never stored. */
export const REMOVE_ENV = 'envs.remove';

/** `all` = every storable field, also those this env would not be asked right now. */
export function envQuestions(entry: RepoEntry, all = false): Question[] {
  return (entry.envs ?? []).flatMap((env, i) =>
    ENV_QUESTIONS.filter((q) => all || !q.whenEnv || q.whenEnv(env)).map(({ whenEnv: _w, ...q }) => ({
      ...q,
      id: `envs.${i}.${q.field}`,
      env: env.name,
      label: q.label.replace('{env}', env.name),
    })),
  );
}

/**
 * Every field that can be *stored* on this entry, independently of what the interview
 * would ask right now. Writing is not asking: correcting `ci.file` on a repo whose
 * provider says "none" means the provider is what's wrong, not the write.
 */
export function writableQuestions(entry: RepoEntry): Question[] {
  return [...QUESTIONS, ...envQuestions(entry, true)];
}

/** Every question that applies to this entry right now, repo-level plus per-environment. */
export function allQuestions(entry: RepoEntry): Question[] {
  return [
    ...QUESTIONS.filter((q) => !q.when || q.when(entry)),
    ...envQuestions(entry),
    {
      id: ADD_ENV,
      label: (entry.envs?.length ?? 0) === 0
        ? 'In which environment can this repo be run and tested? (give it a name)'
        : 'Another environment? (name, or skip if there are no more)',
      hint: 'dev, stage, prod, integration, lab, local-mac... one at a time',
      kind: 'text',
      research: 'Look at the compose files (dev vs prod), the .env.* files, the environments named in the pipeline and in the other registered repos: propose the names that seem to exist for real and have them confirmed. Do not invent environments you have no reason to believe in.',
      required: (entry.envs?.length ?? 0) === 0,
    },
  ];
}

export function getAnswer(entry: RepoEntry, id: string): unknown {
  let cur: unknown = entry;
  for (const p of id.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

export function setAnswer(entry: RepoEntry, id: string, value: string | string[] | undefined): void {
  const parts = id.split('.');
  // The writable set, not the askable one: a gated field still has its own kind.
  const q = writableQuestions(entry).find((x) => x.id === id);
  let cur = entry as unknown as Record<string, unknown>;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const nextIsIndex = /^\d+$/.test(parts[i + 1]);
    if (cur[key] === undefined || cur[key] === null || typeof cur[key] !== 'object') {
      cur[key] = nextIsIndex ? [] : {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];
  if (value === undefined || (typeof value === 'string' && value.trim() === '')) {
    delete cur[leaf];
    return;
  }
  if (q?.kind === 'list') {
    const arr = Array.isArray(value) ? value : String(value).split(',').map((s) => s.trim()).filter(Boolean);
    if (arr.length === 0) delete cur[leaf];
    else cur[leaf] = arr;
    return;
  }
  cur[leaf] = Array.isArray(value) ? value.join(', ') : value;
}

/**
 * Text that stands for an answer nobody has given yet, with or without a comment after it:
 * "TODO: ask", "tbd, see wiki", "<command>". Not "todo-app --self-test", which is a command.
 */
const PLACEHOLDER = /^(?:[\s?.\-_\u2013\u2014\u2026]*|(?:to ?do|tbd|tbc|fixme|xxx|unknown)(?:[:,;.!?(\u2026](?:\s.*|[^\w/]*))?|to be (?:added|agreed|confirmed|decided|defined|determined|done|written)\b.*|<[^<>|&;]*>)$/is;
/** In capitals the word alone is enough: "TODO write it". */
const PLACEHOLDER_CAPS = /^(?:TODO|TBD|TBC|FIXME|XXX)\b(?![\w/-])/;
/** A test command is run as it is, so these words are not one, while elsewhere "no" is an answer. */
const NO_COMMAND = /^(?:no|none|null|n[./]?a\.?|nothing|manual(?:ly)?|(?:no|not any|none|not)\s+(?:yet|tests?|commands?|available|applicable|defined|implemented|tested|testable)(?: yet)?)\.?$/i;

const isPlaceholder = (s: string): boolean => PLACEHOLDER.test(s) || PLACEHOLDER_CAPS.test(s);

/** "TODO" as the way to test would make a repo testable that nobody can test. */
export function isTestCommand(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  return !isPlaceholder(s) && !NO_COMMAND.test(s) && !NOT_AN_ANSWER.test(s);
}

export function isAnswered(entry: RepoEntry, id: string): boolean {
  const v = getAnswer(entry, id);
  if (v === undefined || v === null) return false;
  if (/^envs\.\d+\.test$/.test(id)) return isTestCommand(v);
  if (typeof v === 'string' && isPlaceholder(v.trim())) return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

export interface PendingQuestion extends Question {
  suggestion?: string;
}

/** Choices discovered per repo (forge hosts) win over the static ones. */
function withChoices(q: Question, choices: Record<string, string[]>): Question {
  const dynamic = choices[q.id] ?? choices[q.id.replace(/^envs\.\d+\./, 'envs.*.')];
  return dynamic && dynamic.length ? { ...q, choices: dynamic } : q;
}

export function pendingQuestions(
  entry: RepoEntry,
  suggestions: Record<string, string> = {},
  choices: Record<string, string[]> = {},
): PendingQuestion[] {
  const skipped = new Set(entry.skipped ?? []);
  return allQuestions(entry)
    .filter((q) => q.id !== ADD_ENV || !skipped.has(ADD_ENV))
    // An enum without choices is not worth asking: this is envs.N.host while the
    // inventory is still empty.
    .filter((q) => !(q.kind === 'enum' && (withChoices(q, choices).choices ?? []).length === 0))
    .filter((q) => (q.id === ADD_ENV ? true : !skipped.has(q.id) && !isAnswered(entry, q.id)))
    .map((q) => ({ ...withChoices(q, choices), suggestion: suggestions[q.id] ?? suggestions[genericId(q.id)] }));
}

/** envs.2.test -> envs.*.test, so one suggestion serves every environment. */
function genericId(id: string): string {
  return id.replace(/^envs\.\d+\./, 'envs.*.');
}

/**
 * An environment field that the linked machine already provides is an answer: the host
 * question promises it ("linking it saves you from writing its address and access
 * again"). Same rule as resolveEnv.
 */
function fromHost(entry: RepoEntry, id: string, inventory: Record<string, Host>): boolean {
  const m = /^envs\.(\d+)\.(\w+)$/.exec(id);
  if (!m) return false;
  const env = entry.envs?.[Number(m[1])];
  const host = env?.host ? inventory[env.host] : undefined;
  if (!host) return false;
  const field = m[2];
  if (field === 'target') return Boolean(host.kind || host.address);
  return ['access', 'arch', 'tech', 'egress_proxy', 'egress_via'].includes(field) && Boolean((host as Record<string, unknown>)[field]);
}

/** Required questions that are neither answered nor explicitly skipped. */
export function missingRequired(entry: RepoEntry, inventory: Record<string, Host> = {}): string[] {
  const skipped = new Set(entry.skipped ?? []);
  return allQuestions(entry)
    .filter((q) => q.required && !skipped.has(q.id) && !isAnswered(entry, q.id) && !fromHost(entry, q.id, inventory))
    .filter((q) => q.id !== ADD_ENV || (entry.envs?.length ?? 0) === 0)
    .map((q) => q.id);
}

/** 1 when nothing required is open and at least one environment says how to test there. */
export function computeStatus(entry: RepoEntry, inventory: Record<string, Host>): Status {
  if (entry.decommissioned || entry.scope?.in === false) return 0;
  if (missingRequired(entry, inventory).length > 0) return 0;
  return (entry.envs ?? []).some((e) => isTestCommand(e.test)) ? 1 : 0;
}

/**
 * Looked at by somebody, and it has no place to be tested: the 0 is an answer. This needs the
 * CI question closed, or "no environment" said in so many words. A note or a runbook alone
 * says nothing about where the repo is tested, and an environment says the opposite.
 */
export function judgedNoEnv(entry: RepoEntry): boolean {
  if ((entry.envs?.length ?? 0) > 0) return false;
  const closed = (id: string) => isAnswered(entry, id) || (entry.skipped ?? []).includes(id);
  return closed('ci.provider') || closed(ADD_ENV);
}

/**
 * Skipped questions point to an environment by its index, so they must follow it when another
 * one is removed. `kept` holds the old indexes in their new order.
 */
export function reindexSkipped(skipped: string[], kept: number[]): string[] {
  return skipped.flatMap((id) => {
    const m = /^envs\.(\d+)\.(.+)$/.exec(id);
    if (!m) return [id];
    const now = kept.indexOf(Number(m[1]));
    return now === -1 ? [] : [`envs.${now}.${m[2]}`];
  });
}
