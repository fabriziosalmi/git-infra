# git-infra

A registry of **where each repo can be tested before it is released**: on which real environment
(Proxmox VM, LXC container, docker, local machine, k8s), how to reach it, its architecture and the
exact command to run there. It also records **how the CI of the repo works**, on the exact forge
instance.

The same registry, one YAML file, is served by a **CLI**, an **MCP server** for coding assistants,
a local **HTTP API** and a **VS Code extension**.

The scanner collects evidence from the disk. It never decides: an entry counts as defined only when
a human has confirmed where and how the repo is tested.

## Install

Node 20 or later; building the VS Code extension needs Node 22, which is also what the CI runs on.

```bash
git clone https://github.com/fabriziosalmi/git-infra.git
cd git-infra
npm ci
npm run build
npm link            # optional: puts "git-infra" in the PATH
```

Without `npm link`, use `node /path/to/git-infra/dist/index.js` in place of `git-infra`.

### Where it reads and writes

| what | default | override |
|---|---|---|
| root: the folder that contains your repos | `~/Documents/git` | `GIT_INFRA_ROOT` |
| registry | `<root>/git-infra/registry.yaml` | `GIT_INFRA_REGISTRY` |

The scan looks at the repos directly under the root and one level down (`GROUP/app`). Set the same
variables for the CLI and for the MCP server, or they will use different registries. The extension
has its own settings, `gitInfra.root` and `gitInfra.registryPath`.

### Keep the registry private

**The registry describes your infrastructure**: machines, addresses, how to reach them, where the
secrets are kept. Do not publish it. With the default paths, a clone placed in `<root>/git-infra`
has the registry inside its own working tree: `.gitignore` excludes `registry.yaml`, its cache and
the temporary files for this reason. To keep a history of it, use a private repo and
`GIT_INFRA_REGISTRY`. A new registry is readable only by you; an existing one keeps its permissions.

### Register the MCP server

With Claude Code:

```bash
claude mcp add --scope user git-infra -- node /path/to/git-infra/dist/index.js mcp
```

With any other client that takes a JSON configuration for stdio servers:

```json
{
  "git-infra": {
    "type": "stdio",
    "command": "node",
    "args": ["/path/to/git-infra/dist/index.js", "mcp"],
    "env": { "GIT_INFRA_ROOT": "/path/to/your/repos" }
  }
}
```

## Quick start

```bash
export GIT_INFRA_ROOT=~/code     # the folder with your repos
git-infra scan                   # find the repos and the evidence on the disk
git-infra summary                # how many at 0, 0? and 1
cd ~/code/app
git-infra ask                    # interview: it asks, you answer
git-infra test                   # where and how to test this repo before releasing it
```

The same answers can be given without the interview:

```bash
git-infra set app --ci.provider gitlab.example.com --ci.file .gitlab-ci.yml --ci.deploy_stage "no, only build and test"
git-infra set app --envs.add integration
git-infra set app --envs.0.target "lxc on node1" --envs.0.access "ssh node1-int" --envs.0.test "make e2e"
```

## The model

Each repo has a **status**:

| status | meaning |
|---|---|
| `0` | no infra defined. The scan may have found evidence, but nobody has confirmed it (shown as `0?`) |
| `1` | infra defined: there is at least one **environment** with the command that tests the code there, and the required questions have an answer. A placeholder such as `TODO` or `n/a` is not one |

Outside this scale:

- **Out of scope.** `git-infra scope --github USER` reads the repos of the account through the `gh`
  CLI and leaves out, with the reason, those that are forks, archived, private, owned by somebody
  else, no longer on GitHub, or without any remote. A repo that lives on another forge is not judged
  and stays in. An out-of-scope repo is not asked about, but if its test commands are written down,
  `git-infra test` still returns them. Decisions taken by hand (`--exclude`, `--include --pin`)
  survive every later round.
- **Decommissioned.** Not tested, not released, not asked about. Marked by hand
  (`git-infra decomm REPO --note "..."`, or `infra_decommission`), or by the scan when it finds an
  archive `<root>/decomm/<name>-decomm-*.zip`. For `GROUP/app` the name is `GROUP-app`, or `app` if no
  other repo is called that. `--undo` also tells the scan to leave that archive alone.
- **Gone.** The folder is no longer on the disk. The scan drops the evidence and keeps the answers.

### Fields

On the repo: `ci.provider`, `ci.file`, `ci.runner`, `ci.pipeline_url`, `ci.deploy_stage`,
`ci.variables_where`, `ci.registry`, `secrets` (where they are kept, never their values), `runbook`,
`notes`.

On each environment (`envs.N.*`, as many as you want, with free names):

| field | content |
|---|---|
| `host` | a machine of the inventory (`git-infra hosts`); it fills in what the environment leaves empty |
| `target` | what it is and where |
| `access` | how to reach it: ssh alias, tailscale name, "local" |
| `arch` | arm64, amd64, both |
| `tech` | docker compose, systemd, python venv... |
| `push` | how the code gets there |
| `test` | **the command that proves that it works there** |
| `egress_proxy` | the proxy it uses to reach the internet, or "no" |
| `egress_via` | the repo that runs that proxy. `where` and `test` on that repo list who would be cut off |

`envs.add` creates an environment by name, `envs.remove` deletes it. Status `1` requires
`ci.provider`, plus `ci.file` and `ci.deploy_stage` when there is a CI (`none` means that there is
not), and at least one environment, where every environment has `target`, `access` and `test`.
`target` and `access` can come from the linked machine. A question can be skipped for good (`-` in
the CLI, "Skip" in the panel), and then it no longer holds the status back; but at least one
environment must have its test command. The status is worked out on every read.

### Look, propose, confirm

A question can carry a `suggestion` (a guess of the scanner) and a `research` field (where to look
for an answer). The instructions of the MCP server ask the assistant to look there first, to propose
one concrete answer and say where it comes from, and to save it only after the user has confirmed
it. They also forbid inventing hosts, environments or commands, and reading or reporting the values
of secrets.

The git remotes are not asked: they are read from `.git/config`. `gitlab.com` and a self-hosted
`gitlab.example.com` are different systems, so the provider is always the exact host. If the repo
has live remotes on several forges, the tool suggests nothing and says why.

## CLI

| command | what it does |
|---|---|
| `scan [--repo NAME] [--incremental]` | scan the repos and refresh the evidence |
| `list [--status 0\|1] [--kind K] [--q TEXT] [--candidates]` | list the repos in scope |
| `list --unverified 1`, `--without-env 1`, `--out-of-scope 1`, `--gone 1`, `--decomm 1` | list one category |
| `status [REPO]` | the whole entry |
| `where [REPO]` | short answer: CI, environments, evidence, warnings |
| `test [REPO]` | where and how to test it before releasing |
| `ask [REPO]` | interactive interview |
| `set REPO --field value ...` | write one or more fields; an empty value deletes the field |
| `clear REPO` | delete the answers of one repo, keep the evidence |
| `reset [REPO] [--yes]` | delete the answers of one repo, or of all of them with `--yes` |
| `decomm REPO [--note ...] [--undo]` | mark as decommissioned, or active again |
| `scope --github USER` | judge your GitHub repos |
| `scope --include REPO [--pin --reason ...]` | back in scope; with `--pin`, for good |
| `scope --exclude REPO --reason ...` | out of scope for good |
| `forget REPO [--with-answers]` | drop an entry whose folder is gone |
| `duplicates` | entries that share a git remote |
| `hosts [--discover]` | inventory of the machines, or machines named in the entries but not declared |
| `hosts --add NAME ...`, `--remove`, `--where`, `--link` | declare, remove, show, link a machine |
| `summary` | counts |
| `serve [--port 7777]` | local HTTP API |
| `mcp` | MCP server on stdio |
| `--version`, `--help` | neither reads the registry |

`REPO` is a name, as `list` shows it. To give a path, make it explicit: absolute, or starting with `./`
or `../`. When `REPO` is omitted, the repo of the current directory is used, except by `reset`, which
means all the repos, and by `scope`, which needs the name. `--json` works on every command except
`ask`, `serve` and `mcp`.

Exit codes: `0` done; `1` the command did not succeed (repo not found, no such field, refusal);
`2` wrong invocation. With `2` the registry is not touched.

**`--incremental` is not the default.** It skips the repos whose fingerprint is unchanged: the mtime
of the root folder, of `.git/HEAD`, `.git/index` and `.git/config`. This catches commits, checkouts,
changed remotes and changes in the root, but a new file deeper down can be missed. A full scan is the
normal behaviour.

## MCP tools

`infra_where_to_test` (the main one), `infra_where`, `infra_status`, `infra_list`, `infra_scan`,
`infra_interview`, `infra_answer`, `infra_decommission`, `infra_clear`, `infra_summary`.

The intended flow: before proposing a release, `infra_where_to_test`. If there is no environment,
`infra_interview`, one question at a time, then `infra_answer`, which returns `next_questions`.

## HTTP API

`git-infra serve --port 7777` listens on `127.0.0.1` only. With `--port 0` it takes a free port and
prints it.

| route | |
|---|---|
| `GET /health` | summary |
| `GET /repos?status=&kind=&q=&candidates=1&without_env=1` | list |
| `GET /repos/:name` | entry |
| `GET /repos/:name/where`, `GET /repos/:name/interview` | short answer, open questions |
| `POST /repos/:name` | answers, as `{"field": "value"}` or `{"answers": {...}, "skip": [...]}` |
| `POST /repos/:name/clear` | delete the answers |
| `POST /scan` | scan; `{"repo": "name"}` for one repo |

Errors: `400` the body or a field is wrong, and nothing was done; `401` token; `403` the request comes
from a web page; `404` no such repo or route; `405` the route does not have that method; `413` the body is over 1 MB.

## VS Code extension

`vscode-extension/` adds a panel with "This repo" (status, CI, one block per environment; a click on
the test command copies it) and "All repos" (grouped by status), plus a status bar item whose tooltip
says where to test the open repo. The extension bundles the core from `src/`, so the root
dependencies are needed too. Its two paths are read only from the user settings, not from those of a
workspace.

```bash
npm ci
cd vscode-extension
npm ci
npm run package
code --install-extension git-infra-*.vsix
```

## Safety notes

- **Set `GIT_INFRA_TOKEN` when you use `serve`.** The API then requires
  `Authorization: Bearer <token>`. Without it there is no authentication: any program on the machine
  can read and write the registry. Requests that a browser sends for a web page are refused in both
  cases. See [SECURITY.md](SECURITY.md).
- **Test commands are data that somebody may run.** The tool never runs them. Read a command before
  you or an assistant run it.
- **Credentials in remote URLs are removed.** User, password and query are stripped from http(s)
  URLs, and the password from ssh ones, before anything is written or returned. A secret in the path
  of a URL cannot be recognised.
- Every write goes through a lock file and an atomic rename, so the CLI, the panel and the MCP
  server can write at the same time.

## More documentation

- [`docs/GUIDE.md`](docs/GUIDE.md): practical guide, day by day.
- [`docs/PROMPT-FILL-THIS-REPO.md`](docs/PROMPT-FILL-THIS-REPO.md): a prompt to paste into any
  assistant session to fill in the entry of the repo it is working on.
- [`AGENTS.md`](AGENTS.md): instructions for assistants.
- [`skills/git-infra/SKILL.md`](skills/git-infra/SKILL.md): the same as a Claude Code skill. Copy the
  folder to `~/.claude/skills/git-infra/` to have it everywhere.

## Development

```bash
npm test        # build + node --test; needs Node 21 or later
cd vscode-extension && npm test   # the same for the extension, outside VS Code
```

The tests run the real core, CLI, HTTP server and MCP server on throwaway folders.

The first versions of this tool were in Italian. Their option names and stored values are still
accepted: [`src/legacy.ts`](src/legacy.ts) lists them all.

## License

MIT
