import { setTimeout as delay } from 'node:timers/promises';
import * as vscode from 'vscode';
import type { Runtime } from './contracts';
import { cleanCompletion, CompletionCache, completionPrompt, CursorContext } from './inline';

interface Pending {
  document: vscode.TextDocument;
  version: number;
  position: vscode.Position;
  controller: AbortController;
  result: Promise<string | undefined>;
  consumers: number;
}

function setting(settings: vscode.WorkspaceConfiguration, key: string, fallback: number, min: number, max: number) {
  const value = settings.get<number>(key, fallback);
  return Number.isInteger(value) ? Math.max(min, Math.min(value, max)) : fallback;
}

function singleCursorAt(editor: vscode.TextEditor, position: vscode.Position): boolean {
  return editor.selections.length === 1 && editor.selection.isEmpty && editor.selection.active.isEqual(position);
}

function cursorContext(
  document: vscode.TextDocument, position: vscode.Position, settings: vscode.WorkspaceConfiguration,
): CursorContext {
  const offset = document.offsetAt(position);
  const start = document.positionAt(Math.max(0, offset - setting(settings, 'completion.prefixChars', 4500, 100, 24000)));
  const end = document.positionAt(offset + setting(settings, 'completion.suffixChars', 1500, 0, 12000));
  return {
    uri: document.uri.toString(),
    language: document.languageId,
    offset,
    prefix: document.getText(new vscode.Range(start, position)).replace(/^[\uDC00-\uDFFF]/, ''),
    suffix: document.getText(new vscode.Range(position, end)).replace(/[\uD800-\uDBFF]$/, ''),
  };
}

export class Completion implements vscode.InlineCompletionItemProvider, vscode.Disposable {
  private readonly subscriptions: vscode.Disposable;
  private readonly cache = new CompletionCache();
  private pending?: Pending;
  private change?: { document: vscode.TextDocument; time: number; skip: boolean };

  constructor(private readonly runtime: Runtime) {
    this.subscriptions = vscode.Disposable.from(
      vscode.languages.registerInlineCompletionItemProvider(
        [{ scheme: 'file' }, { scheme: 'vscode-remote' }, { scheme: 'untitled' }], this,
      ),
      vscode.commands.registerCommand('editlume.completion.trigger', () =>
        vscode.commands.executeCommand('editor.action.inlineSuggest.trigger')),
      vscode.commands.registerCommand('editlume.completion.accepted', () => runtime.accepted('completion')),
      vscode.workspace.onDidChangeTextDocument(({ document, contentChanges, reason }) => {
        if (!contentChanges.length || document !== vscode.window.activeTextEditor?.document) return;
        this.cancel();
        this.change = {
          document,
          time: Date.now(),
          skip: !!reason || contentChanges.length > 1 ||
            contentChanges[0].text.length > 200 || contentChanges[0].rangeLength > 200,
        };
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.cancel()),
      vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
        if (this.pending && textEditor === vscode.window.activeTextEditor &&
            !singleCursorAt(textEditor, this.pending.position)) this.cancel();
      }),
      vscode.workspace.onDidCloseTextDocument(document => {
        if (document === this.pending?.document || document === this.change?.document) this.reset();
        else this.cache.clear();
      }),
    );
  }

  private cancel(): void {
    this.pending?.controller.abort();
    this.pending = undefined;
  }

  reset(): void {
    this.cancel();
    this.change = undefined;
    this.cache.clear();
  }

  dispose(): void {
    this.reset();
    this.subscriptions.dispose();
  }

  private async predict(
    context: CursorContext, wait: number, manual: boolean, signal: AbortSignal, current: () => boolean,
  ): Promise<string | undefined> {
    try {
      if (wait > 0) {
        await delay(wait, undefined, { signal });
        if (!current()) return;
      }
      if (!signal.aborted) return await this.runtime.query('completion', completionPrompt(context), signal, manual);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    return undefined;
  }

  async provideInlineCompletionItems(
    document: vscode.TextDocument, position: vscode.Position, context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.InlineCompletionItem[]> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || context.selectedCompletionInfo || token.isCancellationRequested) return [];
    const version = document.version;
    // A debounced request can serve multiple consumers with independent cancellation tokens.
    const current = () => editor.document === document && !document.isClosed && document.version === version &&
      vscode.window.activeTextEditor === editor && singleCursorAt(editor, position) &&
      this.runtime.allowed(document, 'completion');
    if (!current()) return [];

    const manual = context.triggerKind === vscode.InlineCompletionTriggerKind.Invoke;
    const settings = vscode.workspace.getConfiguration('editlume', document);
    const change = this.change?.document === document ? this.change : undefined;
    if (!manual && (settings.get('completion.auto', true) !== true || change?.skip)) return [];

    const cursor = cursorContext(document, position, settings);
    if (!manual && !cursor.prefix.trim() && !cursor.suffix.trim()) return [];
    let text = this.cache.get(cursor);
    if (text) {
      this.runtime.cacheHit('completion');
    } else {
      // VS Code sometimes requests the same position again before the first request finishes.
      let job = this.pending;
      if (!job || job.document !== document || job.version !== version || !job.position.isEqual(position)) {
        this.cancel();
        const controller = new AbortController();
        const elapsed = change ? Date.now() - change.time : 0;
        const wait = manual ? 0 : setting(settings, 'completion.debounceMs', 220, 0, 10000) - elapsed;
        job = this.pending = {
          document, position, version, controller, consumers: 0,
          result: this.predict(cursor, wait, manual, controller.signal, current),
        };
      }
      job.consumers++;
      const cancel = token.onCancellationRequested(() => {
        if (--job.consumers === 0 && this.pending === job) this.cancel();
      });
      try {
        const raw = await job.result;
        if (!raw || token.isCancellationRequested || job.controller.signal.aborted || !current()) return [];
        text = cleanCompletion(raw, cursor, setting(settings, 'completion.maxLines', 8, 1, 50));
        if (!text) return [];
        if (document.eol === vscode.EndOfLine.CRLF) text = text.replace(/\n/g, '\r\n');
        this.cache.put(cursor, text);
      } finally {
        cancel.dispose();
        if (this.pending === job) this.pending = undefined;
      }
    }
    return [new vscode.InlineCompletionItem(text, new vscode.Range(position, position), {
      title: 'EditLume', command: 'editlume.completion.accepted',
    })];
  }
}
