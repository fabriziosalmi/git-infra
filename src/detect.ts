import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { NO_CI } from './legacy.js';
import type { Evidence } from './types.js';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'out',
  '.next', '.nuxt', 'target', 'vendor', '.cache', '.pytest_cache', '.ruff_cache',
  '.mypy_cache', 'coverage', '.terraform', '.idea', '.gradle', 'Pods', '.tox',
  // Agent scratch space and detached worktrees: full duplicate checkouts whose files
  // would be counted as evidence of the parent repo's infrastructure.
  '.claude', '.worktrees', '.jj',
]);

const MAX_DEPTH = 3;
// The limit is only there to survive a pathological tree. With a low one, real repos hit
// it, and a missing piece of evidence became ambiguous between "it is not there" and "I
// did not look". Walking is cheap, so the limit is high, and reaching it is declared.
// Read on every call, not when the module loads: the import cache would freeze the first
// value seen.
const maxEntries = (): number => Number(process.env.GIT_INFRA_MAX_ENTRIES) || 25000;

interface Detector {
  kind: string;
  match: (rel: string, name: string) => boolean;
}

/** Ordered so the more specific detectors read first in reports. */
const DETECTORS: Detector[] = [
  { kind: 'ci-gitlab', match: (rel, n) => n === '.gitlab-ci.yml' || /^\.gitlab\/.*\.ya?ml$/.test(rel) },
  { kind: 'ci-github', match: (rel) => /^\.github\/workflows\/.+\.ya?ml$/.test(rel) },
  { kind: 'ci-other', match: (rel, n) => n === '.circleci' || rel.startsWith('.circleci/') || n === 'Jenkinsfile' || n === '.drone.yml' || n === 'azure-pipelines.yml' },
  { kind: 'docker-compose', match: (_r, n) => /^(docker-)?compose[.\w-]*\.ya?ml$/.test(n) },
  { kind: 'docker', match: (_r, n) => n === 'Dockerfile' || /^Dockerfile\./.test(n) },
  { kind: 'terraform', match: (_r, n) => n.endsWith('.tf') || n === '.terraform.lock.hcl' },
  { kind: 'kubernetes', match: (rel, n) => n === 'Chart.yaml' || n === 'kustomization.yaml' || /^(k8s|kubernetes|helm|manifests)\//.test(rel) },
  { kind: 'ansible', match: (rel, n) => /^(ansible|playbooks?)\//.test(rel) || /^(playbook|site)\.ya?ml$/.test(n) },
  { kind: 'cloudflare', match: (_r, n) => /^wrangler\.(toml|jsonc?)$/.test(n) },
  { kind: 'paas', match: (_r, n) => ['fly.toml', 'vercel.json', 'netlify.toml', 'render.yaml', 'Procfile', 'app.yaml', 'railway.json', 'captain-definition'].includes(n) },
  { kind: 'systemd', match: (rel, n) => n.endsWith('.service') || n.endsWith('.timer') || /(^|\/)systemd\//.test(rel) },
  { kind: 'proxy', match: (_r, n) => n === 'Caddyfile' || n === 'nginx.conf' || /^nginx[.\w-]*\.conf$/.test(n) || n === 'traefik.yml' },
  { kind: 'deploy-script', match: (rel) => /(^|\/)(deploy|provision|bootstrap|install)[\w.-]*\.(sh|py|ts|js)$/.test(rel) },
  { kind: 'devcontainer', match: (rel) => rel.startsWith('.devcontainer/') },
  { kind: 'env-template', match: (_r, n) => n === '.env.example' || /^\.env\.[\w-]*example$/.test(n) || n === '.env.prod.example' },
  { kind: 'make', match: (_r, n) => n === 'Makefile' },
];

const MAX_READ = 1024 * 1024;

/**
 * The text of a regular file of at most 1 MB, or undefined. A repo is untrusted input: a
 * committed symlink can point to /dev/zero, which never ends, or to a file outside the repo.
 * The checks are on the open file, and opening never waits for the other end of a pipe.
 */
function readText(path: string, inside?: string): string | undefined {
  let fd: number | undefined;
  try {
    if (inside !== undefined && !realpathSync(path).startsWith(realpathSync(inside) + sep)) return undefined;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_READ) return undefined;
    const buf = Buffer.alloc(st.size);
    let n = 0;
    for (let got = 1; n < buf.length && got > 0; n += got) got = readSync(fd, buf, n, buf.length - n, null);
    return buf.toString('utf8', 0, n);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Cheap fingerprint of a repo: mtime of the folder, of .git/HEAD, .git/index and .git/config.
 * It catches commits, checkouts, changed remotes and changes in the root, NOT a change deeper
 * down that does not touch the root. This is why the incremental scan stays opt-in.
 */
export function fingerprint(repoPath: string): string {
  const parts: number[] = [];
  for (const rel of ['', '.git/HEAD', '.git/index', '.git/config']) {
    try { parts.push(statSync(join(repoPath, rel)).mtimeMs); } catch { parts.push(0); }
  }
  return parts.join('-');
}

export function isRepo(dir: string): boolean {
  try {
    return statSync(join(dir, '.git')).isDirectory() || statSync(join(dir, '.git')).isFile();
  } catch {
    return false;
  }
}

/** Repos directly under root, plus one level of grouping dirs (FORKS/x, GROUP/y). */
export function findRepos(root: string): Array<{ name: string; path: string }> {
  const found: Array<{ name: string; path: string }> = [];
  let top: string[];
  try {
    top = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return found;
  }
  for (const name of top.sort()) {
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
    const path = join(root, name);
    if (isRepo(path)) {
      found.push({ name, path });
      continue;
    }
    let inner: string[] = [];
    try {
      inner = readdirSync(path, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      continue;
    }
    for (const child of inner.sort()) {
      if (child.startsWith('.') || SKIP_DIRS.has(child)) continue;
      const childPath = join(path, child);
      if (isRepo(childPath)) found.push({ name: `${name}/${child}`, path: childPath });
    }
  }
  return found;
}

function walk(dir: string, base: string, depth: number, budget: { n: number }, out: string[]): void {
  if (depth > MAX_DEPTH || budget.n <= 0) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (budget.n-- <= 0) return;
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(full, base, depth + 1, budget, out);
    } else if (e.isFile() || e.isSymbolicLink()) {
      out.push(relative(base, full));
    }
  }
}

export interface Detection {
  kinds: string[];
  evidence: Evidence[];
  /** True if the walk stopped at the limit: the evidence is incomplete, and this must be said. */
  truncated: boolean;
  /** Free-form suggestions used to prefill the interview. */
  suggestions: Record<string, string>;
  /** Git remotes, read from .git/config: facts, not guesses. */
  remotes: RemoteInfo[];
  /** Per-question choices derived from those facts (e.g. which forge host). */
  choices: Record<string, string[]>;
}

/**
 * `decomm/<name>-decomm-YYYY-MM-DD.zip` is the convention for a repo that was put to rest.
 * For GROUP/app the name is GROUP-app; plain "app" counts too, unless another repo in `all`
 * ends with the same name: then nobody can tell which of them the archive is about.
 */
export function decommArchive(root: string, name: string, all: Iterable<string>): string | undefined {
  const base = name.split('/').pop() as string;
  const alone = [...all].every((other) => other === name || other.split('/').pop() !== base);
  const names = [name.replaceAll('/', '-'), ...(alone ? [base] : [])];
  try {
    const hit = readdirSync(join(root, 'decomm'), { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .find((f) => names.some((n) => f.startsWith(`${n}-decomm-`)) && f.endsWith('.zip'));
    return hit ? `decomm/${hit}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The first tag under the first "tags:" key, as a list or inline. Empty if there is a "tags:"
 * that cannot be read this way: the runner is not a shared one, but its name is unknown. Line
 * by line, because the file is untrusted and can be built to make one large pattern slow.
 */
function runnerTag(pipeline: string): string | undefined {
  const lines = pipeline.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const at = lines.findIndex((l) => l.startsWith('tags:'));
  if (at === -1) return undefined;
  const inline = lines[at].slice('tags:'.length).split('#', 1)[0].trim();
  const item = inline ? /^\[(.*)$/.exec(inline)?.[1] : /^-(.*)$/.exec(lines[at + 1] ?? '')?.[1];
  return /^\s*["']?([\w.$-]+)/.exec(item ?? '')?.[1] ?? '';
}

export function detect(repoPath: string): Detection {
  const files: string[] = [];
  const budget = { n: maxEntries() };
  walk(repoPath, repoPath, 0, budget, files);
  const truncated = budget.n <= 0;

  const evidence: Evidence[] = [];
  for (const rel of files) {
    const name = basename(rel);
    for (const d of DETECTORS) {
      if (d.match(rel, name)) evidence.push({ kind: d.kind, file: rel });
    }
  }
  evidence.sort((a, b) => a.kind.localeCompare(b.kind) || a.file.localeCompare(b.file));
  const kinds = [...new Set(evidence.map((e) => e.kind))];

  const suggestions: Record<string, string> = {};
  const first = (kind: string) => evidence.find((e) => e.kind === kind)?.file;

  const gitlab = first('ci-gitlab');
  const github = first('ci-github');
  const ciFile = gitlab ?? github ?? first('ci-other');
  if (ciFile) suggestions['ci.file'] = ciFile;

  // The provider is an exact forge host, never the word "gitlab": gitlab.com and a
  // self-hosted instance are different systems. It comes from the git remotes.
  const remotes = gitRemotes(repoPath);
  const choices: Record<string, string[]> = {};
  const live = remotes.filter((r) => r.host && !r.archived);
  const hosts = [...new Set(live.map((r) => r.host as string))];
  const allHosts = [...new Set(remotes.filter((r) => r.host).map((r) => r.host as string))];
  choices['ci.provider'] = [...allHosts, NO_CI];
  if (!ciFile) {
    suggestions['ci.provider'] = NO_CI;
  } else if (hosts.length === 1) {
    // One live forge and a pipeline file: safe to propose.
    suggestions['ci.provider'] = hosts[0];
  }
  // More than one host (or only archived ones) stays unsuggested on purpose: the human picks.
  const primary = live.find((r) => r.name === 'origin') ?? live[0];
  if (primary) {
    const url = pipelineUrl(primary, Boolean(gitlab));
    if (url && hosts.length === 1) suggestions['ci.pipeline_url'] = url;
  }

  const compose = evidence.filter((e) => e.kind === 'docker-compose');
  const prodCompose = compose.find((e) => /prod/.test(e.file)) ?? compose[0];
  if (prodCompose) suggestions['runtime.compose_file'] = prodCompose.file;
  const proxy = first('proxy');
  if (proxy) {
    const pb = basename(proxy).toLowerCase();
    suggestions['runtime.proxy'] = pb.startsWith('caddy') ? 'caddy' : pb.startsWith('nginx') ? 'nginx' : pb.startsWith('traefik') ? 'traefik' : pb;
  }

  // A Makefile "deploy" target is a common manual deploy command.
  const mk = evidence.find((e) => e.kind === 'make' && !e.file.includes('/'));
  const makefile = mk && readText(join(repoPath, mk.file), repoPath);
  const makeTarget = (names: RegExp) => makefile?.split('\n').find((l) => names.test(l))?.split(':')[0].trim();
  const deployTarget = makeTarget(/^(deploy|release|publish|up)\s*:/);
  if (deployTarget) suggestions['runtime.deploy'] = `make ${deployTarget}`;

  // Read the GitLab pipeline for registry / runner hints.
  if (gitlab) {
    const body = readText(join(repoPath, gitlab), repoPath);
    if (body !== undefined) {
      const reg = body.match(/(registry\.gitlab\.com|ghcr\.io|docker\.io)[\w./$-]*/);
      if (reg) suggestions['ci.registry'] = reg[0];
      const tag = runnerTag(body);
      if (tag) suggestions['ci.runner'] = `self-hosted runner (tag: ${tag})`;
      else if (tag === undefined && hosts.length === 1) suggestions['ci.runner'] = `shared runner on ${hosts[0]}`;
      if (/\bdeploy\b/.test(body)) suggestions['ci.deploy_stage'] = 'deploy stage in the pipeline (to be confirmed)';
      suggestions['ci.variables_where'] = hosts.length === 1 ? `CI/CD variables of the project on ${hosts[0]}` : 'CI/CD variables of the GitLab project';
    }
  } else if (github) {
    suggestions['ci.runner'] = 'github-hosted runner';
    suggestions['ci.variables_where'] = 'GitHub Actions secrets';
  }

  // Suggested test command, reused for every environment the user declares.
  const testTarget = makeTarget(/^(test|check|e2e|integration)\s*:/);
  if (testTarget) suggestions['envs.*.test'] = `make ${testTarget}`;
  else {
    try {
      const pkg = JSON.parse(readText(join(repoPath, 'package.json'), repoPath) ?? '{}') as { scripts?: Record<string, string> } | null;
      if (pkg?.scripts?.test) suggestions['envs.*.test'] = 'npm test';
    } catch { /* not a node repo */ }
  }
  if (!suggestions['envs.*.test'] && files.some((f) => /^tests?\//.test(f) && f.endsWith('.py'))) {
    suggestions['envs.*.test'] = 'pytest';
  }
  if (kinds.includes('docker-compose')) suggestions['envs.*.tech'] = 'docker compose';
  else if (kinds.includes('kubernetes')) suggestions['envs.*.tech'] = 'kubernetes';
  else if (kinds.includes('systemd')) suggestions['envs.*.tech'] = 'systemd';

  const envTpl = first('env-template');
  if (envTpl) suggestions['secrets'] = `.env on the host (template: ${envTpl})`;

  return { kinds, evidence, truncated, suggestions, remotes, choices };
}

export interface RemoteInfo {
  name: string;
  url: string;
  /** Host of the forge, e.g. "gitlab.example.com" or "github.com". Absent for non-forge URLs. */
  host?: string;
  /** Namespace/project path, e.g. "me/app". */
  project?: string;
  /** True when the push URL is deliberately dead (no_push://...) or the remote name says archive. */
  archived?: boolean;
}

const HELPER = /^((?:[a-z0-9][a-z0-9+.-]*::)+)/i;

/**
 * A personal ssh alias that only adds a suffix to the real host, such as
 * git@github.com-work:me/app.git: the forge is github.com. A host name cannot end in
 * ".com-work", so nothing real is renamed. Any other alias is known only to ~/.ssh/config,
 * which is not read.
 */
export function forgeHost(host: string): string {
  return /^(.+\.(?:com|org|net|io|dev|eu))[-_][\w-]+$/i.exec(host)?.[1] ?? host;
}

/** git@host:group/project.git · ssh://git@host/group/project.git · https://host/group/project(.git) */
function parseRemoteUrl(remote: string): { host?: string; project?: string } {
  const url = remote.replace(HELPER, '');
  const scp = /^(?:[\w.-]+@)?([\w.-]+):(?!\/)(.+?)(?:\.git)?$/.exec(url);
  if (scp) return { host: forgeHost(scp[1]), project: scp[2] };
  try {
    const u = new URL(url);
    if (!/^(https?|ssh|git):$/.test(u.protocol)) return {};
    return { host: forgeHost(u.hostname), project: u.pathname.replace(/^\/+/, '').replace(/\.git$/, '') || undefined };
  } catch {
    return {};
  }
}

/**
 * A remote can carry a credential (https://oauth2:TOKEN@host/...). The registry needs to
 * know where the repo lives, not how to get in: what comes before the at sign and the
 * query are dropped. For ssh the user stays, because it is part of the address; the
 * password does not. A secret in the path of a URL cannot be told from a folder.
 */
export function cleanRemoteUrl(remote: string): string {
  // Versions up to 0.1.2 kept the quotes git writes around a value with ";" or "#".
  const unquoted = remote.replace(/^"(.*)"$/s, '$1');
  // A remote helper (gcrypt::https://..., ext::command) comes before the real address.
  const helper = HELPER.exec(unquoted)?.[1] ?? '';
  const url = unquoted.slice(helper.length);
  // What ext:: runs is a command line, and it can hold anything.
  if (/(^|:)ext::$/i.test(helper)) return helper;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    // The scp form (git@host:group/project) has no place for a password, but somebody can
    // write one: user:password@host:path. An at sign in a path is legitimate.
    return helper + url.replace(/^[^/@:]+:.*@(?=[^@]*[:/])/s, '');
  }
  try {
    const u = new URL(url);
    if (!u.username && !u.password && !u.search && !u.hash) return helper + url;
    if (u.protocol !== 'ssh:') u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return helper + u.href;
  } catch {
    // It does not parse as a URL: better to lose the user than to keep a secret.
    return helper + url.replace(/^([a-z][a-z0-9+.-]*:\/\/).*@/is, '$1').replace(/[?#].*$/s, '');
  }
}

/** A remote as it was stored, without credentials. Host and project are read again from it. */
export function cleanRemote<T extends { url: string; host?: string; project?: string }>(r: T): T {
  if (typeof r.url !== 'string') return r;
  const url = cleanRemoteUrl(r.url);
  const read = parseRemoteUrl(url);
  // With a credential in the URL, the old host and project can hold a piece of it.
  if (url !== r.url) return { ...r, url, host: read.host, project: read.project };
  return { ...r, host: read.host ?? r.host, project: read.project ?? r.project };
}

/** A value of .git/config the way git reads it: quotes, escapes, and comments outside quotes. */
function configValue(raw: string): string {
  let out = '';
  let kept = 0; // Blanks at the end are dropped, unless they are quoted.
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') { quoted = !quoted; kept = out.length; continue; }
    if (!quoted && (c === '#' || c === ';')) break;
    if (c === '\\') out += ({ n: '\n', t: '\t', b: '\b' } as Record<string, string>)[raw[++i]] ?? raw[i] ?? '';
    else out += c;
    if (quoted || !/\s/.test(c)) kept = out.length;
  }
  return out.slice(0, kept).trimStart();
}

/** Remotes are the one fact about a repo that must never be guessed: read them from .git/config. */
export function gitRemotes(repoPath: string): RemoteInfo[] {
  const cfg = readText(join(repoPath, '.git', 'config'));
  if (cfg === undefined) return [];
  const out: RemoteInfo[] = [];
  let name: string | undefined;
  // A backslash at the end of a line continues the value on the next one.
  for (const raw of cfg.replace(/\\\r?\n/g, '').split('\n')) {
    let line = raw.trim();
    const section = /^\[\s*([^\]\s"]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (section) {
      name = section[1].toLowerCase() === 'remote' && section[2] ? cleanRemoteUrl(section[2].replace(/\\(.)/g, '$1')) : undefined;
      line = line.slice(section[0].length).trim();
    }
    if (!name) continue;
    // The blanks before the value are left to configValue: two patterns that can both take
    // them make a long line slow.
    const kv = /^(?:url|pushurl)\s*=(.*)$/is.exec(line);
    const url = kv && cleanRemoteUrl(configValue(kv[1]));
    if (!url) continue;
    const dead = /^no_push:/.test(url);
    const existing = out.find((r) => r.name === name);
    if (existing) {
      if (dead) existing.archived = true;
      continue;
    }
    const { host, project } = parseRemoteUrl(url);
    out.push({ name, url, host, project, archived: dead || /archive/i.test(name) });
  }
  return out;
}

/** Pipeline page for a remote, so nobody has to remember the URL shape. */
export function pipelineUrl(r: RemoteInfo, hasGitlabCi: boolean): string | undefined {
  if (!r.host || !r.project) return undefined;
  if (hasGitlabCi || /gitlab/i.test(r.host)) return `https://${r.host}/${r.project}/-/pipelines`;
  if (/github/i.test(r.host)) return `https://${r.host}/${r.project}/actions`;
  return undefined;
}
