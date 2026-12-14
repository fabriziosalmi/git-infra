# A prompt to paste into any session

It makes an assistant fill in the git-infra entry **of the repo you are working on**, from the
session that at that moment knows the most about it.

Paste it as it is. It does not name the repo on purpose: the tool takes the one of the current
directory, and guessing the name is the easiest way to get it wrong.

---

## The prompt

> Before you go on, fill in the **git-infra** entry of this repo, if it is missing.
>
> git-infra is the registry of **where a repo can be tested before it is released**. Status 0 = not
> known; 1 = there is at least one real environment with its test command, confirmed by a human. If
> the `git-infra` MCP server is available use its tools, otherwise the `git-infra` CLI.
>
> **1. Look at what is there now**: `git-infra status` and `git-infra where` (without arguments: it
> is the repo of the current directory). If it is already at 1, do not rewrite it: only check point 5
> and tell me if something is no longer true.
>
> **2. Really look, before you ask me anything.** `infra_interview` (or `git-infra ask`) lists the
> open questions, and most of them say where to look. Read the real files: the workflows in
> `.github/workflows/` or `.gitlab-ci.yml`, the `Makefile`, the `docker-compose*.yml`, the
> `package.json`/`pyproject.toml`/`Cargo.toml`, the deploy scripts, the installation part of the
> README. Read the **content** of the pipeline, not only the name of the file: what is needed is the
> exact command that acts as the gate.
>
> **3. Propose a concrete answer and say where you got it from**, all together, not one question at a
> time. Example: "the `Makefile` has an `e2e` target and `ci.yml` runs `pytest tests/ -q`: the test
> command would be `pytest tests/ -q`, do you confirm?". I confirm or correct. **Save only after
> that.**
>
> **4. Ask me the things that are not in the files**, because they are only in my head: where it
> really runs (an LXC? a VM? this machine?), how to get there, how the release goes. Do not fill them
> in by intuition.
>
> **5. RUN the test command and write in the entry the number you measured**, with the date. Not "it
> should work": the number. If it does not work, correct the command instead of leaving it there. This
> is the most important point: an entry that says "run `make test`" and does not work is **worse**
> than no entry, because it is trusted exactly when a release is about to happen. If you cannot run it
> (it needs a machine you do not have, or it touches production) **say so and write it in the entry**,
> instead of making something look measured when it is not.
>
> **6. If this repo has no place to be tested, that is the answer**: write the CI and a `notes` field
> that says it clearly, and leave it at 0. A judged 0 is a different state from the 0 of "nobody has
> ever looked", and the tool tells them apart. It is not a gap to cover by inventing an environment.
>
> **Rules that are not negotiable:**
> - Do not invent hosts, addresses, environments or commands. **Not even plausible ones.**
> - The provider is not `github` or `gitlab`: it is the **exact host**, and it comes from the git
>   remotes (`gitlab.example.com` is not `gitlab.com`). With remotes on several forges, I decide.
> - Do not read or report the **values** of secrets. What is recorded is *where they are kept*, not
>   what they contain. The `.env.example` files are fine: they say which variables exist.
> - If an environment names a machine in its `host` field, that machine must be in the inventory
>   (`git-infra hosts`, and `git-infra hosts --add NAME` to declare it). A name that is not declared is
>   accepted but links nothing, and the tool says so.
> - If the repo is dead: `git-infra decomm` and nothing else, do not keep asking.
>
> When you are done, tell me in three lines what you wrote, what you **measured**, and whether
> anything is still unverified.

---

## Why point 5 is in capitals

When many entries are filled in from the files alone, some of their test commands have never been
run. Such a command can be *plausible and wrong*, and only running it shows it:

- a repo that looks like a documentation site turns out to be a Rust workspace, whose tests need
  system packages that the pipeline installs first;
- a note says that a test target cannot run on a machine because a service is missing, but the service
  is there, and the tests that are skipped are not those in the note.

An entry that was not measured is not half an entry: it is an entry that may be false.

## The rest

The complete protocol is in [`AGENTS.md`](../AGENTS.md) and in the skill
[`skills/git-infra/SKILL.md`](../skills/git-infra/SKILL.md). The practical guide is
[`GUIDE.md`](GUIDE.md).
