import * as vscode from 'vscode';
import { relative } from 'node:path';
import { Cancelled, UserError, gitPath } from '../git/client';
import { contextFor, type Context, report } from '../git/repositories';
import type { HistoryPanels } from '../history/panel';
import { type Attribution, type LineRange, blame, label, requiredRanges } from './model';

type Cache = { file: string; version: number; head?: string; ctx: Context; ranges: LineRange[]; lines: Map<number, Attribution> };
type Watch = {
  whole: boolean; cache?: Cache; timer?: NodeJS.Timeout; task?: AbortController;
  repository?: vscode.Disposable;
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
        provideHover: (document, position) => this.hover(document, position),
      }),
      vscode.commands.registerCommand('gitlume.blameLink', (uri, version, line, id, graph) => {
        const editor = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri);
        const cached = editor && this.watchers.get(editor)?.cache;
        if (!editor || !cached || !id || editor.document.version !== version || cached.lines.get(line)?.id !== id) return;
        try { this.open(cached, id, graph === true); } catch (error) { report(error); }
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

  async toggleFile(): Promise<void> {
    const editor = current(vscode.window.activeTextEditor);
    const watch = this.watch(editor);
    watch.whole = !watch.whole;
    this.clear(editor);
    if (watch.whole) {
      try {
        await this.render(editor, watch);
      } catch (error) {
        if (!(error instanceof Cancelled)) {
          watch.whole = false;
          this.sync();
        }
        throw error;
      }
    } else this.sync();
  }

  async locate(graph: boolean): Promise<void> {
    const editor = current(vscode.window.activeTextEditor);
    const watch = this.watch(editor);
    const index = editor.selection.active.line;
    try {
      const data = await this.read(editor, watch, true);
      const value = data.lines.get(index);
      if (!value?.id) throw new UserError('此行尚未提交，没有可定位的提交记录。');
      this.open(data, value.id, graph);
    } finally {
      this.sync();
    }
  }

  private open(cache: Cache, id: string, graph: boolean): void {
    this.panels.open(cache.ctx, graph ? undefined : { directory: false, path: cache.file }, id,
      graph ? cache.file : undefined);
  }

  private hover(document: vscode.TextDocument, pos: vscode.Position): vscode.Hover | undefined {
    const editor = vscode.window.visibleTextEditors.find(e => e.document === document && this.watchers.has(e));
    if (!editor) return;
    const watch = this.watchers.get(editor)!;
    if (!watch.whole && pos.line !== editor.selection.active.line) return;
    const data = watch.cache;
    if (!data || data.version !== document.version) return;
    const value = data.lines.get(pos.line);
    if (!value) return;
    const md = new vscode.MarkdownString();
    md.appendText(value.subject);
    if (value.id) {
      md.isTrusted = { enabledCommands: ['gitlume.blameLink'] };
      md.appendMarkdown('\n\n');
      md.appendText(`${value.author} · ${new Date(value.time ?? 0).toLocaleString()}`);
      const link = (graph: boolean) => 'command:gitlume.blameLink?' + encodeURIComponent(
        JSON.stringify([document.uri.toString(), document.version, pos.line, value.id, graph]));
      md.appendMarkdown(`\n\n[${value.id.slice(0, 10)} · 查看提交](${link(false)})　[在提交图中定位](${link(true)})`);
    }
    return new vscode.Hover(md, document.lineAt(pos.line).range);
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
      if (!visible.includes(editor) || (!watch.whole && !(this.enabled() && editor === active))) this.remove(editor, watch);
    }
    if (this.enabled() && active?.document.uri.scheme === 'file') {
      const watch = this.watch(active);
      if (!watch.whole) this.schedule(active, watch, 60);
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

  private async read(editor: vscode.TextEditor, watch: Watch, single = false): Promise<Cache> {
    clearTimeout(watch.timer);
    const doc = editor.document;
    const version = doc.version;
    const cursor = editor.selection.active.line;
    const visible = editor.visibleRanges.map(r => ({ start: r.start.line, end: r.end.line }));
    const whole = watch.whole && !single;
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
    this.subscriptions.forEach(sub => sub.dispose());
  }
}
