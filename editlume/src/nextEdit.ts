import * as vscode from 'vscode';
import type { Runtime } from './contracts';
import { candidatesFor, Edit, editPrompt, parseEdit, recordEdit, wouldUndo } from './edits';

type Suggestion = {
  editor: vscode.TextEditor;
  document: vscode.TextDocument;
  version: number;
  origin: vscode.Position;
  range: vscode.Range;
  edit: Edit;
  ready: boolean;
};

export class NextEdit implements vscode.Disposable {
  private readonly listeners: vscode.Disposable[];
  private readonly status = vscode.window.createStatusBarItem('editlume.nextEdit', vscode.StatusBarAlignment.Right, 101);
  private readonly marker = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('diffEditor.removedTextBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.modifiedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    after: {
      backgroundColor: new vscode.ThemeColor('diffEditor.insertedTextBackground'),
      margin: '0 0 0 0.6em',
    },
  });
  private readonly previews = new Map<string, string>();
  private previewId = 0;
  private snapshot?: { document: vscode.TextDocument; text: string };
  private history: Edit[] = [];
  private timer?: NodeJS.Timeout;
  private request?: { controller: AbortController; origin: vscode.Position };
  private suggestion?: Suggestion;

  constructor(private readonly runtime: Runtime) {
    this.status.name = 'EditLume · 下一处编辑';
    const command = (name: string, run: () => void | Promise<void>) =>
      vscode.commands.registerCommand('editlume.nextEdit.' + name, run);
    this.listeners = [
      this.status, this.marker,
      command('trigger', () => this.predict(true)),
      command('jump', () => this.jump()),
      command('accept', () => this.accept()),
      command('dismiss', () => this.cancel()),
      command('preview', () => this.preview()),
      vscode.workspace.registerTextDocumentContentProvider('editlume-preview', {
        provideTextDocumentContent: uri => this.previews.get(uri.toString()),
      }),
      vscode.workspace.onDidChangeTextDocument(event => this.changed(event)),
      vscode.window.onDidChangeActiveTextEditor(() => this.reset()),
      vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
        if (textEditor !== vscode.window.activeTextEditor) return;
        const item = this.suggestion;
        const position = item?.ready ? item.range.start : item?.origin ?? this.request?.origin;
        if (position && (textEditor.selections.length !== 1 ||
            !textEditor.selection.isEmpty || !textEditor.selection.active.isEqual(position))) {
          this.cancel();
        }
      }),
    ];
    this.reset();
  }

  private cancel(): void {
    clearTimeout(this.timer);
    this.request?.controller.abort();
    this.request = undefined;
    const item = this.suggestion;
    if (!item) return;
    this.suggestion = undefined;
    this.status.hide();
    this.setKeys();
    if (vscode.window.visibleTextEditors.includes(item.editor)) item.editor.setDecorations(this.marker, []);
  }

  reset(): void {
    this.cancel();
    this.history = [];
    const document = vscode.window.activeTextEditor?.document;
    this.snapshot = document && this.runtime.allowed(document, 'nextEdit')
      ? { document, text: document.getText() } : undefined;
  }

  dispose(): void {
    this.cancel();
    this.listeners.forEach(listener => listener.dispose());
  }

  private changed(event: vscode.TextDocumentChangeEvent): void {
    const { document, contentChanges } = event;
    if (document !== vscode.window.activeTextEditor?.document || !contentChanges.length) return;
    this.cancel();
    const change = contentChanges[0];
    if (this.snapshot?.document !== document || !this.runtime.allowed(document, 'nextEdit') ||
        event.reason || contentChanges.length !== 1 || change.rangeLength + change.text.length > 1024) {
      return this.reset();
    }
    const start = change.rangeOffset;
    const oldText = this.snapshot.text.slice(start, start + change.rangeLength);
    this.snapshot.text = document.getText();
    if (oldText === change.text) return;
    const previousLength = this.history.length;
    this.history = recordEdit(this.history, { start, oldText, newText: change.text });
    const last = this.history.at(-1);
    if (!last || this.history.length < previousLength || !this.snapshot.text.trim() ||
        (!last.oldText.trim() && last.newText.trim().length < 3)) return;
    const config = vscode.workspace.getConfiguration('editlume', document.uri);
    if (config.get('nextEdit.auto', true) !== true) return;
    const delay = config.get<number>('nextEdit.debounceMs', 800);
    this.timer = setTimeout(() => void this.predict(false),
      Number.isInteger(delay) ? Math.max(0, Math.min(10000, delay)) : 800);
  }

  private async predict(manual: boolean, retries = 5): Promise<void> {
    this.cancel();
    const editor = vscode.window.activeTextEditor;
    if (!editor || !this.runtime.allowed(editor.document, 'nextEdit')) {
      if (manual) void vscode.window.showInformationMessage('EditLume · 请打开允许发送的文件并配置下一处编辑模型。');
      return;
    }
    const { document } = editor;
    const { version } = document;
    if (this.snapshot?.document !== document) {
      this.reset();
      if (!manual) return;
    }
    // Give inline completion a head start, without starving edits on slow networks.
    if (!manual && retries > 0 && this.runtime.busy('completion')) {
      this.timer = setTimeout(() => void this.predict(false, retries - 1), 250);
      return;
    }
    const origin = editor.selection.active;
    const cursor = document.offsetAt(origin);
    const diagnostics = vscode.languages.getDiagnostics(document.uri)
      .filter(d => d.severity === vscode.DiagnosticSeverity.Error)
      .slice(0, 2).map(d => document.offsetAt(d.range.start));
    const text = document.getText();
    const candidates = candidatesFor(text, cursor, this.history, diagnostics);
    if (!candidates.length || editor.selections.length !== 1 || !editor.selection.isEmpty) {
      if (manual) void vscode.window.showInformationMessage('EditLume · 请将单个光标放到非空代码文件中。');
      return;
    }
    const request = new AbortController();
    this.request = { controller: request, origin };
    const prompt = editPrompt(document.languageId, this.history, candidates);
    const reply = await this.runtime.query('nextEdit', prompt, request.signal, manual);
    if (request.signal.aborted || editor !== vscode.window.activeTextEditor || document.version !== version) return;
    this.request = undefined;
    if (reply === undefined) return;
    const edit = parseEdit(reply, candidates);
    if (!edit || wouldUndo(text, this.history.at(-1), edit)) {
      if (manual) void vscode.window.showInformationMessage(edit === null
        ? 'EditLume · 当前没有建议。' : 'EditLume · 未收到可安全定位的编辑建议。');
      return;
    }
    const range = new vscode.Range(document.positionAt(edit.start), document.positionAt(edit.start + edit.oldText.length));
    const item = { editor, document, version, origin, range, edit, ready: false };
    if (!this.valid(item)) return;
    this.suggestion = item;
    this.render(item);
  }

  private valid(item: Suggestion): boolean {
    const { editor, document, range, version, edit } = item;
    return editor === vscode.window.activeTextEditor && editor.document === document && !document.isClosed &&
      document.version === version && this.runtime.allowed(document, 'nextEdit') &&
      editor.selections.length === 1 && editor.selection.isEmpty &&
      editor.selection.active.isEqual(item.ready ? range.start : item.origin) && document.getText(range) === edit.oldText;
  }

  private setKeys(): void {
    void vscode.commands.executeCommand('setContext', 'editlume.nextEditPending', this.suggestion?.ready === false);
    void vscode.commands.executeCommand('setContext', 'editlume.nextEditReady', this.suggestion?.ready === true);
  }

  private render(item: Suggestion): void {
    const { editor, range, edit, ready } = item;
    const useTab = vscode.workspace.getConfiguration('editlume', item.document.uri).get('nextEdit.useTab', true);
    const label = (useTab ? 'Tab ' : '') + (ready ? '接受' : '跳转');
    const summary = edit.newText.replace(/\r?\n/g, ' ↵ ');
    const after = summary.length > 80 ? summary.slice(0, 77) + '…' : summary || '删除';
    const hoverMessage = new vscode.MarkdownString('**EditLume · 原文**')
      .appendCodeblock(edit.oldText).appendMarkdown(edit.newText ? '**建议**' : '**删除**')
      .appendCodeblock(edit.newText);
    editor.setDecorations(this.marker, [{
      range, hoverMessage, renderOptions: { after: { contentText: '→ ' + after } },
    }]);
    this.status.text = '$(arrow-right) 第 ' + (range.start.line + 1) + ' 行 · ' + label;
    this.status.command = 'editlume.nextEdit.' + (ready ? 'accept' : 'jump');
    this.status.tooltip = 'EditLume · 点击' + (ready ? '接受修改' : '跳转到下一处编辑') + '，Esc 忽略';
    this.status.show();
    this.setKeys();
  }

  private async jump(): Promise<void> {
    const item = this.suggestion;
    if (!item || !this.valid(item)) return this.cancel();
    item.ready = true;
    item.editor.selection = new vscode.Selection(item.range.start, item.range.start);
    item.editor.revealRange(item.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    this.render(item);
    if (!item.range.isSingleLine || item.edit.newText.includes('\n') ||
        item.edit.newText.length > 80 || item.edit.oldText.length > 80) {
      await this.preview();
    }
  }

  private async preview(): Promise<void> {
    const item = this.suggestion;
    if (!item || !this.valid(item)) return this.cancel();
    const id = ++this.previewId;
    const uri = (side: string) => vscode.Uri.from({ scheme: 'editlume-preview', path: '/' + id + '/' + side });
    const before = uri('before');
    const after = uri('after');
    this.previews.set(before.toString(), item.edit.oldText);
    this.previews.set(after.toString(), item.edit.newText);
    try {
      await vscode.commands.executeCommand('vscode.diff', before, after,
        'EditLume · 第 ' + (item.range.start.line + 1) + ' 行 · 编辑预览',
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, preview: true });
    } catch {
      void vscode.window.showWarningMessage('EditLume · 无法打开差异视图，请悬停在标记处查看建议。');
    } finally {
      this.previews.delete(before.toString());
      this.previews.delete(after.toString());
    }
  }

  private async accept(): Promise<void> {
    const item = this.suggestion;
    if (!item?.ready) return;
    if (!this.valid(item)) return this.cancel();
    this.cancel();
    const changed = await item.editor.edit(builder => builder.replace(item.range, item.edit.newText),
      { undoStopBefore: true, undoStopAfter: true }).then(result => result, () => false);
    if (changed) this.runtime.accepted('nextEdit');
    else void vscode.window.showWarningMessage('EditLume · 编辑未应用，请重新预测。');
  }
}
