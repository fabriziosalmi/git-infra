# Practical guide

## What it does, in two lines

It keeps track of **where each repo can be tested before it is released** and of how its CI works.
The CLI knows it, the VS Code panel knows it, and assistants know it through MCP. So they do not ask
you the same things every time, and they can tell you where to test when they propose a release.

## Every day

```sh
git-infra test              # in the folder of a repo: where and how to test it
git-infra where             # what is known: CI, environments, evidence, warnings
git-infra ask               # answer the open questions, one at a time
git-infra summary           # where you stand on all the repos
```

In the VS Code panel (icon in the activity bar), **This repo** shows the status, the CI and one block
per environment with its test command: click it to copy it. **All repos** groups them by status;
clicking a repo opens a summary. The status bar shows `infra 1` (defined), `infra 0?` (there is
evidence, but nobody has confirmed it) or `infra 0`.

## Answering the questions

`git-infra ask` asks one thing at a time, with the suggestion in brackets when there is one:

- **Enter** accepts the suggestion. If there is none, it skips the question for good
- **`-`** skips that question for good
- **`.`** leaves it open (it is asked again next time)
- **ctrl-c** stops. Every answer is saved as you give it: run the command again to go on

The CI questions appear only after you have said on which instance it runs. The questions about an
environment appear only after you have created it.

## Correcting things

```sh
git-infra set REPO --envs.add integration          # new environment
git-infra set REPO --envs.remove stage             # environment declared by mistake
git-infra set REPO --ci.provider gitlab.example.com # correct a field
git-infra clear REPO                               # reset one repo, keep the evidence
git-infra decomm REPO --note "replaced by X"       # dead repo: it stops asking
git-infra decomm REPO --undo                       # you changed your mind: the scan respects it
git-infra reset --yes                              # delete ALL the answers
```

An environment left half done **blocks** status 1: either complete it or remove it. This is on
purpose: an environment nobody knows how to test is of no use.

## The machines

A machine used by several environments can be declared once:

```sh
git-infra hosts --discover                         # machines named in the entries
git-infra hosts --add node1 --address 192.0.2.11 --access "ssh node1" --arch amd64
git-infra hosts --link node1                       # link the environments that name it
git-infra hosts --where node1                      # what runs there
```

The machine fills in only the fields an environment leaves empty. If an environment names two
machines, it is not linked: the choice is yours.

## The scope

```sh
git-infra scope --github USER
```

It asks GitHub through `gh` and leaves out the repos that are forks, archived, private, not yours,
no longer there, or without a remote. They stay in the registry, marked with the reason, and are no
longer asked about. Repos on other forges are not judged and stay in. Run it again now and then:
repos change state.

To see what was left out and why: `git-infra list --out-of-scope 1`, then `git-infra status REPO`.

## Where things are

- Registry: `<root>/git-infra/registry.yaml`, or the path in `GIT_INFRA_REGISTRY`. You can read it
  and edit it by hand: comments and layout stay, unless you use YAML anchors and change a shared part.
  It describes your infrastructure: keep it private.
- Scanned repos: `~/Documents/git`, or the folder in `GIT_INFRA_ROOT`.
- Extension: `vscode-extension/`. To install it again:
  `cd vscode-extension && npm run package && code --install-extension git-infra-*.vsix --force`
  (Node 22).
- MCP server: see the [README](../README.md#register-the-mcp-server).

After changing the code: `npm test`.

## Filling in many repos

Do not do it by hand. Ask an assistant to work in batches: it reads the pipeline, the Makefile and
the compose files, **proposes** the answers and says where they come from, and you confirm or
correct. The rules it must follow are in [`AGENTS.md`](../AGENTS.md) and in the skill.

Start from the repos that have evidence: `git-infra list --candidates`.
