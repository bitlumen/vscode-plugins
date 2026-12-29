import * as vscode from 'vscode';
import { type Context, ensureOpen, keyOf } from '../git/repositories';
import { Cancelled, UserError, checkAbort } from '../git/client';
import { ensureDraft, requireStaged, staged } from '../commit/state';
import { validateGroups } from '../commit/split';
import type { CommitWorkflow } from '../commit/workflow';
import { reviewDiff } from './diff';
import { buildPayload, complete, endpoint, type Mode } from './model';
import { Models, checkMode, preferences } from './settings';
import { confirmRequest, reviewGroups } from './preview';

export class AIController implements vscode.Disposable {
  readonly models: Models;
  private readonly tasks = new Map<string, AbortController>();

  constructor(context: vscode.ExtensionContext, private readonly workflow: CommitWorkflow) {
    this.models = new Models(context);
  }

  dispose(): void {
    for (const task of this.tasks.values()) task.abort();
    this.tasks.clear();
  }

  async generate(ctx: Context, mode: Mode): Promise<void> {
    checkMode(mode);
    const key = keyOf(ctx);
    this.tasks.get(key)?.abort();
    const task = new AbortController();
    this.tasks.set(key, task);
    const { signal } = task;
    const original = ctx.repo.inputBox.value;
    const selected = ctx.repo.ui.selected;
    const events: vscode.Disposable[] = [
      ctx.api.onDidCloseRepository(repo => { if (repo.rootUri.toString() === key) task.abort(); }),
      ctx.repo.ui.onDidChange(() => { if (selected && !ctx.repo.ui.selected) task.abort(); }),
      vscode.window.onDidChangeActiveTextEditor(editor => {
        if (editor?.document.uri.scheme !== 'file') return;
        const other = ctx.api.getRepository(editor.document.uri);
        if (other && other.rootUri.toString() !== key) task.abort();
      }),
    ];
    const run = <T>(title: string, fn: () => Promise<T>) => vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (_, token) => {
        const sub = token.onCancellationRequested(() => task.abort());
        try { return await fn(); } finally { sub.dispose(); }
      });
    try {
      const snapshot = await staged(ctx.git, signal);
      requireStaged(snapshot);
      const profile = this.models.current() ?? await this.models.select();
      const prefs = preferences();
      const url = endpoint(profile.baseUrl, prefs.localOnly);
      const guard = () => {
        checkAbort(signal);
        ensureOpen(ctx);
        if (this.tasks.get(key) !== task) throw new Cancelled();
        if (JSON.stringify(this.models.current()) !== JSON.stringify(profile) ||
            JSON.stringify(preferences()) !== JSON.stringify(prefs)) {
          throw new UserError('模型或隐私配置已更改，请重新生成。');
        }
        checkMode(mode);
        if (ctx.repo.inputBox.value !== original) throw new UserError('输入框已修改，已保留当前内容。');
      };
      const fresh = async () => {
        const current = await staged(ctx.git, signal);
        guard();
        ensureDraft(snapshot, current, original, ctx.repo.inputBox.value, !selected || ctx.repo.ui.selected);
      };
      const reviewed = await run('GitLume · 检查暂存差异', () => reviewDiff(ctx.git, snapshot, prefs, mode === 'split', signal));
      const payload = buildPayload(profile, prefs, snapshot.branch, reviewed.diff, mode);
      await fresh();
      await confirmRequest({ root: ctx.git.root, url, mode, total: snapshot.changes.length, reviewed, payload }, signal);
      const apiKey = await this.models.secret(profile);
      await fresh();
      const message = await run('GitLume · 正在生成提交说明', () => complete(url, apiKey, payload, prefs.timeout, signal));
      await fresh();
      if (mode === 'split') {
        const proposed = validateGroups(message, reviewed.included, apiKey);
        const groups = await reviewGroups(snapshot.root, snapshot.changes, proposed, signal);
        if (apiKey && groups.some(group => group.message.includes(apiKey))) {
          throw new UserError('分组说明含有凭据信息，已放弃写入。');
        }
        await fresh();
        await this.workflow.split(ctx, snapshot, groups, guard);
      } else if (mode === 'auto' || mode === 'autoPush') {
        await this.workflow.commit(ctx, snapshot, message, mode === 'autoPush', guard);
      } else {
        if (original.trim()) {
          const decision = await vscode.window.showInformationMessage('用生成的草稿替换已有提交说明？',
            { modal: true, detail: message }, '替换草稿');
          if (!decision) return;
          await fresh();
        }
        this.workflow.apply(ctx, snapshot, message);
        await vscode.commands.executeCommand('workbench.view.scm');
        vscode.window.setStatusBarMessage('GitLume · 草稿已写入源代码管理，可编辑后提交。', 4000);
      }
    } finally {
      if (this.tasks.get(key) === task) this.tasks.delete(key);
      events.forEach(event => event.dispose());
    }
  }
}
