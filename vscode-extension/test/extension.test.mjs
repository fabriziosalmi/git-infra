import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The real bundle, on the part of the vscode API it uses. It runs outside VS Code: what VS
// Code itself enforces, such as the scope of a setting, is checked in the manifest.
const require = createRequire(import.meta.url);
const Module = require('node:module');
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const bundle = new URL('../out/extension.js', import.meta.url).pathname;

function start(registryText) {
  const root = mkdtempSync(join(tmpdir(), 'git-infra-ext-'));
  mkdirSync(join(root, 'app', '.git'), { recursive: true });
  const registryPath = join(root, 'registry.yaml');
  writeFileSync(registryPath, registryText(root));
  const none = { dispose() {} };
  const seen = { bar: { show() {}, hide() {} }, commands: {}, panels: {}, clipboard: undefined, changed: undefined };
  const on = () => none;
  class Item { constructor(label) { this.label = label; } }
  class Value { constructor(value) { this.value = value; } }
  const vscode = {
    EventEmitter: class { event = on; fire() {} }, TreeItem: Item, ThemeIcon: Value, ThemeColor: Value, MarkdownString: Value,
    TreeItemCollapsibleState: {}, StatusBarAlignment: {}, ProgressLocation: {}, Uri: { file: (fsPath) => ({ fsPath }) },
    env: { clipboard: { writeText: async (s) => { seen.clipboard = s; } } },
    commands: { registerCommand: (name, f) => { seen.commands[name] = f; return none; } },
    window: {
      createStatusBarItem: () => seen.bar, registerTreeDataProvider: (name, p) => { seen.panels[name] = p; return none; },
      onDidChangeActiveTextEditor: on, showInformationMessage: async () => undefined, showWarningMessage: async () => undefined,
    },
    workspace: {
      getConfiguration: () => ({ get: (k, d) => ({ registryPath, root })[k] ?? d }), workspaceFolders: [{ uri: { fsPath: join(root, 'app') } }],
      getWorkspaceFolder: () => undefined, onDidChangeConfiguration: on,
      createFileSystemWatcher: () => ({ ...none, onDidChange: (f) => { seen.changed = f; }, onDidCreate: on, onDidDelete: on }),
    },
  };
  const load = Module._load;
  Module._load = (name, ...rest) => (name === 'vscode' ? vscode : load(name, ...rest));
  try {
    delete require.cache[bundle];
    require(bundle).activate({ subscriptions: [] });
  } finally { Module._load = load; }
  return { ...seen, seen, registryPath };
}

const good = (root) => `version: 1\nroot: ${root}\nrepos:\n  app:\n    status: 1\n    ci: { provider: none }\n    envs: [{ name: lab, target: lxc, access: ssh lab, test: make e2e }]\n`;

test('the panel and the status bar show the open repo, and the test command is copied', async () => {
  const { bar, commands, panels, seen } = start(good);
  assert.match(bar.text, /infra 1/);
  assert.equal(panels['gitInfra.current'].getChildren()[0].label, 'app');
  assert.equal(panels['gitInfra.all'].getChildren()[0].label, 'Infra defined (1)');
  await commands['gitInfra.copyTest']();
  assert.equal(seen.clipboard, 'make e2e');
});

test('a placeholder is not offered as the test command', async () => {
  const { commands, seen } = start((root) => good(root).replace('envs: [', 'envs: [{ name: first, target: x, access: y, test: TODO }, '));
  await commands['gitInfra.copyTest']();
  assert.equal(seen.clipboard, 'make e2e');
  seen.clipboard = undefined;
  await commands['gitInfra.copyTest']('app', 0);
  assert.equal(seen.clipboard, undefined);
});

test('every package in the bundle has its licence in the notices', () => {
  const { dependencies } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const notices = readFileSync(new URL('../THIRD-PARTY-NOTICES.md', import.meta.url), 'utf8');
  // The MCP server is the other dependency, and the panel does not load it.
  assert.deepEqual(Object.keys(dependencies).sort(), ['@modelcontextprotocol/sdk', 'yaml']);
  assert.doesNotMatch(readFileSync(bundle, 'utf8'), /modelcontextprotocol/);
  assert.ok(notices.includes(readFileSync(new URL('../../node_modules/yaml/LICENSE', import.meta.url), 'utf8').trim()));
});

test('a registry that cannot be read does not stop the extension, which recovers when it is corrected', () => {
  const { bar, panels, seen, registryPath } = start(() => 'repos: [1\n');
  assert.match(bar.text, /error/);
  for (const p of Object.values(panels)) assert.match(p.getChildren()[0].label, /cannot be read/);
  writeFileSync(registryPath, good(join(registryPath, '..')));
  seen.changed();
  assert.match(bar.text, /infra 1/);
  assert.equal(panels['gitInfra.current'].getChildren()[0].label, 'app');
});

test('a workspace cannot choose the registry, and an untrusted one does not run the extension', () => {
  const settings = manifest.contributes.configuration.properties;
  for (const k of ['gitInfra.registryPath', 'gitInfra.root']) assert.equal(settings[k].scope, 'machine', k);
  assert.equal(manifest.capabilities.untrustedWorkspaces.supported, false);
});

test('the version is the one of the core', () => {
  assert.equal(manifest.version, JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version);
});
