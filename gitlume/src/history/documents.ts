import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { Git, checkAbort, checkPath, gitPath, UserError } from '../git/client';
import { readBlob, type BlobInfo, decodeBlob, maxBlobSize } from '../git/history';
import type { Change, Entry } from '../git/types';
import { changePath } from '../git/types';

type Side = { uri: vscode.Uri; info: BlobInfo };

export class HistoryDocuments implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly texts = new Map<string, string>();
  private cachedChars = 0;
  private readonly registration = vscode.workspace.registerTextDocumentContentProvider('gitlume-object', this);

  provideTextDocumentContent(uri: vscode.Uri): string {
    const text = this.texts.get(uri.toString());
    if (text === undefined) throw new UserError('历史内容已过期，请从历史页面重新打开。');
    return text;
  }

  dispose(): void {
    this.registration.dispose();
    this.texts.clear();
    this.cachedChars = 0;
  }

  private async side(git: Git, id: string, file: string, entry?: Entry, signal?: AbortSignal): Promise<Side> {
    const info = await readBlob(git, entry, signal);
    const key = createHash('sha256').update(JSON.stringify([git.root, id, file, entry?.oid])).digest('hex');
    const uri = vscode.Uri.from({ scheme: 'gitlume-object', path: '/' + (id.slice(0, 8) || 'empty') + '/' + file, query: key });
    if (info.text !== undefined) {
      const address = uri.toString();
      this.cachedChars -= this.texts.get(address)?.length ?? 0;
      this.texts.delete(address);
      this.texts.set(address, info.text);
      this.cachedChars += info.text.length;
      // Leave room for both sides of a comparison. Open editors hold their own documents.
      while (this.texts.size > 32 || this.cachedChars > 4 * maxBlobSize) {
        const [oldest, text] = this.texts.entries().next().value!;
        this.cachedChars -= text.length;
        this.texts.delete(oldest);
      }
    }
    return { uri, info };
  }

  private async current(git: Git, file: string, signal?: AbortSignal): Promise<Side> {
    const uri = vscode.Uri.file(path.join(git.root, checkPath(file)));
    const editor = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
    if (editor?.isDirty) return { uri, info: { size: Buffer.byteLength(editor.getText()) } };
    try {
      const stat = await fs.lstat(uri.fsPath);
      const [root, real] = await Promise.all([fs.realpath(git.root), fs.realpath(uri.fsPath)]);
      gitPath(root, real);
      if (!stat.isFile()) throw new UserError('工作区对比仅支持普通文件。');
      if (stat.size > maxBlobSize) return { uri, info: { size: stat.size, reason: '文件大于 8 MiB' } };
      const data = await fs.readFile(uri.fsPath, { signal });
      return { uri, info: decodeBlob(data) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.side(git, '', file, undefined, signal);
      throw error;
    }
  }

  async open(git: Git, change: Change, base: string, id: string, action: 'view' | 'diff' | 'work',
    options: { workingPath?: string; signal?: AbortSignal; verify?: () => void }): Promise<void> {
    const { workingPath, signal, verify } = options;
    const file = changePath(change);
    if (action === 'view') {
      const entry = change.after ?? change.before!;
      const side = await this.side(git, change.after ? id : base, file, entry, signal);
      checkAbort(signal);
      if (side.info.reason) throw new UserError(`${side.info.reason} · ${side.info.size} B，无法打开文本视图。`);
      await vscode.window.showTextDocument(side.uri, { preview: true });
      return;
    }
    const work = action === 'work';
    const [a, b] = await Promise.all([
      work ? this.side(git, id, file, change.after, signal)
        : this.side(git, base, change.before?.path ?? file, change.before, signal),
      work ? this.current(git, workingPath ?? file, signal) : this.side(git, id, file, change.after, signal),
    ]);
    checkAbort(signal);
    verify?.();
    const reason = a.info.reason || b.info.reason;
    if (reason) {
      void vscode.window.showInformationMessage(`${file} · ${change.status} · ${reason} · ${a.info.size} B → ${b.info.size} B`);
      return;
    }
    const from = work ? id : base;
    const label = work && workingPath && workingPath !== file
      ? `${path.posix.basename(file)} → ${path.posix.basename(workingPath)}` : path.posix.basename(file);
    const title = `${label} · ${from.slice(0, 8) || '空树'} ↔ ${work ? '工作区' : id.slice(0, 8)}`;
    await vscode.commands.executeCommand('vscode.diff', a.uri, b.uri, title, { preview: true });
  }
}
