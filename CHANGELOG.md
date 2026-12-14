# Changelog

## 0.2.0 (unreleased)

A registry written by an earlier version loads as it is, the Italian ones included. What changes for
its owner is marked with **Note**.

### Security

- **No credential of a git remote enters the registry.** With `https://oauth2:TOKEN@host/...` the scan
  copied the whole URL into the cache, and every interface returned it. User, password, query and
  fragment are now removed, also when git has put the value in quotes (a `;` or a `#` in it) and behind
  a remote helper such as `gcrypt::`. For ssh the user stays. Old registries and caches are cleaned on
  load and, on disk, at the first save. A token that ended up in a git history must be revoked.
- **A scanned repo cannot make the scan read without end.** A committed link to `/dev/zero` filled the
  memory. Only regular files inside the repo, of at most 1 MB, are read.
- **A long line in a pipeline file cannot hang the scan.** A `tags:` line of 1 MB built for it took more
  than 30 seconds, and the interview and the VS Code extension read the same file.
- **Control characters in the names of files and folders are shown as escapes**, not sent to the
  terminal. A line break in a name no longer prints a line of its own.
- **The web pages open in a browser cannot use the HTTP API.** A request with a foreign `Host` or
  `Origin`, or that the browser marks as coming from another site, gets 403.
- **A wrong token no longer stops the server** when `GIT_INFRA_TOKEN` has non-ASCII characters.
- **A new registry is readable only by its owner, and a write keeps the permissions of the file.** Before,
  every write gave it the default ones back.
- **A workspace can no longer choose the registry of the VS Code extension.** **Note**:
  `gitInfra.registryPath` and `gitInfra.root` now count only in the user settings.

### Fixed

- **A name is a name, not a folder.** Inside `app`, which has a folder `docs`, `clear docs` deleted the
  answers of `app`. And a folder outside the root with the same name as a repo of the registry was
  taken for that repo. **Note**: a path must be absolute or start with `./` or `../`.
- **An empty name of a repo is refused.** `clear "$REPO"` with the variable not set deleted the answers of
  the repo you are in, and `reset "$REPO" --yes` those of every repo. It holds for the MCP server and the
  HTTP API too.
- **The MCP tools refuse an argument they do not have, or of another type.** `infra_clear` with `repo_name`
  in place of `repo` deleted the answers of the repo the server was started in.
- **`test` says when the folder of the repo is gone**, with status 0, and warns when the folder now holds a
  repo with other remotes than the one the answers were confirmed for.
- **`ask` does not save an answer on another environment** when one is removed while it waits.
- **A registry that is not one is refused, with the place to correct**, instead of being read as empty and
  replaced by the next write. A name with nothing after it no longer stops every command.
- **A placeholder is not a test command.** `TODO`, `tbd, see wiki`, `n/a`, `<command>` or only spaces as the way to test took a repo
  to status 1, which says that it can be tested. **Note**: these repos go back to 0 and are asked again.
- **The status is worked out on every read.** It stayed at 0 after `decomm --undo`, and at 1 after the
  access was removed from the machine an environment is linked to.
- **"It has NO environment to be tested in" is said only when it is so.** It was also said of a repo with
  an environment still to be completed, and of one with only a note or a runbook. **Note**: these are
  now listed among those to fill in (`0?`).
- **A skipped question follows its environment** when another one is removed, and does not silence the
  same question about a new one.
- **`decomm --undo` holds at the next scan**, even if the archive is still in `decomm/`. An archive no
  longer retires two repos that share the last part of their name.
- **`ask` saves every answer as it is given**, so an interruption loses nothing, and refuses a repo that
  does not exist instead of losing the whole interview.
- **A registry edited by hand keeps its comments, its layout and the keys the program does not know.** A
  registry that is a symbolic link is written where it points.
- **Repos called `constructor` or `__proto__` are repos like the others.** Their answers were lost.
- **`infra_answer` and `POST /repos/:name` refuse a value that is not text.**
- **HTTP**: a body that is not a JSON object gets 400 instead of a false success, one over 1 MB gets 413,
  and a repo that is not found gets 404 on every route. `--port 0` works, and a port in use is reported
  in one line. Fields beside `answers` get 400 and a method that a route does not have gets 405: they got
  200 and were lost.
- **`scope --github` reads up to 10,000 repos.** Those after the first 1,000 were marked as dead remotes.
- **`scope --github` no longer stops at a remote without an owner.**
- **`git@github.com-work:me/app.git` is on `github.com`.** Other ssh aliases are still read as they are.
- **`scan --incremental` notices a changed remote.**
- **An option that would be ignored exits with 2 in `scope` and `decomm` too**, and so does one given twice.
  `scan --repo` with an unknown name exits with 1. `-h` after an option that takes a value is the value.
- The suggested runner is the tag under `tags:`, not the first item of any list in the file.
- The extension package includes the licence of the `yaml` library it contains.
- The extension starts also when the registry cannot be read, and says so in the panel.
- The MCP server announces the real version; it always said 0.1.0.

### Changed

- **Everything is in English**: messages, questions, help, MCP descriptions, documentation and the VS
  Code extension. The Italian option names and the values stored by earlier versions keep working;
  `src/legacy.ts` lists them all. New writes are in English: `ci.provider` is `none` when there is no CI.
- **Note: keys of the JSON output that were in Italian**: `rifiuto` is now `refused`, `ambigui` is
  `ambiguous`, `senzaCopiaLocale` is `not_cloned`, `era` is `previous`, `fuori_perimetro` is
  `out_of_scope`, `decommissionato` is `decommissioned`. The filter `senza_ambiente` is now
  `without_env`, and the old name is still accepted. The names of the MCP tools have not changed.
- **`hosts --discover` uses general names for a numbered machine**, plus the naming scheme of the
  machines already declared: with `tower2` in the inventory, `tower3` in a description is proposed too.
- Building the extension needs Node 22. `npm audit` reports no vulnerabilities in either package.

## 0.1.2 (2026-12-12)

- **`reset --yes REPO` resets that repo, not all of them.** `--yes` took the name as its value: the
  command was left without a repo, with the permission already given, and deleted the answers of the
  whole registry. A repo that does not exist now exits with 1 instead of "0 repos".
- **An option or an argument that the command would ignore exits with 2**, before the registry is read
  or written: `list --candidate` listed everything, `test app other` answered for `app` only,
  `set REPO --notes` without a value said that it had written. `--help` after a command shows the help
  and does not run it.
- **A value arrives whole.** `--notes=make X=1` was cut at the second `=`. An empty value (`--note ""`)
  deletes the field from the CLI too, as `hosts` already promised.
- **`--json` works everywhere except `ask`**, also in the commands that write and before the name of
  the repo. `list --decomm 0` lists what is not decommissioned: it was read as 1.
- **`git-infra --version` prints name and version**, exits with 0 and does not read the registry. It
  used to print the help and exit with 1, like a wrong option.
- **An unknown command exits with 2 and is named.** Error and help go to stderr; before, only the help
  was printed, on stdout, with 1. Code 1 is kept for a command that exists and does not succeed, such
  as a repo that is not found.
- **The proxy an environment goes out through.** `envs.N.egress_proxy` (address and what passes
  through it, or "no") and `envs.N.egress_via` (the repo that runs it), also on a machine of the
  inventory, from which the environments inherit them. `egress_via` is asked only if there is a proxy.
  `where` and `where_to_test` of the repo that runs it list who is cut off if the proxy breaks.
- **Linking an environment to a machine is really enough.** The required fields (`target`, `access`)
  that the machine of the inventory already provides count as answered. Before, the status stayed at 0
  until the access was written again by hand, against what the host question promised.
- **A repo that does not exist answers "not found", not with the entry of another one.** An unknown
  name was read as a path relative to the current directory.
- **`confirmed_at` says when it was confirmed where and how the repo is tested.** It moves when the
  entry reaches 1 or when the CI or an environment really changes; not for an annotation (proxy,
  notes, runbook, secrets) nor for a value rewritten unchanged. Before, every answer moved it to today,
  and the entry looked verified again as a whole.
- **Updating a machine no longer deletes its fields.** Adding a note to an existing machine removed
  its kind, address and access: a field that was not passed was treated as empty. Now not passed = not
  touched, passed empty = deleted.

## 0.1.1 (2026-10-05)

- **Correcting an answer no longer requires opening the question again.** `infra_answer` accepted only
  the fields the interview would have asked at that moment: a CI field on a repo declared without a CI
  was refused with "unknown question". Asking and writing are two different things: now any known field
  can be written, and the contradiction (no CI, but CI fields filled in) is reported by `where` instead
  of being solved by deleting.
- **Declaring "no CI" no longer eats the answers silently**: it lists the fields it is discarding
  (`dropped`), and does not touch those passed in the same call.
- **A wrong environment index says what to do**: that environment 7 does not exist, which ones do, and
  how to create one, instead of "unknown question".
- **Worktrees are not infrastructure.** `.claude/worktrees/`, `.worktrees/` and `.jj/` are full
  duplicate checkouts: their files were counted as evidence of the parent repo. They are now left out
  of the scan.
- **Entries whose folder is gone expire.** The scan could not refresh them, so they kept old evidence
  for good. They are now marked `missing_since`, the expired evidence is dropped and **the human
  answers stay**, because they are the only part that cannot be rebuilt.
- **The forge does not decide the scope.** `scope --github` judges the repos that live on GitHub and
  **leaves the others alone**, instead of excluding them with the reason `not on github`. An earlier
  judgement of that kind is replaced. A repo without any remote stays excluded, because for it "before releasing"
  never happens. The report now has three groups: in, out, cannot be judged from here.
- **Out of scope no longer hides the test commands.** `infra_where_to_test` returns the environments
  when they exist, after saying that the repo is out of the round. A **decommissioned** repo still gets
  a short answer: it was put to rest, it is not "out of the round".
- **`git-infra scope --include REPO`** brings back a repo that was excluded by mistake.
- **A silenced interview says so.** `infra_interview` returned `pending: []` and `missing: []` for a
  repo out of scope, the same answer as a completed interview. A `note` field now explains why there is
  nothing to ask.

## 0.1.0 (2026-09-08)

First version: one registry of the infra of each repo, with an MCP server, a CLI, a local HTTP API and
a VS Code extension that share the same `registry.yaml`.

- Status of each repo: `0` = no infra defined, `1` = there is at least one real environment with the
  command that tests the code there.
- Environments in a free list (dev, stage, prod, integration, lab, local-mac...): what it is and where,
  how to reach it, architecture, stack, how the code gets there, test command.
- Decommissioned repos: tied to the convention `decomm/<name>-decomm-*.zip`.
- The forge is not guessed: host and project are read from the remotes in `.git/config`.
- Protocol: look, propose with the source, confirm, with a `research` field on the questions and the MCP
  instructions that ask for it.

### Scope

- `git-infra scope --github USER` restricts the registry to the public repos of the account that are
  its own, alive, not forks and not archived, and marks the others with the reason.
- `git-infra reset` deletes the human answers and keeps the facts (scan evidence, remotes, scope).
