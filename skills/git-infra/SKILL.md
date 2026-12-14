---
name: git-infra
description: Know where a repo can be tested before it is released, and how its CI works. Use it BEFORE you propose a release, a tag, a merge or a deploy, and every time somebody asks "where does X run", "how is X deployed", "where do I test it". If the information is missing, do not invent it; look for it, propose it and say where it comes from, have it confirmed and save it.
---

# git-infra

One registry that answers one question: **where can I test this repo before releasing it?** Plus what
goes with it: on which instance the CI runs, what the pipeline does, where the secrets are kept, which
traps there are.

It is one file, `<root>/git-infra/registry.yaml` by default. You reach it through MCP (server
`git-infra`), the CLI (`git-infra`) or the local HTTP API. All of them read and write the same file,
under a lock: none overwrites the others.

## When to consult it, without waiting to be asked

- **Before** you propose a release, a tag, a merge to main, a deploy.
- When the question is "where does it run", "how is it deployed", "which CI does it use", "where do I
  test it", "can I push".
- When you are about to suggest a command that touches a real machine.

Call: `infra_where_to_test` (repo omitted = current directory). If the status is 1, you have the
answer: give it. If it is 0, **do not guess**: go to the protocol.

## The protocol, for each missing piece of information

1. **`infra_interview`** gives the open questions. A question can carry a `suggestion` (a guess of the
   scanner) and a `research` field (where to look to draft an answer).
2. **Really look**: read the Makefile, the pipeline, the compose files, `~/.ssh/config`, the other
   repos already at status 1. The `research` field says what to open.
3. **Propose a concrete answer and say where it comes from**: "the Makefile has an `e2e` target, so
   the command would be `make e2e`: do you confirm?". One question at a time.
4. **Save with `infra_answer` only after a yes or a correction.**

A question that stays open is worth more than invented data. A registry that cannot be trusted is of
no use, and whoever reads it later cannot tell a true answer from a guess of yours.

## Rules that are not negotiable

- **Never invent** hosts, environments, addresses or commands. Not even "plausible" ones.
- **Never read or report the values of secrets.** About a `.env`, what is recorded is *where it is*,
  not what it contains. The `.env.example` files can be read: they say which variables exist.
- **The forge instance is exact.** `gitlab.example.com`, `gitlab.com` and `github.com` are different
  systems. Never write "gitlab" as the provider: the host comes from the remotes in `.git/config`,
  which `infra_where` already reports. If a repo has remotes on several forges, or if its only remote
  on that host is archived, the choice belongs to the human.
- **Do not propose releases for out-of-scope repos, and leave decommissioned ones alone.** A repo with
  `scope.in = false` (fork, not yours, private, archived, dead remote, no remote) is not interviewed;
  if its test commands are written down, `infra_where_to_test` still gives them when asked. A
  decommissioned repo is not tested and not released. If the user says that a repo is dead:
  `infra_decommission`.
- **An environment without a test command is not enough.** The status becomes 1 only when at least one
  environment says *how* to test there. That is the point of the registry.

## The fields

On the repo: `ci.provider` (exact host of the forge, or `none`), `ci.file`, `ci.runner`,
`ci.pipeline_url`, `ci.deploy_stage`, `ci.variables_where`, `ci.registry`, `secrets`, `runbook`,
`notes`.

On each environment (`envs.N.*`, free list: dev, stage, prod, integration, lab, local-mac...): `host`
(a machine of the inventory), `target` (what it is and where), `access` (ssh alias, tailscale,
"local"), `arch`, `tech`, `push` (how the code gets there), `test` (**the command that proves that it
works there**), `egress_proxy` and `egress_via` (the proxy it goes out through, and the repo that runs
it).

To add an environment, answer `envs.add` with its name. To remove one: `envs.remove`. Answering
`ci.provider` unlocks the CI questions; `infra_answer` returns `next_questions` with the new ones.

## What is never asked

The **git remotes** are read from `.git/config`: host and path of the project are facts. The **scope**
is decided by `git-infra scope --github USER`, which asks GitHub, or by hand. The **evidence on the
disk** (pipeline, compose, terraform, systemd, proxy) is found by the scan. Ask only what no file can
tell you, which is also the part that matters: where it really runs, how to get there, what to launch,
what usually breaks.

## Without MCP

`git-infra test [REPO]`, `git-infra where [REPO]`, `git-infra ask [REPO]` (interactive interview),
`git-infra set REPO --field value`, `git-infra list --candidates`, `git-infra scan`. All except `ask`
accept `--json`; an option that the command does not use exits with 2 without touching the registry.
See `AGENTS.md` in the repo.
