import * as vscode from 'vscode';
import { relative } from 'node:path';
import { Cancelled, UserError, gitPath } from '../git/client';
import { contextFor, ensureOpen, type Context, report } from '../git/repositories';
import type { HistoryPanels } from '../history/panel';
import { attributionHover, matchesDocument, CommitMessages, actions, type BlameAction } from './hover';
import { type Attribution, type LineRange, blame, label, requiredRanges } from './model';

type Cache = { file: string; version: number; head?: string; ctx: Context; ranges: LineRange[]; lines: Map<number, Attribution> };
type Watch = {
  whole: boolean; cache?: Cache; timer?: NodeJS.Timeout; task?: AbortController;
  repository?: vscode.Disposable;
  messages?: CommitMessages;
};

function current(editor: vscode.TextEditor | undefined): vscode.TextEditor {
  if (!editor || editor.document.uri.scheme !== 'file') throw new UserError('请先打开工作树中的文本文件。');
  return editor;
}

function staged(ctx: Context, file: vscode.Uri): boolean {
  const changes: readonly { uri: vscode.Uri; originalUri?: vscode.Uri; renameUri?: vscode.Uri }[] = ctx.repo.state.indexChanges;
  return changes.some(change => [change.uri, change.originalUri, change.renameUri]
    .some(uri => uri && relative(file.fsPath, uri.fsPath) === ''));
}

export class BlameController implements vscode.Disposable {
  private readonly wholeFiles = new Set<vscode.TextDocument>();
  private readonly watchers = new Map<vscode.TextEditor, Watch>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly inline = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 3ch', fontStyle: 'italic' },
  });
  private readonly all = vscode.window.createTextEditorDecorationType({
    before: {
      color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 2ch 0 0',
      backgroundColor: new vscode.ThemeColor('editor.inactiveSelectionBackground'), width: '34ch',
    },
  });
  private lineOverride?: boolean;

  constructor(private readonly panels: HistoryPanels) {
    this.subscriptions.push(this.inline, this.all,
      vscode.window.onDidChangeVisibleTextEditors(() => this.sync()),
      vscode.window.onDidChangeActiveTextEditor(() => this.sync()),
      vscode.window.onDidChangeTextEditorSelection(event => {
        const watch = this.watchers.get(event.textEditor);
        if (watch && !watch.whole) this.schedule(event.textEditor, watch, 60);
      }),
      vscode.window.onDidChangeTextEditorVisibleRanges(event => {
        const watch = this.watchers.get(event.textEditor);
        if (watch?.whole && event.textEditor.document.lineCount > 3000) this.schedule(event.textEditor, watch, 90);
      }),
      vscode.workspace.onDidCloseTextDocument(doc => {
        this.wholeFiles.delete(doc);
        for (const [editor, watch] of this.watchers) {
          if (editor.document === doc) this.remove(editor, watch);
        }
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (!event.contentChanges.length) return;
        for (const [editor, watch] of this.watchers) {
          if (event.document === editor.document) this.invalidate(editor, watch);
        }
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('gitlume.blame.currentLine')) {
          this.lineOverride = undefined;
          this.sync();
        }
      }),
      vscode.languages.registerHoverProvider({ scheme: 'file' }, {
        provideHover: (doc, position, token) => this.hover(doc, position.line, token),
      }),
      vscode.commands.registerCommand('gitlume.blameLink', async (handle, version, line, id, action) => {
        try {
          const editor = this.editors().find(e => matchesDocument(e.document, handle) && this.watchers.has(e));
          if (!editor || editor.document.version !== version || !Number.isInteger(line) ||
              line < 0 || line >= editor.document.lineCount || typeof id !== 'string' || !id || !actions.includes(action)) {
            throw new UserError('归属链接已过期，请重新悬停后操作。');
          }
          await this.act(editor, line, action, id);
        } catch (error) { report(error); }
      }),
    );
    this.sync();
  }

  private enabled(): boolean {
    return this.lineOverride ?? vscode.workspace.getConfiguration('gitlume').get('blame.currentLine', false);
  }

  private watch(editor: vscode.TextEditor): Watch {
    const state = this.watchers.get(editor) ?? { whole: false };
    this.watchers.set(editor, state);
    return state;
  }

  toggleLine(): void {
    this.lineOverride = !this.enabled();
    this.sync();
    vscode.window.setStatusBarMessage(this.lineOverride ? 'GitLume · 当前行归属已开启' : 'GitLume · 当前行归属已关闭', 2500);
  }

  private editors(): vscode.TextEditor[] {
    const active = vscode.window.activeTextEditor;
    const others = vscode.window.visibleTextEditors.filter(e => e !== active);
    return active ? [active, ...others] : others;
  }

  async toggleFile(): Promise<void> {
    const editor = current(vscode.window.activeTextEditor);
    const doc = editor.document;
    if (this.wholeFiles.delete(doc)) {
      this.sync();
      return;
    }
    this.wholeFiles.add(doc);
    this.sync();
    try {
      await this.render(editor, this.watch(editor));
    } catch (error) {
      if (!(error instanceof Cancelled)) {
        this.wholeFiles.delete(doc);
        this.sync();
      }
      throw error;
    }
  }

  async locate(graph: boolean): Promise<void> {
    const editor = current(vscode.window.activeTextEditor);
    await this.act(editor, editor.selection.active.line, graph ? 'graph' : 'history');
  }

  private async act(editor: vscode.TextEditor, line: number, action: BlameAction, expected?: string): Promise<void> {
    const watch = this.watch(editor);
    const expired = () => new UserError('此行的代码归属已改变，请重新核对后操作。');
    try {
      const data = await this.read(editor, watch, line);
      const value = data.lines.get(line);
      const verify = () => {
        ensureOpen(data.ctx);
        if (watch.cache !== data || this.watchers.get(editor) !== watch || data.version !== editor.document.version ||
            data.head !== data.ctx.repo.state.HEAD?.commit || (expected && value?.id !== expected)) throw expired();
      };
      verify();
      if (!value?.id) throw new UserError('此行尚未提交，没有可定位的提交记录。');
      switch (action) {
        case 'history':
          this.panels.open(data.ctx, { directory: false, path: data.file }, value.id);
          break;
        case 'detail':
        case 'graph':
          this.panels.open(data.ctx, undefined, value.id);
          break;
        case 'copy':
          await vscode.env.clipboard.writeText(value.id);
          vscode.window.setStatusBarMessage('GitLume · 已复制提交 ID', 2500);
          break;
        case 'diff':
          await this.panels.diff(data.ctx, value.id, value.file ?? data.file, verify);
          break;
      }
    } catch (error) {
      if (error instanceof Cancelled) throw expired();
      throw error;
    } finally {
      this.sync();
    }
  }

  private async hover(doc: vscode.TextDocument, line: number, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
    for (const editor of this.editors()) {
      if (editor.document !== doc) continue;
      const watch = this.watchers.get(editor);
      if (!watch || (!watch.whole && line !== editor.selection.active.line)) continue;
      const data = watch.cache;
      const value = data?.lines.get(line);
      if (!data || !value || data.version !== doc.version || data.head !== data.ctx.repo.state.HEAD?.commit) continue;
      let message = value.subject;
      if (value.id) {
        watch.messages ??= new CommitMessages();
        try { message = await watch.messages.read(data.ctx.git, value.id); }
        catch { message += '\n\n无法读取完整提交说明，已显示摘要。'; }
      }
      if (token.isCancellationRequested || this.watchers.get(editor)?.cache !== data || data.version !== doc.version) return;
      return attributionHover(doc, line, value, message);
    }
  }

  private clear(editor: vscode.TextEditor): void {
    editor.setDecorations(this.inline, []);
    editor.setDecorations(this.all, []);
  }

  private invalidate(editor: vscode.TextEditor, watch: Watch): void {
    watch.cache = undefined;
    this.clear(editor);
    this.schedule(editor, watch, 280);
  }

  private remove(editor: vscode.TextEditor, watch: Watch): void {
    clearTimeout(watch.timer);
    watch.task?.abort();
    watch.repository?.dispose();
    this.watchers.delete(editor);
    if (vscode.window.visibleTextEditors.includes(editor)) this.clear(editor);
  }

  private sync(): void {
    const visible = vscode.window.visibleTextEditors;
    const active = vscode.window.activeTextEditor;
    for (const [editor, watch] of this.watchers) {
      if (!visible.includes(editor) || watch.whole !== this.wholeFiles.has(editor.document) ||
          (!watch.whole && !(this.enabled() && editor === active))) this.remove(editor, watch);
    }
    for (const editor of visible) {
      if (editor.document.uri.scheme !== 'file') continue;
      const whole = this.wholeFiles.has(editor.document);
      if (!whole && !(this.enabled() && editor === active)) continue;
      const previous = this.watchers.get(editor);
      const watch = this.watch(editor);
      watch.whole = whole;
      if (!previous || !whole) this.schedule(editor, watch, 60);
    }
  }

  private schedule(editor: vscode.TextEditor, watch: Watch, delay: number): void {
    clearTimeout(watch.timer);
    watch.task?.abort();
    watch.timer = setTimeout(() => {
      void this.render(editor, watch).catch(error => {
        if (!(error instanceof Cancelled) && watch.whole) report(error);
      });
    }, delay);
  }

  private async read(editor: vscode.TextEditor, watch: Watch, line?: number): Promise<Cache> {
    clearTimeout(watch.timer);
    const doc = editor.document;
    const version = doc.version;
    const cursor = line ?? editor.selection.active.line;
    const visible = editor.visibleRanges.map(r => ({ start: r.start.line, end: r.end.line }));
    const whole = watch.whole && line === undefined;
    const cached = watch.cache;
    const needed = whole && visible.length ? visible : [{ start: cursor, end: cursor }];
    if (cached && cached.version === version && cached.head === cached.ctx.repo.state.HEAD?.commit &&
        needed.every(part => cached.ranges.some(range => range.start <= part.start && range.end >= part.end))) return cached;
    const ranges = requiredRanges(doc.lineCount, needed);
    watch.task?.abort();
    const task = watch.task = new AbortController();
    const ctx = await contextFor(doc.uri);
    if (task.signal.aborted || version !== doc.version) throw new Cancelled();
    const file = gitPath(ctx.git.root, doc.uri.fsPath);
    const head = ctx.repo.state.HEAD?.commit;
    // The Git API reports paths but not index blob IDs. A staged file may be
    // re-staged without changing its status, or disappear from the index list.
    const wasStaged = staged(ctx, doc.uri);
    watch.repository?.dispose();
    watch.repository = ctx.repo.state.onDidChange(() => {
      if (head !== ctx.repo.state.HEAD?.commit || wasStaged || staged(ctx, doc.uri)) this.invalidate(editor, watch);
    });
    const lines = await blame(ctx.git, file, doc.getText(), ranges, task.signal);
    if (task.signal.aborted || version !== doc.version || head !== ctx.repo.state.HEAD?.commit) throw new Cancelled();
    return watch.cache = { ctx, file, ranges, version, head, lines };
  }

  private async render(editor: vscode.TextEditor, watch: Watch): Promise<void> {
    const data = await this.read(editor, watch);
    if (data !== watch.cache || data.version !== editor.document.version || watch !== this.watchers.get(editor)) return;
    const options: vscode.DecorationOptions[] = [];
    const add = (value: Attribution, line: number) => {
      const range = editor.document.lineAt(line).range;
      options.push({ range, renderOptions: { [watch.whole ? 'before' : 'after']: { contentText: label(value, watch.whole) } } });
    };
    if (watch.whole) data.lines.forEach(add);
    else {
      const line = editor.selection.active.line;
      const value = data.lines.get(line);
      if (value) add(value, line);
    }
    editor.setDecorations(watch.whole ? this.all : this.inline, options);
  }

  dispose(): void {
    for (const [editor, watch] of this.watchers) this.remove(editor, watch);
    this.wholeFiles.clear();
    this.subscriptions.forEach(sub => sub.dispose());
  }
}
