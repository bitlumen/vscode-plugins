import type { Reviewed } from './diff';
import type { Mode, Payload } from './model';
import type { Group } from '../commit/split';
import { changePath, type Change } from '../git/types';

function escape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

interface Page {
  heading: string;
  address: string;
  summary: string;
  warning?: string;
  action: string;
  body: string;
}

function page(data: Page, nonce: string): string {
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
  textarea{box-sizing:border-box;display:block;width:100%;resize:vertical;min-height:64px;padding:8px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,var(--vscode-panel-border));font:inherit}
    textarea:focus{outline:1px solid var(--vscode-focusBorder)}section{border-bottom:1px solid var(--vscode-panel-border);padding-bottom:12px}
  </style>
  </head><body><header><h2>${escape(data.heading)}</h2>
  <p><bdi>${escape(data.address)}</bdi></p>
  <small>${escape(data.summary)}</small>
  ${data.warning ? `<p class="warning">${escape(data.warning)}</p>` : ''}
  <div><button id="send">${escape(data.action)}</button><button id="cancel">取消</button></div></header>
  <main>${data.body}</main>
  <script nonce="${nonce}">const api=acquireVsCodeApi();
  document.getElementById("send").onclick=()=>{
    const boxes=Array.from(document.querySelectorAll('textarea'));
    const empty=boxes.find(box=>!box.value.trim());
    if(empty){empty.focus();return;}
    api.postMessage({action:'send',messages:boxes.map(box=>box.value.trim())});
  };
  document.getElementById("cancel").onclick=()=>api.postMessage({action:'cancel'});</script></body></html>`;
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
  return page({
    heading: '核对发送内容 · ' + payload.model,
    address: url,
    summary: `${data.root} · 已暂存 ${total} 项 · 本次发送 ${reviewed.included.length} 项`,
    warning: auto ? `生成成功后直接提交全部 ${total} 项暂存更改，包括被过滤的文件。不会再次确认提交说明。` : undefined,
    action,
    body: `<p>请核对下方提示词与差异。自动过滤可能遗漏敏感信息。服务的鉴权密钥不会显示在此处。</p>
    ${omitted ? `<details open><summary>省略或截断 ${reviewed.skipped.length} 项</summary><ul>${omitted}</ul></details>` : ''}
    <h3>系统指令</h3><pre>${escape(payload.messages[0].content)}</pre>
    <h3>暂存差异 · ${reviewed.diff.length} 字符</h3><pre>${escape(payload.messages[1].content)}</pre>
    <details><summary>查看完整请求体</summary><pre>${escape(JSON.stringify(payload, null, 2))}</pre></details>`,
  }, nonce);
}

export function groupsHtml(root: string, changes: Change[], groups: Group[], nonce: string): string {
  const count = groups.reduce((n,g) => n + g.files.length, 0);
  const body = groups.map((group, index) => {
    const files = group.files.map(n => {
      const c = changes[n];
      const before = c.before && c.after && c.before.path !== c.after.path ? c.before.path + ' → ' : '';
      return `<li>${escape(c.status)} · <bdi>${escape(before + changePath(c))}</bdi></li>`;
    }).join('');
    return `<section><h3>第 ${index + 1} 组 · ${group.files.length} 项</h3>
      <textarea aria-label="第 ${index + 1} 组提交说明" maxlength="5000" rows="3">${escape(group.message)}</textarea>
      <ul>${files}</ul></section>`;
  }).join('');
  return page({
    heading: '检查分组与提交说明', address: root, action: '开始逐组确认',
    summary: `${groups.length} 个提交分组 · 涉及 ${count} 项更改 · 未分组 ${changes.length - count} 项`,
    body: '<p>可直接编辑各组的说明。确认时可跳过单组，未分组或跳过的文件仍会留在暂存区。取消不会撤销已完成的提交。</p>' + body,
  }, nonce);
}
