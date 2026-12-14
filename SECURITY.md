# Security

## Reporting a vulnerability

Please report it privately, through
[GitHub private vulnerability reporting](https://github.com/fabriziosalmi/git-infra/security/advisories/new).
If that page is not available, open an issue that only asks for a private contact, without details.
Include the version (`git-infra --version`), what an attacker can do, and the steps to reproduce
it. Do not attach your real registry: a small made-up one is enough.

Fixes are made on the latest version.

## Threat model

git-infra runs on the machine of one person, with the permissions of that person.

**The registry is sensitive.** `registry.yaml` and `registry.cache.yaml` describe your
infrastructure: machines, addresses, how to reach them, where the secrets are kept, local paths. They
must not contain the secrets themselves, but the tool cannot check what you write in a free-text field.
They are plain files: new ones are readable and writable only by your user, and existing ones keep the
permissions they have. This repo excludes them in `.gitignore`. Any MCP client you connect can read
them, and so can the model behind it.

**The registry is also an input.** It contains commands that a person or an assistant may run later.
The tool never runs them, but whoever can write to the registry can propose a command to its readers.

**Credentials in git remotes are removed.** The scan reads `.git/config`. User, password, query and
fragment are stripped from http(s) URLs, and the password from ssh ones, before the URL is stored or
returned; also when git has quoted the value, and behind a remote helper (`gcrypt::https://...`). Of
`ext::` only the helper is kept. Registries written by older versions are cleaned when they are loaded.
A secret in the path of a URL, or used as an ssh user name, cannot be told from the address and stays.

**Scanned repos are untrusted.** The scan lists file names and reads `.git/config`, `Makefile`,
`package.json` and the GitLab pipeline: only regular files of at most 1 MB, and, except for
`.git/config`, only inside the repo. It runs nothing from them. Control characters in names are escaped
before they reach the terminal. The names themselves are returned as they are to an assistant, which
must read them as data.

**The HTTP API is local.** `git-infra serve` listens on `127.0.0.1` only, and no option changes that.

- With `GIT_INFRA_TOKEN` set, every request needs `Authorization: Bearer <token>`, compared in constant
  time. Use a long random ASCII value.
- Without it there is no authentication: any local program can read and write the registry.
- With or without it, a request is refused with 403 if its `Host` is not this server, if its `Origin` is
  another site, or if its `Sec-Fetch-Site` says that another site started it. This keeps out the web
  pages open in a browser on the same machine. A browser too old to send `Sec-Fetch-Site` can still
  make a page load an address, as an image for example, but not read the answer or write.
- A body over 1 MB is refused.
- Traffic is plain HTTP. Do not forward the port or put it behind a public proxy.

**The MCP server** talks over stdio to the process that started it, and opens no port.

**The VS Code extension** is off in an untrusted workspace, and a workspace cannot set the path of the
registry or the root.

**External programs.** The only one that is started is `gh`, by `git-infra scope --github USER`, with
the credentials `gh` already has. git-infra never asks for credentials.

## In scope

Reading or writing the registry through the API despite a token, credentials that reach the registry or
an output, execution of code from the content of a scanned repo or of the registry, writes outside the
registry and its cache.
