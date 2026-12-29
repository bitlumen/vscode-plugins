import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { Cancelled, checkAbort } from '../git/client';
import type { Reviewed } from './diff';
import type { Mode, Payload } from './model';

function escape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export interface Preview {
  root: string; url: string; mode: Mode; total: number; reviewed: Reviewed; payload: Payload;
}

export function previewHtml(data: Preview, nonce: string): string {
  const { mode, url, total, payload, reviewed } = data;
  const action = { draft: '发送并生成草稿', split: '发送并建议分组',
    auto: '发送并自动提交', autoPush: '发送并自动提交，随后确认推送' }[mode];
  const auto = mode === 'auto' || mode === 'autoPush';
  const omitted = reviewed.skipped.map(item => `<li><bdi>${escape(item.file)}</bdi> · ${escape(item.reason)}</li>`).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <style nonce="${nonce}">
    body{font:var(--vscode-font-size) var(--vscode-font-family);line-height:1.55;padding:0 20px 30px;overflow-wrap:anywhere}
    main,header{max-width:1000px;margin:auto}
    header{position:sticky;top:0;background:var(--vscode-editor-background);padding:12px 0;border-bottom:1px solid var(--vscode-panel-border)}
    h2{font-weight:600;font-size:1.2em;margin:0}p{margin:6px 0}small{color:var(--vscode-descriptionForeground)}
    button{border:1px solid transparent;border-radius:3px;cursor:pointer;color:var(--vscode-button-foreground);background:var(--vscode-button-background);padding:6px 13px;margin:8px 8px 0 0}
    button:hover{background:var(--vscode-button-hoverBackground)}button:focus{outline:1px solid var(--vscode-focusBorder)}
    #cancel{color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
    .warning,summary{color:var(--vscode-editorWarning-foreground)}summary{cursor:pointer}
    pre{tab-size:4;white-space:pre-wrap;word-break:break-word;border-left:2px solid var(--vscode-textLink-foreground);font:var(--vscode-editor-font-size) var(--vscode-editor-font-family);padding:12px;background:var(--vscode-textCodeBlock-background)}
  </style></head><body><header><h2>核对发送内容 · ${escape(payload.model)}</h2>
  <p><bdi>${escape(url)}</bdi></p>
  <small>${escape(data.root)} · 已暂存 ${total} 项 · 本次发送 ${reviewed.included.length} 项</small>
  ${auto ? `<p class="warning">生成成功后直接提交全部 ${total} 项暂存更改，包括被过滤的文件。不会再次确认提交说明。</p>` : ''}
  <div><button id="send">${action}</button><button id="cancel">取消</button></div></header>
  <main><p>请核对下方提示词与差异。自动过滤可能遗漏敏感信息。服务的鉴权密钥不会显示在此处。</p>
  ${omitted ? `<details open><summary>省略或截断 ${reviewed.skipped.length} 项</summary><ul>${omitted}</ul></details>` : ''}
  <h3>系统指令</h3><pre>${escape(payload.messages[0].content)}</pre>
  <h3>暂存差异 · ${reviewed.diff.length} 字符</h3><pre>${escape(payload.messages[1].content)}</pre>
  <details><summary>查看完整请求体</summary><pre>${escape(JSON.stringify(payload, null, 2))}</pre></details></main>
  <script nonce="${nonce}">const api=acquireVsCodeApi();
  document.getElementById("send").onclick=()=>api.postMessage("send");
  document.getElementById("cancel").onclick=()=>api.postMessage("cancel");</script></body></html>`;
}

export function confirmRequest(data: Preview, signal: AbortSignal): Promise<void> {
  checkAbort(signal);
  const panel = vscode.window.createWebviewPanel('gitlume.review', 'GitLume · 发送前预览', vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [] });
  return new Promise((resolve, reject) => {
    const finish = (send: boolean) => {
      message.dispose();
      closed.dispose();
      signal.removeEventListener('abort', abort);
      panel.dispose();
      if (send) resolve();
      else reject(new Cancelled());
    };
    const abort = () => finish(false);
    const closed = panel.onDidDispose(abort);
    const message = panel.webview.onDidReceiveMessage(value => finish(value === 'send'));
    signal.addEventListener('abort', abort, { once: true });
    panel.webview.html = previewHtml(data, randomBytes(18).toString('hex'));
  });
}
