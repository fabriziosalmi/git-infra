# Instructions for agents

For any assistant that works on these repos: Claude, Gemini, Codex, others. If your environment has
the `git-infra` MCP server, use its tools. If it does not, use the CLI: both work on the same
registry.

## The rule in one line

**Before you propose a release, a tag, a merge to main or a deploy, ask the registry where that repo
is tested.** If the registry does not know, do not invent it: look for it, propose it and say where
it comes from, have it confirmed, save it.

## How to ask

| you need | MCP | CLI |
|---|---|---|
| where to test it | `infra_where_to_test` | `git-infra test [REPO] --json` |
| everything about the repo | `infra_where` / `infra_status` | `git-infra where` / `git-infra status` |
| what is missing | `infra_interview` | `git-infra ask` (interactive) |
| to save an answer | `infra_answer` | `git-infra set REPO --field value` |
| the repo is dead | `infra_decommission` | `git-infra decomm REPO --note "..."` |
| a list | `infra_list` | `git-infra list [--candidates] [--json]` |

There is also a local HTTP API (`git-infra serve`, on 127.0.0.1 only): `GET /repos/:name/where`,
`GET /repos/:name/interview`, `POST /repos/:name`. It has no authentication unless `GIT_INFRA_TOKEN`
is set. Do not expose it outside the loopback.

The default repo is the one of the current directory.

## Status

`0` = nobody knows where it is tested. `1` = there is at least one environment with the command that
tests the code there, confirmed by a human. Outside this scale: repos **out of scope** (forks, not
yours, private, archived, dead remote, no remote) and **decommissioned** repos.

A **decommissioned** repo is not tested and not released: it was put to rest, and the answer is short.

An **out-of-scope** repo is something weaker: it means "I do not propose it unprompted". If somebody
wrote where it is tested, that answer exists and `infra_where_to_test` **gives it anyway**, after
saying that the repo is out of the round.

**The forge does not decide the scope.** A repo on a self-hosted GitLab is in like the others:
`git-infra scope --github USER` judges only the repos that live on GitHub, and those without any
remote, and leaves the others alone. If a repo was excluded by mistake: `git-infra scope --include
REPO`.

## The protocol, when information is missing

1. `infra_interview` gives you the open questions, with a `suggestion` (a guess of the scanner) and a
   `research` field (where to look) when there is one.
2. Really look: Makefile, pipeline, compose, `~/.ssh/config`, other repos already at status 1.
3. Propose **one** concrete answer and say where you got it from.
4. Save only after a confirmation or a correction.

If you are reading this while you work on **another repo** and its entry is at 0, there is a prompt
ready to follow in [`docs/PROMPT-FILL-THIS-REPO.md`](docs/PROMPT-FILL-THIS-REPO.md). It adds one thing
to these four steps: **run** the test command and write down the number you measured, because an entry
that says "run `make test`" and does not work is worse than no entry.

## What not to do

- Do not invent hosts, addresses, environments or commands. Not even plausible ones.
- Do not read or report the values of secrets. What is recorded is *where they are kept*, not what
  they contain. The `.env.example` files are fine: they say which variables exist.
- Never write `gitlab` or `github` as the provider: the **exact host** is needed
  (`gitlab.example.com`, `gitlab.com`, `github.com`). It comes from the git remotes, which
  `infra_where` already reports. With remotes on several forges the choice belongs to the human.
- Do not raise a repo to status 1 without a real test command.

## Why it exists

*Where* a change is tested before it is shipped cannot be deduced from the code: it is in the head of
a person, or nowhere. The registry is the place for it.
