import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { checkOid, type Git } from '../git/client';
import type { Attribution } from './model';

export const actions = ['graph', 'detail', 'history', 'diff', 'copy'] as const;
export type BlameAction = typeof actions[number];

// Command URIs can undergo a second decoding in the editor. Link to the live
// document by an opaque handle instead of embedding an encoded path.
const handles = new WeakMap<vscode.TextDocument, string>();
export function matchesDocument(document: vscode.TextDocument, handle: unknown): boolean {
  return typeof handle === 'string' && handles.get(document) === handle;
}

export class CommitMessages {
  private readonly pending = new Map<string, Promise<string>>();

  read(git: Git, id: string): Promise<string> {
    let task = this.pending.get(id);
    if (!task) {
      task = git.text(['show', '-s', '--encoding=UTF-8', '--format=%B', checkOid(id), '--'],
        { maxBytes: 128 * 1024 }).then(text => text.trimEnd()).catch(error => {
          if (this.pending.get(id) === task) this.pending.delete(id);
          throw error;
        });
      this.pending.set(id, task);
      if (this.pending.size > 24) this.pending.delete(this.pending.keys().next().value!);
    }
    return task;
  }
}

export function attributionHover(doc: vscode.TextDocument, line: number, value: Attribution,
  message: string): vscode.Hover {
  const range = doc.lineAt(line).range;
  const text = new vscode.MarkdownString();
  text.appendText(message || value.subject || '无提交说明');
  if (!value.id) return new vscode.Hover(text, range);

  let handle = handles.get(doc);
  if (!handle) {
    handle = randomBytes(16).toString('hex');
    handles.set(doc, handle);
  }
  const link = (action: BlameAction, title: string) => {
    const args = encodeURIComponent(JSON.stringify([handle, doc.version, line, value.id, action]));
    return `[${title}](command:gitlume.blameLink?${args})`;
  };
  // Untrusted Git text never shares the command-enabled MarkdownString.
  const header = new vscode.MarkdownString();
  header.appendText(value.author + ' · ' + new Date(value.time ?? 0).toLocaleString());
  const commands = new vscode.MarkdownString();
  commands.isTrusted = { enabledCommands: ['gitlume.blameLink'] };
  commands.appendMarkdown([
    link('graph', value.id.slice(0, 10)), link('detail', '查看提交'), link('diff', '查看差异'),
    link('graph', '在提交图中定位'), link('history', '文件历史'), link('copy', '复制提交 ID'),
  ].join('　'));
  return new vscode.Hover([header, text, commands], range);
}
