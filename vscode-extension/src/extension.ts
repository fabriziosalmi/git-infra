import * as vscode from 'vscode';
import * as core from '../../src/core';
import { isTestCommand, type PendingQuestion } from '../../src/questions';

type RepoView = ReturnType<typeof core.list>[number];

function applyConfig(): void {
  const cfg = vscode.workspace.getConfiguration('gitInfra');
  core.setRegistryPath(cfg.get<string>('registryPath') || undefined);
  const root = cfg.get<string>('root');
  if (root) process.env.GIT_INFRA_ROOT = root;
}

/**
 * A registry that cannot be read (a typo left by an edit by hand) must not take the panel
 * down with it: the panel says what is wrong, and is back as soon as the file is corrected.
 */
function readable<T>(read: () => T): { value: T } | { error: string } {
  try {
    applyConfig();
    return { value: read() };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

function brokenRegistry(message: string): Node[] {
  const n = new Node('The registry cannot be read: click to open it');
  n.description = message.split('\n')[0];
  n.tooltip = message;
  n.iconPath = new vscode.ThemeIcon('error');
  n.command = { command: 'gitInfra.openRegistry', title: 'open' };
  return [n];
}

function currentHint(): string | undefined {
  const doc = vscode.window.activeTextEditor?.document;
  if (doc && doc.uri.scheme === 'file') {
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    if (folder) return folder.uri.fsPath;
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function statusLabel(v: { status: number; candidate: boolean; judged_no_env?: boolean; decommissioned?: unknown }): string {
  if (v.decommissioned) return 'decommissioned';
  if (v.status === 1) return '1 · infra defined';
  if (v.candidate) return '0 · to be confirmed';
  // Judged and still at 0: it is an answer, and the panel must not make it look like
  // something to do.
  if (v.judged_no_env) return '0 · no place to test it';
  return '0 · no infra';
}

function statusIcon(v: { status: number; candidate: boolean; judged_no_env?: boolean; decommissioned?: unknown }): vscode.ThemeIcon {
  if (v.decommissioned) return new vscode.ThemeIcon('archive');
  if (v.status === 1) return new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed'));
  if (v.candidate) return new vscode.ThemeIcon('question', new vscode.ThemeColor('editorWarning.foreground'));
  return new vscode.ThemeIcon('circle-outline');
}

class Node extends vscode.TreeItem {
  children?: Node[];
  repoName?: string;
  constructor(label: string, collapsible = vscode.TreeItemCollapsibleState.None) {
    super(label, collapsible);
  }
}

const emitters: vscode.EventEmitter<void>[] = [];
function refreshAll(): void {
  for (const e of emitters) e.fire();
}

/** The panel for the repo currently open in the window. */
class CurrentProvider implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event as vscode.Event<undefined>;
  constructor() { emitters.push(this.emitter); }

  getTreeItem(n: Node): vscode.TreeItem { return n; }

  getChildren(n?: Node): Node[] {
    if (n) return n.children ?? [];
    const read = readable(() => core.show(currentHint()));
    if ('error' in read) return brokenRegistry(read.error);
    const v = read.value;
    if (!v) {
      const empty = new Node('Repo not in the registry: run the scan');
      empty.iconPath = new vscode.ThemeIcon('search');
      empty.command = { command: 'gitInfra.scan', title: 'scan' };
      return [empty];
    }
    const head = new Node(v.name, vscode.TreeItemCollapsibleState.Expanded);
    head.description = statusLabel(v);
    head.iconPath = statusIcon(v);
    head.contextValue = 'repo';
    head.repoName = v.name;
    head.children = [];

    if (v.decommissioned) {
      const d = new Node('Repo decommissioned');
      d.description = [v.decommissioned.note, v.decommissioned.archive].filter(Boolean).join(' · ');
      d.iconPath = new vscode.ThemeIcon('archive');
      d.tooltip = 'It must not be tested or released. Use "reactivate" if this is a mistake.';
      head.children.push(d);
      const undo = new Node('reactivate');
      undo.iconPath = new vscode.ThemeIcon('debug-restart');
      undo.command = { command: 'gitInfra.decommission', title: 'reactivate', arguments: [v.name, true] };
      head.children.push(undo);
      return [head];
    }
    if (v.missing.length) {
      const todo = new Node(`Missing answers: ${v.missing.length}. Click to answer`);
      todo.description = v.missing.join(', ');
      todo.iconPath = new vscode.ThemeIcon('comment-discussion');
      todo.command = { command: 'gitInfra.ask', title: 'ask', arguments: [v.name] };
      head.children.push(todo);
    }

    const group = (title: string, icon: string, rows: Array<[string, unknown]>): void => {
      const filled = rows.filter(([, val]) => val !== undefined && val !== '' && !(Array.isArray(val) && val.length === 0));
      if (!filled.length) return;
      const g = new Node(title, vscode.TreeItemCollapsibleState.Expanded);
      g.iconPath = new vscode.ThemeIcon(icon);
      g.children = filled.map(([k, val]) => {
        const item = new Node(k);
        item.description = Array.isArray(val) ? val.join(', ') : String(val);
        item.tooltip = item.description;
        item.contextValue = 'field';
        item.repoName = v.name;
        return item;
      });
      head.children!.push(g);
    };

    group('CI', 'rocket', [
      ['provider', v.ci?.provider], ['file', v.ci?.file], ['runner', v.ci?.runner],
      ['pipeline', v.ci?.pipeline_url], ['deploy', v.ci?.deploy_stage],
      ['variables', v.ci?.variables_where], ['registry', v.ci?.registry],
    ]);
    for (const [i, e] of (v.envs ?? []).entries()) {
      const g = new Node(`Environment: ${e.name}`, vscode.TreeItemCollapsibleState.Expanded);
      g.iconPath = isTestCommand(e.test)
        ? new vscode.ThemeIcon('beaker', new vscode.ThemeColor('testing.iconPassed'))
        : new vscode.ThemeIcon('warning', new vscode.ThemeColor('editorWarning.foreground'));
      g.description = e.target ?? 'to be described';
      g.children = ([
        ['test', e.test], ['target', e.target], ['access', e.access],
        ['arch', e.arch], ['stack', e.tech], ['push', e.push],
        ['goes out via', e.egress_proxy && `${e.egress_proxy}${e.egress_via ? ` (${e.egress_via})` : ''}`],
      ] as Array<[string, string | undefined]>)
        .filter(([, val]) => val)
        .map(([k, val]) => {
          const item = new Node(k);
          item.description = val;
          item.tooltip = val;
          item.contextValue = 'field';
          item.repoName = v.name;
          if (k === 'test') {
            item.iconPath = new vscode.ThemeIcon('play');
            item.command = { command: 'gitInfra.copyTest', title: 'copy', arguments: [v.name, i] };
            item.tooltip = `Click to copy: ${val}`;
          }
          return item;
        });
      head.children!.push(g);
    }
    const addEnv = new Node('+ add an environment');
    addEnv.iconPath = new vscode.ThemeIcon('add');
    addEnv.command = { command: 'gitInfra.addEnv', title: 'add', arguments: [v.name] };
    head.children!.push(addEnv);
    group('Other', 'key', [['secrets', v.secrets], ['runbook', v.runbook], ['notes', v.notes]]);

    if (v.detected?.length) {
      const ev = new Node(`Evidence on the disk (${v.detected.length})`, vscode.TreeItemCollapsibleState.Collapsed);
      ev.iconPath = new vscode.ThemeIcon('file-code');
      ev.children = v.detected.map((e) => {
        const item = new Node(e.file);
        item.description = e.kind;
        if (v.path) {
          const uri = vscode.Uri.file(`${v.path}/${e.file}`);
          item.resourceUri = uri;
          item.command = { command: 'vscode.open', title: 'open', arguments: [uri] };
        }
        return item;
      });
      head.children.push(ev);
    }
    return [head];
  }
}

/** The panel listing every repo, grouped by status. */
class AllProvider implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event as vscode.Event<undefined>;
  constructor() { emitters.push(this.emitter); }

  getTreeItem(n: Node): vscode.TreeItem { return n; }

  getChildren(n?: Node): Node[] {
    if (n) return n.children ?? [];
    const read = readable(() => ({ all: core.list(), retired: core.list({ decommissioned: true }) }));
    if ('error' in read) return brokenRegistry(read.error);
    const { all, retired } = read.value;
    const mk = (title: string, icon: string, items: RepoView[], expanded: boolean): Node => {
      const g = new Node(`${title} (${items.length})`, items.length ? (expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None);
      g.iconPath = new vscode.ThemeIcon(icon);
      g.children = items.map((v) => {
        const item = new Node(v.name);
        const envs = (v.envs ?? []).map((e) => e.name).join('/');
        item.description = [envs && `env: ${envs}`, v.ci?.provider, (v.kinds ?? []).slice(0, 2).join('+')].filter(Boolean).join(' · ');
        item.tooltip = new vscode.MarkdownString(`**${v.name}**: ${statusLabel(v)}\n\n${(v.kinds ?? []).join(', ') || 'no evidence'}`);
        item.iconPath = statusIcon(v);
        item.contextValue = v.decommissioned ? 'repoDecommissioned' : 'repo';
        item.repoName = v.name;
        if (v.path) item.resourceUri = vscode.Uri.file(v.path);
        item.command = { command: 'gitInfra.showRepo', title: 'details', arguments: [v.name] };
        return item;
      });
      return g;
    };
    return [
      mk('Infra defined', 'pass-filled', all.filter((v) => v.status === 1), true),
      mk('To be confirmed', 'question', all.filter((v) => v.candidate), true),
      mk('No place to test them', 'beaker-stop', all.filter((v) => v.judged_no_env), false),
      mk('No infra', 'circle-outline', all.filter((v) => v.status === 0 && !v.candidate && !v.judged_no_env), false),
      mk('Decommissioned', 'archive', retired, false),
    ];
  }
}

async function askQuestion(repo: string, q: PendingQuestion): Promise<{ value?: string; skip?: boolean; stop?: boolean }> {
  if (q.kind === 'enum' && q.choices?.length) {
    const items: vscode.QuickPickItem[] = [
      ...q.choices.map((c) => ({ label: c, description: c === q.suggestion ? 'suggested by the scan' : undefined })),
      { label: 'Other...', description: 'type it' },
      { label: 'Skip', description: 'do not ask me again' },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: `${repo}: ${q.label}`, placeHolder: q.hint ?? q.research });
    if (!pick) return { stop: true };
    if (pick.label === 'Skip') return { skip: true };
    if (pick.label !== 'Other...') return { value: pick.label };
  }
  const value = await vscode.window.showInputBox({
    title: `${repo}: ${q.label}`,
    prompt: [q.hint, q.research && `· where to look: ${q.research}`].filter(Boolean).join('  '),
    value: q.suggestion ?? '',
    placeHolder: 'empty = skip this question',
    ignoreFocusOut: true,
  });
  if (value === undefined) return { stop: true };
  if (value.trim() === '') return { skip: true };
  return { value: value.trim() };
}

async function runInterview(repoArg?: string): Promise<void> {
  applyConfig();
  const state = core.interview(repoArg ?? currentHint());
  if (!state) {
    void vscode.window.showWarningMessage('Repo not found in the registry. Run "Git Infra: scan the repos" first.');
    return;
  }
  for (let i = 0; i < 40; i++) {
    const now = core.interview(state.name);
    const q = now?.pending[0];
    if (!q) break;
    const res = await askQuestion(state.name, q);
    if (res.stop) break;
    if (res.skip) core.answer(state.name, {}, [q.id], q.env);
    else if (res.value !== undefined) core.answer(state.name, { [q.id]: res.value }, [], q.env);
  }
  refreshAll();
  const v = core.show(state.name);
  if (v) {
    void vscode.window.showInformationMessage(
      v.status === 1 ? `${v.name}: infra defined (status 1).` : `${v.name}: status 0, missing: ${v.missing.join(', ') || 'a confirmation'}.`,
    );
  }
}

export function activate(context: vscode.ExtensionContext): void {
  applyConfig();
  const current = new CurrentProvider();
  const all = new AllProvider();
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  bar.command = 'gitInfra.ask';
  bar.name = 'Git Infra';

  const updateBar = (): void => {
    const done = readable(showStatus);
    if (!('error' in done)) return;
    bar.text = '$(error) infra';
    bar.tooltip = `The registry cannot be read: ${done.error}`;
    bar.show();
  };
  const showStatus = (): void => {
    if (!vscode.workspace.getConfiguration('gitInfra').get<boolean>('statusBar', true)) { bar.hide(); return; }
    const hint = currentHint();
    const v = core.show(hint);
    if (!v) { bar.text = '$(question) infra ?'; bar.tooltip = 'Repo not in the registry'; bar.show(); return; }
    const t = core.whereToTest(hint);
    bar.text = v.status === 1 ? '$(beaker) infra 1' : v.candidate ? '$(question) infra 0?' : '$(circle-outline) infra 0';
    const s = core.summary();
    bar.tooltip = new vscode.MarkdownString(
      `**${v.name}**: ${statusLabel(v)}\n\n**Where to test it before releasing**\n\n${t ? t.answer.replace(/\n/g, '\n\n') : '-'}` +
      `${v.missing.length ? `\n\nmissing: ${v.missing.join(', ')}` : ''}` +
      `${s.reader_is_older ? `\n\nWarning: this panel is version ${s.version}, the registry was written by ${s.written_by}. Rebuild the VSIX before you answer.` : ''}` +
      `\n\n_git-infra ${s.version}_`,
    );
    bar.show();
  };

  let debounce: NodeJS.Timeout | undefined;
  const refresh = (): void => { applyConfig(); refreshAll(); updateBar(); };

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('gitInfra.current', current),
    vscode.window.registerTreeDataProvider('gitInfra.all', all),
    bar,
    vscode.commands.registerCommand('gitInfra.refresh', refresh),
    vscode.commands.registerCommand('gitInfra.ask', (arg?: Node | string) => {
      const name = typeof arg === 'string' ? arg : arg?.repoName;
      return runInterview(name);
    }),
    vscode.commands.registerCommand('gitInfra.scan', async () => {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Git Infra: scanning the repos...', cancellable: false },
        async (progress) => {
          applyConfig();
          await core.scan({
            onProgress: (done, total, name) => progress.report({ message: `${done}/${total}: ${name}` }),
          });
        },
      );
      refresh();
      const s = core.summary();
      void vscode.window.showInformationMessage(`Repos: ${s.total} · ${s.defined} defined · ${s.candidates} to be confirmed · ${s.judgedNoEnv} with no place to test them · ${s.empty} empty.`);
    }),
    vscode.commands.registerCommand('gitInfra.openRegistry', async () => {
      applyConfig();
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(core.registryPath()));
      await vscode.window.showTextDocument(doc);
    }),
    vscode.commands.registerCommand('gitInfra.clear', async (arg?: Node | string) => {
      const name = typeof arg === 'string' ? arg : arg?.repoName ?? core.show(currentHint())?.name;
      if (!name) return;
      const ok = await vscode.window.showWarningMessage(`Delete the answers of ${name} and go back to status 0?`, { modal: true }, 'Yes');
      if (ok !== 'Yes') return;
      core.clear(name);
      refresh();
    }),
    vscode.commands.registerCommand('gitInfra.editField', async (arg?: Node | string) => {
      applyConfig();
      const name = typeof arg === 'string' ? arg : arg?.repoName ?? core.show(currentHint())?.name;
      if (!name) return;
      const pick = await vscode.window.showQuickPick(core.QUESTIONS.map((q) => ({ label: q.id, detail: q.label })), { title: `${name}: which field?` });
      if (!pick) return;
      const q = core.QUESTIONS.find((x) => x.id === pick.label)!;
      const res = await askQuestion(name, { ...q, suggestion: undefined });
      if (res.value !== undefined) core.answer(name, { [q.id]: res.value });
      refresh();
    }),
    vscode.commands.registerCommand('gitInfra.showRepo', async (arg?: Node | string) => {
      applyConfig();
      const name = typeof arg === 'string' ? arg : arg?.repoName;
      const w = core.where(name);
      if (!w) return;
      const actions = ['Answer the questions', 'Open the folder'];
      if (!w.status) actions.push('Mark as decommissioned');
      const detail = [
        w.headline,
        ...(w.envs ?? []).map((e) => `• ${e.name}: ${[e.target, e.access, e.arch].filter(Boolean).join(' · ')}${e.test ? ` → test: ${e.test}` : ' → no test command'}`),
        ...w.warnings.map((x) => `Warning: ${x}`),
      ].join('\n');
      const choice = await vscode.window.showInformationMessage(w.name, { modal: true, detail }, ...actions);
      if (choice === 'Answer the questions') await runInterview(w.name);
      else if (choice === 'Open the folder') {
        const v = core.show(w.name);
        if (v?.path) await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(v.path));
      } else if (choice === 'Mark as decommissioned') await vscode.commands.executeCommand('gitInfra.decommission', w.name);
    }),
    vscode.commands.registerCommand('gitInfra.decommission', async (arg?: Node | string, undo?: boolean) => {
      applyConfig();
      const name = typeof arg === 'string' ? arg : arg?.repoName ?? core.show(currentHint())?.name;
      if (!name) return;
      if (undo) { core.decommission(name, undefined, true); refresh(); return; }
      const note = await vscode.window.showInputBox({
        title: `${name}: mark as decommissioned`,
        prompt: 'Why is it decommissioned? (saved in the registry; empty is fine)',
        ignoreFocusOut: true,
      });
      if (note === undefined) return;
      core.decommission(name, note.trim() || undefined);
      refresh();
      void vscode.window.showInformationMessage(`${name}: decommissioned. It will no longer be asked about or proposed for a release.`);
    }),
    vscode.commands.registerCommand('gitInfra.addEnv', async (arg?: Node | string) => {
      applyConfig();
      const name = typeof arg === 'string' ? arg : arg?.repoName ?? core.show(currentHint())?.name;
      if (!name) return;
      const envName = await vscode.window.showInputBox({
        title: `${name}: new environment`,
        prompt: 'Name: dev, stage, prod, integration, lab, local-mac...',
        ignoreFocusOut: true,
      });
      if (!envName?.trim()) return;
      core.answer(name, { 'envs.add': envName.trim() });
      refreshAll();
      await runInterview(name);
    }),
    vscode.commands.registerCommand('gitInfra.copyTest', async (repo?: string, index?: number) => {
      applyConfig();
      const name = repo ?? core.show(currentHint())?.name;
      const t = core.whereToTest(name);
      if (!t) return;
      const chosen = index !== undefined ? t.targets[index] : t.targets.find((x) => isTestCommand(x.test));
      if (!isTestCommand(chosen?.test)) { void vscode.window.showWarningMessage('No test command declared for this environment.'); return; }
      await vscode.env.clipboard.writeText(chosen.test);
      void vscode.window.showInformationMessage(`Test command for "${chosen.env}" copied: ${chosen.test}`);
    }),
    vscode.commands.registerCommand('gitInfra.whereToTest', async () => {
      applyConfig();
      const t = core.whereToTest(currentHint());
      if (!t) { void vscode.window.showWarningMessage('Repo not in the registry.'); return; }
      void vscode.window.showInformationMessage(`${t.name}: ${t.answer.split('\n')[0]}`, 'Details').then((p) => {
        if (p) void vscode.commands.executeCommand('workbench.view.extension.gitInfra');
      });
    }),
    vscode.commands.registerCommand('gitInfra.copyPrompt', async (arg?: Node | string) => {
      applyConfig();
      const name = typeof arg === 'string' ? arg : arg?.repoName ?? core.show(currentHint())?.name;
      const w = core.where(name);
      if (!w) return;
      await vscode.env.clipboard.writeText(`${w.name} [status ${w.status}] ${w.headline}\n${JSON.stringify({ ci: w.ci, envs: w.envs, remotes: w.remotes, warnings: w.warnings }, null, 2)}`);
      void vscode.window.showInformationMessage('Infra summary copied.');
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      // Switching files fires often; the registry only matters per workspace folder.
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(updateBar, 150);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('gitInfra')) refresh(); }),
  );

  // The CLI and the MCP server write the same file: reflect their changes without a reload.
  let watcher: vscode.FileSystemWatcher | undefined;
  const rewatch = (): void => {
    watcher?.dispose();
    watcher = vscode.workspace.createFileSystemWatcher(core.registryPath());
    const onChange = (): void => { refreshAll(); updateBar(); };
    watcher.onDidChange(onChange);
    watcher.onDidCreate(onChange);
    watcher.onDidDelete(onChange);
    context.subscriptions.push(watcher);
  };
  rewatch();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('gitInfra.registryPath')) rewatch(); }),
  );

  updateBar();
}

export function deactivate(): void { /* nothing to tear down */ }
