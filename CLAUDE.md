# git-infra

Registry of **where each repo can be tested before it is released**.

The operating instructions (when to consult it, the look/propose/confirm protocol, what not to do)
are in [`AGENTS.md`](AGENTS.md) and in the skill
[`skills/git-infra/SKILL.md`](skills/git-infra/SKILL.md). Read those: they apply here and in every
other repo of the registry.

When you work **on this repo**: `npm test` before every commit (build + tests), in
`vscode-extension/` too. The core in `src/` is
shared by the CLI, the MCP server, the HTTP API and the VS Code extension, which bundles it with
esbuild. A change to the core touches all four, and the extension must be rebuilt
(`cd vscode-extension && npm run package`) for the change to reach the panel.

`registry.yaml` and its cache describe real infrastructure: never commit them. Italian option names
and stored values from the first versions must keep working: they are all in `src/legacy.ts`, and new
ones are not added.
