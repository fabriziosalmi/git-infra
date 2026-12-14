/** Shared shapes for the git-infra registry. */

/** 0 = no infra defined (or only unconfirmed hints), 1 = infra defined and confirmed. */
export type Status = 0 | 1;

/** One piece of evidence found on disk by the scanner. */
export interface Evidence {
  /** Detector id, e.g. "ci-gitlab", "docker-compose", "terraform". */
  kind: string;
  /** Repo-relative path of the file that proves it. */
  file: string;
}

export interface CiInfo {
  /** Exact host of the forge ("gitlab.com", "gitlab.example.com"), or "none". */
  provider?: string;
  /** Pipeline definition file, repo-relative. */
  file?: string;
  /** Where the jobs actually run (shared runners, self-hosted, ...). */
  runner?: string;
  pipeline_url?: string;
  /** How the pipeline deploys, or "no" when it does not. */
  deploy_stage?: string;
  /** Where CI variables/secrets live. */
  variables_where?: string;
  /** Container/artifact registry the pipeline pushes to. */
  registry?: string;
}

/**
 * A machine declared once and referenced by many environments. Additive by design: an
 * env that names a host keeps its own free-text `target`/`access` intact, and the host
 * only fills in what the env leaves blank.
 */
export interface Host {
  /** Other names the same machine appears under in the cards: IP, hostname, ssh alias. */
  aliases?: string[];
  /** What it is: Proxmox node, LXC, VM, mac, k8s namespace... */
  kind?: string;
  address?: string;
  access?: string;
  arch?: string;
  tech?: string;
  /** Proxy the machine goes out through, and what passes through it. */
  egress_proxy?: string;
  /** Repo (or repo/env) that runs that proxy: breaking it cuts this machine off. */
  egress_via?: string;
  notes?: string;
}

/** One place the code can actually run: a lab LXC, a Proxmox VM, the laptop, prod. */
export interface EnvEntry {
  /** Free-form name: dev, stage, prod, integration, lab, local-mac... */
  name: string;
  /** Name of a machine in the `hosts` inventory. Fills in what this env leaves blank. */
  host?: string;
  /** What it is and where: "lxc app-int on node1", "vm node2", "local mac". */
  target?: string;
  /** How you reach it: ssh alias, tailscale name, "local". */
  access?: string;
  /** arm64 / amd64 / both: decides whether an artifact built here runs there. */
  arch?: string;
  /** Stack running it: docker compose, systemd, python venv, k8s... */
  tech?: string;
  /** How the code gets there: git push + CI, rsync, docker build && push, scp. */
  push?: string;
  /** The command that proves it works there. The whole point of the registry. */
  test?: string;
  /** Proxy this env goes out through ("http://192.0.2.10:3128, apt and docker pull"), or "no". */
  egress_proxy?: string;
  /** Repo (or repo/env) that runs that proxy: breaking it cuts this env off. */
  egress_via?: string;
}

/** @deprecated Replaced by `envs`; kept so old entries can be migrated on load. */
export interface RuntimeInfo {
  /** Machine or platform the thing runs on. */
  host?: string;
  urls?: string[];
  /** Manual deploy command. */
  deploy?: string;
  /** Compose file / manifest used in production. */
  compose_file?: string;
  /** Reverse proxy or ingress in front of it. */
  proxy?: string;
}

export interface GitRemote {
  name: string;
  url: string;
  host?: string;
  project?: string;
  archived?: boolean;
}

export interface Decommissioned {
  at: string;
  note?: string;
  /** Archive found in the decomm/ folder, when the repo was already put to rest there. */
  archive?: string;
}

/**
 * Whether a repo is in scope, that is, worth tracking. Three states, not two: a repo
 * can be in, out, or **not yet judged**. Flattening the third into one of the first two
 * makes every count of the scope wrong.
 */
export interface Scope {
  /** Does it take part in the round? An unjudged repo stays in: better one question too many than losing a real repo. */
  in: boolean;
  /** false (or absent) = nobody has judged it yet; the `reason` says why not. */
  verified?: boolean;
  /** Decided by a human. A recompute must leave it alone. */
  manual?: boolean;
  reason?: string;
  checked_at: string;
}

export interface RepoEntry {
  status: Status;
  /** Set by `git-infra scope`: repos out of scope are never asked about. */
  scope?: Scope;
  /** Set when the repo is retired: no infra questions, no release, no nagging. */
  decommissioned?: Decommissioned;
  /** Archive in decomm/ that a human overruled with --undo: the scan does not act on it again. */
  archive_ignored?: string;
  /**
   * Set when `path` stopped existing. The scan cannot refresh what is not there, so the
   * evidence is dropped and only the human answers are kept.
   */
  missing_since?: string;
  /** Absolute path on this machine, when the repo is cloned locally. */
  path?: string;
  /** Detector ids, deduplicated: the short answer to "what kind of infra". */
  kinds?: string[];
  /** Git remotes read from .git/config: which forge host this repo actually lives on. */
  remotes?: GitRemote[];
  /**
   * Set when the scan hit its file budget on this repo: the evidence is incomplete, so a
   * missing clue proves nothing. Never let that ambiguity pass for a fact.
   */
  truncated?: boolean;
  /** Fingerprint taken at the last scan, so --incremental can skip the repo. */
  fingerprint?: string;
  ci?: CiInfo;
  /** Every environment this repo can run in, prod included. */
  envs?: EnvEntry[];
  /** @deprecated migrated into `envs` on load. */
  runtime?: RuntimeInfo;
  /** Where the real secrets live (vault, 1password, .env on host, ...). */
  secrets?: string;
  /** Ops doc to read before touching anything. */
  runbook?: string;
  owner?: string;
  notes?: string;
  /** Raw evidence from the last scan; advisory only, never sets status by itself. */
  detected?: Evidence[];
  detected_at?: string;
  /** When a human last confirmed the answers. */
  confirmed_at?: string;
  /** The remotes the repo had then, as host/project: the same name can become another repo. */
  confirmed_remotes?: string[];
  /** Question ids explicitly skipped, so the interview stops asking them. */
  skipped?: string[];
}

export interface Registry {
  version: 1;
  /**
   * Version of the code that wrote the file. It lets an old copy notice that it is old:
   * a panel that was not rebuilt has already written fields the core no longer knew.
   */
  written_by?: string;
  /** Machines declared once, referenced by the environments. */
  hosts?: Record<string, Host>;
  /** Directory the scanner walks. */
  root: string;
  updated?: string;
  repos: Record<string, RepoEntry>;
}
