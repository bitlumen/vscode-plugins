import * as vscode from 'vscode';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Cancelled, UserError, checkAbort, checkPath } from '../git/client';
import { currentPath, detail, fileScopeAt } from '../git/history';
import { ensureOpen, keyOf, report, type Context } from '../git/repositories';
import { changePath, touches, type Row, type Scope } from '../git/types';
import { HistoryDocuments } from './documents';
import type { Request, Selection, Update } from './protocol';
import { Timeline } from './timeline';

export class HistoryPanels implements vscode.Disposable {
  private readonly panels = new Map<string, HistoryPanel>();
  private readonly documents = new HistoryDocuments();

  private mode: 'tree' | 'list';

  constructor(private readonly extensionUri: vscode.Uri, private readonly state: vscode.Memento) {
    this.mode = state.get('gitlume.changeView') === 'list' ? 'list' : 'tree';
  }

  get changeView() { return this.mode; }

  async diff(ctx: Context, id: string, originalFile: string, verify: () => void): Promise<void> {
    const result = await detail(ctx.git, id);
    verify();
    // Match the path from blame at this commit, not the current worktree path.
    const change = result.changes.find(item => item.after?.path === originalFile);
    if (!change) throw new UserError('此文件相对第一父提交没有差异，请在提交详情中选择其他父提交。');
    await this.documents.open(ctx.git, change, result.base, id, 'diff', { verify });
  }

  async setChangeView(mode: 'tree' | 'list'): Promise<void> {
    if (mode !== 'tree' && mode !== 'list') return;
    this.mode = mode;
    for (const panel of this.panels.values()) panel.post({ type: 'changeView', mode });
    try { await this.state.update('gitlume.changeView', mode); }
    catch { throw new UserError('本次已切换视图，但无法保存显示偏好。'); }
  }

  open(ctx: Context, scope?: Scope, target?: string, highlight?: string): void {
    ensureOpen(ctx);
    const key = JSON.stringify([keyOf(ctx), scope?.path, scope?.directory, scope?.revision]);
    const existing = this.panels.get(key);
    if (existing) {
      existing.reveal(target, highlight);
      return;
    }
    this.panels.set(key, new HistoryPanel(this, this.documents, ctx, scope, this.extensionUri,
      () => this.panels.delete(key), target, highlight));
  }

  dispose(): void {
    for (const panel of this.panels.values()) panel.dispose();
    this.documents.dispose();
  }
}

class HistoryPanel implements vscode.Disposable {
  private readonly panel: vscode.WebviewPanel;
  private readonly subscriptions: vscode.Disposable[] = [];
  private lifetime = new AbortController();
  private query?: AbortController;
  private selection?: AbortController;
  private active?: Selection;
  private timeline?: Timeline;
  private started = false;
  private head: string | undefined;
  private branch: string | undefined;
  private stale = false;

  constructor(
    private readonly owner: HistoryPanels, private readonly documents: HistoryDocuments,
    private readonly ctx: Context, private readonly scope: Scope | undefined,
    extensionUri: vscode.Uri, closed: () => void, private target?: string, private highlight?: string,
  ) {
    const root = vscode.Uri.joinPath(extensionUri, 'dist', 'ui');
    const version = scope?.revision ? ' @ ' + scope.revision.slice(0, 8) : '';
    const label = scope ? '历史 · ' + (path.posix.basename(scope.path) || path.basename(ctx.git.root)) + version
      : 'Git Graph · ' + path.basename(ctx.git.root);
    this.panel = vscode.window.createWebviewPanel('gitlume.timeline', label, vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [root],
    });
    const web = this.panel.webview;
    const nonce = randomBytes(20).toString('hex');
    const uri = (file: string) => web.asWebviewUri(vscode.Uri.joinPath(root, file));
    this.head = ctx.repo.state.HEAD?.commit;
    this.branch = ctx.repo.state.HEAD?.name;
    this.subscriptions.push(
      web.onDidReceiveMessage((request: Request) => {
        void this.receive(request).catch(error => {
          if (error instanceof Cancelled || this.lifetime.signal.aborted) return;
          this.post({ type: 'notice', message: error instanceof UserError ? error.message : '无法完成操作，请刷新后重试。' });
        });
      }),
      ctx.api.onDidCloseRepository(repo => {
        if (repo.rootUri.toString() === keyOf(ctx)) this.panel.dispose();
      }),
      ctx.repo.state.onDidChange(() => {
        if (scope?.revision) return;
        const head = ctx.repo.state.HEAD?.commit;
        const branch = ctx.repo.state.HEAD?.name;
        if (this.head !== head || this.branch !== branch) {
          this.head = head;
          this.branch = branch;
          this.stale = true;
          this.post({ type: 'stale' });
        }
      }),
      this.panel.onDidDispose(() => {
        this.lifetime.abort();
        this.query?.abort();
        this.selection?.abort();
        this.subscriptions.forEach(item => item.dispose());
        closed();
      }),
    );
    web.html = `<!doctype html><html lang="zh-CN"><head>
      <meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="${uri('main.css')}">
      </head><body><div id="app"></div><script nonce="${nonce}" src="${uri('main.js')}"></script></body></html>`;
  }

  dispose(): void { this.panel.dispose(); }

  reveal(target?: string, highlight?: string): void {
    this.panel.reveal();
    this.target = target;
    const changed = !!target && highlight !== this.highlight;
    if (target) this.highlight = highlight;
    if (!this.started) return;
    if (changed || (target && (this.stale || this.timeline?.ref))) void this.load('reset', '', target).catch(report);
    else if (target) void this.load('locate', undefined, target).catch(report);
  }

  post(message: Update): void {
    if (!this.lifetime.signal.aborted) void this.panel.webview.postMessage(message);
  }

  private async load(kind: 'reset' | 'more' | 'locate' | 'filter', ref?: string,
    target?: string | { prefix: string }): Promise<void> {
    if (kind === 'more' && (this.query || !this.timeline?.more)) return;
    this.query?.abort();
    const task = this.query = new AbortController();
    const signal = task.signal;
    const configured = vscode.workspace.getConfiguration('gitlume').get('pageSize', 150);
    const size = Number.isInteger(configured) ? Math.max(3, Math.min(500, configured)) : 150;
    this.post({ type: 'busy', loading: true, locating: !!target });
    const external = typeof target === 'string';
    try {
      // Resolving a typed prefix belongs to the same cancellable query as the history walk.
      if (typeof target === 'object') {
        target = await this.ctx.git.text(['rev-parse', '--verify', '--quiet', target.prefix + '^{commit}'],
          { signal, allow: [1] });
        checkAbort(signal);
        if (!target) throw new UserError('提交 ID 不存在或不唯一。');
        if (this.stale) kind = 'reset';
      }
      let list = this.timeline;
      if (!list || kind === 'reset' || kind === 'filter') {
        list = await Timeline.create(this.ctx.git, this.scope, ref ?? list?.ref ?? '', this.highlight, signal,
          kind === 'filter' ? list?.view : undefined);
        checkAbort(signal);
        this.selection?.abort();
        this.active = undefined;
        this.timeline = list;
        if (kind !== 'filter') this.stale = false;
        this.post({ type: 'init', info: {
          changeView: this.owner.changeView,
          graph: !this.scope, repo: path.basename(this.ctx.git.root), scope: this.scope,
          branch: this.scope?.revision?.slice(0, 8) ?? list.view.branch,
          ref: list.ref, refs: list.view.refs, highlight: this.highlight,
        } });
        if (this.stale) this.post({ type: 'stale' });
      }
      const current = list;
      const postPage = (items: Row[]) => {
        checkAbort(signal);
        this.post({ type: 'page', items, more: current.more });
        if (!items.length && !current.rows.size) {
          this.post({ type: 'notice', message: !current.tips.length ? '仓库还没有可用的提交。'
            : '当前路径没有提交记录，文件可能尚未被 Git 跟踪。' });
        }
      };
      if (target) await list.locate(target, size, signal, postPage);
      else postPage(await list.page(size, signal));
      if (target) {
        checkAbort(signal);
        if (list.rows.has(target)) this.post({ type: 'focus', id: target, external });
        else this.post({ type: 'notice', message: '当前范围内没有该提交。', target: list.ref ? target : undefined });
      }
    } finally {
      if (this.query === task) {
        this.query = undefined;
        this.post({ type: 'busy', loading: false, locating: false });
      }
    }
  }

  private async receive(msg: Request): Promise<void> {
    if (!msg || typeof msg.type !== 'string') return;
    ensureOpen(this.ctx);
    if (msg.type === 'ready') {
      if (this.started) return;
      this.started = true;
      return this.load('reset', '', this.target);
    }
    if (msg.type === 'cancel') {
      this.query?.abort();
      return;
    }
    if (msg.type === 'refresh') return this.load('reset');
    if (msg.type === 'changeView') return this.owner.setChangeView(msg.mode);
    if (msg.type === 'more') return this.load('more');
    const list = this.timeline;
    if (!list) return;
    if (msg.type === 'branch' && !this.scope && (!msg.ref || list.view.refs.some(r => r.full === msg.ref))) {
      return this.load('filter', msg.ref);
    }
    if (msg.type === 'choosePath' && !this.scope) {
      const value = await vscode.window.showInputBox({
        title: '高亮涉及此路径的提交', value: this.highlight ?? '',
        prompt: '输入仓库相对路径，目录和文件均可。留空清除。',
        placeHolder: 'src/components',
      });
      if (value === undefined || this.lifetime.signal.aborted) return;
      const normalized = process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
      this.highlight = checkPath(normalized.replace(/\/$/, '')) || undefined;
      return this.load('filter');
    }
    if (msg.type === 'clearPath' && !this.scope) {
      this.highlight = undefined;
      return this.load('filter');
    }
    if (!('id' in msg) || typeof msg.id !== 'string') return;
    if (msg.type === 'locate' && /^[a-f0-9]{7,64}$/i.test(msg.id)) {
      return this.load(msg.all ? 'reset' : 'locate', msg.all ? '' : undefined, { prefix: msg.id });
    }
    const item = list.rows.get(msg.id);
    if (!item) return;
    switch (msg.type) {
      case 'select': {
        if (msg.base !== undefined && typeof msg.base !== 'string') return;
        this.selection?.abort();
        this.active = undefined;
        const controller = this.selection = new AbortController();
        const value = await list.select(msg.id, msg.base, controller.signal);
        checkAbort(controller.signal);
        this.active = value;
        this.post({ type: 'detail', value });
        break;
      }
      case 'copy':
        await vscode.env.clipboard.writeText(item.id);
        break;
      case 'graph':
        this.owner.open(this.ctx, undefined, item.id, this.scope?.path);
        break;
      case 'change': {
        const current = this.active;
        if (!current || current.commit.id !== item.id || msg.base !== current.base || !Number.isInteger(msg.index)) return;
        const change = msg.index === -1 ? current.pair : current.changes[msg.index];
        if (!change) return;
        const scopePath = this.scope && !this.scope.directory && touches(change, this.scope, item)
          ? this.scope.path : undefined;
        const file = changePath(change);
        if (msg.action === 'history') {
          const history = scopePath && this.scope
            ? this.scope : await fileScopeAt(this.ctx.git, item.id, file, this.lifetime.signal);
          checkAbort(this.lifetime.signal);
          this.owner.open(this.ctx, history, history.revision === item.id ? undefined : item.id);
        } else if (['view', 'diff', 'work'].includes(msg.action)) {
          const work = msg.action === 'work' ? await currentPath(this.ctx.git, item.id,
            this.scope?.revision ? file : scopePath ?? file, this.lifetime.signal) : undefined;
          await this.documents.open(this.ctx.git, change, current.base, item.id, msg.action,
            { workingPath: work, signal: this.lifetime.signal });
        }
        break;
      }
    }
  }
}
