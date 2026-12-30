import * as vscode from 'vscode';
import { basename } from 'node:path';
import { type Context, ensureOpen, keyOf } from '../git/repositories';
import { Cancelled, UserError, checkAbort } from '../git/client';
import { ensureDraft, requireStaged, staged } from '../commit/state';
import { validateGroups } from '../commit/split';
import type { CommitWorkflow } from '../commit/workflow';
import { reviewDiff } from './diff';
import { buildPayload, complete, endpoint, ModelError, type Mode } from './model';
import { Models, checkMode, preferences, showPreview } from './settings';
import { confirmRequest, reviewGroups } from './preview';

export class AIController implements vscode.Disposable {
  readonly models: Models;
  private readonly tasks = new Map<string, AbortController>();
  private sequence = 0;

  constructor(context: vscode.ExtensionContext, private readonly workflow: CommitWorkflow,
    private readonly output: vscode.OutputChannel) {
    this.models = new Models(context);
  }

  dispose(): void {
    for (const task of this.tasks.values()) task.abort();
    this.tasks.clear();
  }

  async generate(ctx: Context, mode: Mode): Promise<void> {
    checkMode(mode);
    const preview = showPreview(mode);
    const name = basename(ctx.git.root);
    const request = ++this.sequence;
    // Only fixed stage names, error categories and numeric HTTP statuses enter the output channel.
    const log = (event: string) => this.output.appendLine(`[AI ${request} · ${mode}] ${event}`);
    const key = keyOf(ctx);
    this.tasks.get(key)?.abort('superseded');
    const task = new AbortController();
    this.tasks.set(key, task);
    const { signal } = task;
    const original = ctx.repo.inputBox.value;
    let selected = ctx.repo.ui.selected;
    let confirmed = !preview;
    const followFocus = () => mode !== 'draft' || !confirmed;
    const switched = () => { if (followFocus()) task.abort('switch'); };
    const events: vscode.Disposable[] = [
      ctx.api.onDidCloseRepository(repo => { if (repo.rootUri.toString() === key) task.abort('closed'); }),
      ctx.repo.ui.onDidChange(() => {
        if (ctx.repo.ui.selected) selected = true;
        else if (selected) switched();
      }),
      vscode.window.onDidChangeActiveTextEditor(editor => {
        if (!followFocus() || editor?.document.uri.scheme !== 'file') return;
        const other = ctx.api.getRepository(editor.document.uri);
        if (other && other.rootUri.toString() !== key) switched();
      }),
    ];
    const run = <T>(title: string, fn: () => Promise<T>) => vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `GitLume · ${name} · ${title}`, cancellable: true }, async (_, token) => {
        const sub = token.onCancellationRequested(() => task.abort());
        try {
          if (token.isCancellationRequested) task.abort();
          checkAbort(signal);
          return await fn();
        } finally { sub.dispose(); }
      });
    let stage = 'settings';
    try {
      log(preview ? 'start preview' : 'start direct');
      const initial = this.models.current();
      const prefs = preferences();
      stage = 'snapshot';
      const snapshot = await staged(ctx.git, signal);
      requireStaged(snapshot);
      checkAbort(signal);
      stage = 'profile';
      const profile = initial ?? await this.models.select();
      const url = endpoint(profile.baseUrl, prefs.localOnly);
      const guard = () => {
        checkAbort(signal);
        ensureOpen(ctx);
        if (this.tasks.get(key) !== task) throw new Cancelled();
        if (showPreview(mode) !== preview || JSON.stringify(this.models.current()) !== JSON.stringify(profile) ||
            JSON.stringify(preferences()) !== JSON.stringify(prefs)) {
          log('settings_changed');
          throw new UserError('模型、生成偏好或隐私设置已更改，请重新生成。');
        }
        checkMode(mode);
        if (ctx.repo.inputBox.value !== original) {
          log('input_changed');
          throw new UserError('输入框已修改，已保留当前内容。');
        }
      };
      const fresh = async () => {
        stage = 'revalidate';
        const current = await staged(ctx.git, signal);
        guard();
        ensureDraft(snapshot, current, original, ctx.repo.inputBox.value, !followFocus() || !selected || ctx.repo.ui.selected);
      };
      guard();
      stage = 'filter';
      const reviewed = await run('检查暂存差异', () => reviewDiff(ctx.git, snapshot, prefs, mode === 'split', signal));
      const payload = buildPayload(profile, prefs, snapshot.branch, reviewed.diff, mode);
      if (preview) {
        await fresh();
        stage = 'preview';
        log('awaiting_confirmation');
        await confirmRequest({ root: ctx.git.root, url, mode, total: snapshot.changes.length, reviewed, payload },
          signal, () => { confirmed = true; });
        log('confirmed');
      }
      stage = 'credentials';
      const apiKey = await this.models.secret(profile);
      const message = await run('正在生成提交说明', async () => {
        await fresh();
        stage = 'request';
        log('send');
        return complete(url, apiKey, payload, prefs.timeout, signal);
      });
      log('response_validated');
      await fresh();
      if (mode === 'split') {
        stage = 'groups';
        const proposed = validateGroups(message, reviewed.included, apiKey);
        const groups = await reviewGroups(snapshot.root, snapshot.changes, proposed, signal);
        if (apiKey && groups.some(group => group.message.includes(apiKey))) {
          throw new UserError('分组说明含有凭据信息，已放弃写入。');
        }
        await fresh();
        stage = 'split';
        await this.workflow.split(ctx, snapshot, groups, guard);
      } else if (mode === 'auto' || mode === 'autoPush') {
        stage = 'commit';
        await this.workflow.commit(ctx, snapshot, message, mode === 'autoPush', guard);
      } else {
        if (original.trim() && !this.workflow.isGenerated(ctx, original)) {
          stage = 'replace';
          const decision = await vscode.window.showInformationMessage(`${name} · 用生成的草稿替换已有提交说明？`,
            { modal: true, detail: message }, '替换草稿');
          if (decision !== '替换草稿') {
            log('replacement_declined');
            return;
          }
          await fresh();
        }
        stage = 'write';
        this.workflow.apply(ctx, snapshot, message);
        log('draft_written');
        vscode.window.setStatusBarMessage(`GitLume · 草稿已写入「${name}」的提交输入框。`, 5000);
      }
    } catch (error) {
      if (error instanceof Cancelled || error instanceof vscode.CancellationError) {
        if (signal.reason === 'closed') {
          log('repository_closed');
          throw new UserError('目标仓库已关闭，操作已停止。请重新选择仓库。');
        }
        if (signal.reason === 'switch' && confirmed) {
          log('repository_switched');
          throw new UserError('当前仓库已切换，操作已停止。请核对仓库状态。');
        }
        log(stage + (signal.reason === 'superseded' ? ' superseded' : ' cancelled'));
      } else if (error instanceof ModelError) {
        log(`${stage} ${error.reason}` + (error.status ? ` HTTP ${error.status}` : ''));
      } else {
        log(stage + ' failed');
      }
      throw error;
    } finally {
      if (this.tasks.get(key) === task) this.tasks.delete(key);
      events.forEach(event => event.dispose());
    }
  }
}
