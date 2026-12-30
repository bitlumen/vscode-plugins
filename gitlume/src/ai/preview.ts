import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { Cancelled, checkAbort } from '../git/client';
import type { Change } from '../git/types';
import type { Group } from '../commit/split';
import { previewHtml, groupsHtml, type Preview } from './reviewPage';

function review(title: string, render: (nonce: string) => string, count: number, signal: AbortSignal,
  onConfirm?: () => void): Promise<string[]> {
  checkAbort(signal);
  const panel = vscode.window.createWebviewPanel('gitlume.review', 'GitLume · ' + title, vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true });
  return new Promise((resolve, reject) => {
    const finish = (values?: string[]) => {
      message.dispose();
      closed.dispose();
      signal.removeEventListener('abort', abort);
      panel.dispose();
      if (values) resolve(values);
      else reject(new Cancelled());
    };
    const abort = () => finish();
    const closed = panel.onDidDispose(abort);
    const message = panel.webview.onDidReceiveMessage(value => {
      const entries = value?.messages;
      if (value?.action === 'send' && Array.isArray(entries) && entries.length === count &&
          entries.every(text => typeof text === 'string' && text.trim() && text.length <= 5000 && !text.includes('\0'))) {
        // Disposing the preview can immediately restore an editor in a different repository.
        onConfirm?.();
        finish(entries);
      } else abort();
    });
    signal.addEventListener('abort', abort, { once: true });
    panel.webview.html = render(randomBytes(18).toString('hex'));
  });
}

export async function confirmRequest(data: Preview, signal: AbortSignal, onConfirm: () => void): Promise<void> {
  await review('发送前预览', nonce => previewHtml(data, nonce), 0, signal, onConfirm);
}

export async function reviewGroups(root: string, changes: Change[], groups: Group[], signal: AbortSignal): Promise<Group[]> {
  const messages = await review('检查分组', nonce => groupsHtml(root, changes, groups, nonce), groups.length, signal);
  return groups.map((group, i) => ({ files: group.files, message: messages[i].trim() }));
}
