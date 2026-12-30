import * as path from 'node:path';
import { lstat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { Cancelled, UserError, gitPath } from '../git/client';
import { changePath, nestedPaths } from '../git/types';
import { ensureOpen, keyOf, type Context } from '../git/repositories';
import {
  ensureSame, readIndex, requireStaged, sameChanges, staged, unstagePaths, WriteQueue, type IndexState,
} from './state';
import { establishUpstream, preparePush, upstream, verifyPush, type Target } from './push';
import { commitGroup, type Group } from './split';

function commitOptions(ctx: Context) {
  const config = vscode.workspace.getConfiguration('git', ctx.repo.rootUri);
  return { sign: config.get('enableCommitSigning', false), requireUserConfig: config.get('requireGitUserConfig', true) };
}

const name = (ctx: Context) => path.basename(ctx.git.root);

export class CommitWorkflow implements vscode.Disposable {
  private readonly queue = new WriteQueue();
  private readonly drafts = new Map<string, { state: IndexState; generated?: string; sub: vscode.Disposable }>();

  dispose(): void {
    for (const entry of this.drafts.values()) entry.sub.dispose();
    this.drafts.clear();
  }

  private forget(ctx: Context): void {
    const key = keyOf(ctx);
    this.drafts.get(key)?.sub.dispose();
    this.drafts.delete(key);
  }

  isGenerated(ctx: Context, value: string): boolean {
    const draft = this.drafts.get(keyOf(ctx));
    if (!draft) return false;
    // Keep checking the staged snapshot on submit, even after the draft was edited.
    if (draft.generated !== value) draft.generated = undefined;
    return draft.generated === value;
  }

  apply(ctx: Context, snapshot: IndexState, message: string): void {
    ensureOpen(ctx);
    this.forget(ctx);
    ctx.repo.inputBox.value = message;
    const commit = ctx.repo.onDidCommit(() => this.forget(ctx));
    const close = ctx.api.onDidCloseRepository(repo => {
      if (repo.rootUri.toString() === keyOf(ctx)) this.forget(ctx);
    });
    this.drafts.set(keyOf(ctx), { state: snapshot, generated: message, sub: vscode.Disposable.from(commit, close) });
  }

  async stage(ctx: Context, undo: boolean): Promise<void> {
    const { repo, git } = ctx;
    const read = undo ? staged : readIndex;
    const snapshot = await read(git);
    const choices = undo ? snapshot.changes.map(change => {
      const paths = unstagePaths(change);
      return { label: paths.join(' → '), paths };
    }) : Array.from(new Set([...repo.state.workingTreeChanges, ...repo.state.untrackedChanges]
      .map(c => gitPath(git.root, c.uri.fsPath)))).map(file => ({ label: file, paths: [file] }));
    if (!choices.length) throw new UserError(undo ? '当前没有已暂存的文件。' : '当前没有可暂存的文件。');
    const selected = await vscode.window.showQuickPick(choices, {
      canPickMany: true,
      title: `${name(ctx)} · ${undo ? '取消暂存' : '暂存'}整个文件`,
      placeHolder: '只处理所选文件。若要暂存部分代码，请使用原生差异编辑器。',
    });
    if (!selected?.length) return;
    const paths = new Set(selected.flatMap(item => item.paths));
    const related = nestedPaths(choices.flatMap(item => item.paths));
    if (related.some(([parent, child]) => paths.has(parent) !== paths.has(child))) {
      throw new UserError('文件与同名目录互换时，选择单项也会影响其他路径。请一并选择相关项或在源代码管理中处理。');
    }
    await this.queue.run(keyOf(ctx), async () => {
      const files = [...paths].map(file => path.join(git.root, file));
      if (!undo) {
        // A deleted file can become a directory while the picker is open.
        // Adding that path recursively could include unlisted, untracked files.
        for (const file of files) {
          const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
          });
          if (stat?.isDirectory()) throw new UserError('所选路径包含目录，请在源代码管理中逐项核对后暂存。');
        }
      }
      ensureSame(snapshot, await read(git));
      ensureOpen(ctx);
      if (undo) await repo.revert(files);
      else await repo.add(files);
    });
  }

  async submit(ctx: Context, withPush: boolean): Promise<void> {
    const initial = await staged(ctx.git);
    requireStaged(initial);
    const draft = this.drafts.get(keyOf(ctx));
    if (draft) {
      try { ensureSame(draft.state, initial); }
      catch {
        const action = await vscode.window.showWarningMessage(
          '生成草稿后暂存区或分支发生了变化，本次未提交。',
          { modal: true, detail: '请重新生成。也可以保留输入框文字，解除草稿关联后手动核对再提交。' },
          '解除关联并保留文字');
        if (action) this.forget(ctx);
        return;
      }
    }
    const original = ctx.repo.inputBox.value;
    const message = original.trim() || (await vscode.window.showInputBox({
      title: `${name(ctx)} · 提交说明`, placeHolder: '输入提交说明，或按 Esc 返回源代码管理面板',
      ignoreFocusOut: true,
    }))?.trim();
    if (!message) return;
    const confirmation = await vscode.window.showInformationMessage(
      `提交 ${initial.changes.length} 项暂存更改到 ${initial.branch || '分离 HEAD'}？`,
      { modal: true, detail: `${ctx.git.root}\n\n${message}${withPush ? '\n\n提交后将单独确认推送目标。' : ''}` },
      '确认提交');
    if (!confirmation) return;
    await this.commit(ctx, initial, message, withPush, () => {
      if (ctx.repo.inputBox.value !== original) throw new UserError('输入框已变化，请重新核对后再提交。');
    });
  }

  async commit(ctx: Context, initial: IndexState, message: string, withPush: boolean, guard: () => void): Promise<void> {
    await this.queue.run(keyOf(ctx), async () => {
      requireStaged(initial);
      const original = ctx.repo.inputBox.value;
      const head = await commitGroup(ctx.git, initial, initial.changes, message, commitOptions(ctx), () => {
        ensureOpen(ctx);
        guard();
      });
      if (ctx.repo.inputBox.value === original) {
        ctx.repo.inputBox.value = '';
        this.forget(ctx);
      }
      try {
        await ctx.repo.status();
      } catch {
        throw new UserError('本地提交已创建，但源代码管理刷新失败。请刷新后核对，未执行推送。');
      }
      if (withPush) await this.pushNow(ctx, head);
      else void vscode.window.showInformationMessage(`${name(ctx)} · 已提交 ${head.slice(0, 8)}。`);
    });
  }

  async push(ctx: Context): Promise<void> {
    await this.queue.run(keyOf(ctx), () => this.pushNow(ctx));
  }

  private async pushNow(ctx: Context, expectedHead?: string): Promise<void> {
    ensureOpen(ctx);
    const { git, repo } = ctx;
    const local = await git.branch();
    if (!local || !await git.head()) throw new UserError('分离 HEAD 或空分支无法推送，请先切换到有提交的本地分支。');
    let chosen: Target | undefined;
    if (!await upstream(git, local)) {
      const remotes = (await git.text(['remote'])).split('\n').filter(Boolean);
      if (!remotes.length) throw new UserError('仓库未配置远端。本地提交会保留。');
      const remote = await vscode.window.showQuickPick(remotes, { title: '选择要建立上游的远端' });
      if (!remote) return;
      const branch = await vscode.window.showInputBox({
        title: '输入目标分支名称', value: local, ignoreFocusOut: true,
        prompt: `推送成功后将跟踪 ${remote} 上的目标分支。`,
      });
      if (!branch) return;
      chosen = { remote, branch };
    }
    const plan = await preparePush(git, chosen);
    if (plan.local !== local || (expectedHead && plan.head !== expectedHead)) {
      throw new UserError('当前分支或提交已变化，已停止推送。');
    }
    const count = plan.ahead === undefined ? '未知（本地没有目标分支的跟踪记录）' : plan.ahead + ' 个';
    const dest = plan.remote + '/' + plan.branch;
    const confirmed = await vscode.window.showWarningMessage(
      `将 ${local} 推送到 ${dest}？`, {
        modal: true,
        detail: [
          git.root, `本地提交  ${plan.head.slice(0, 12)}`, `预计推送  ${count}，包含此前未推送的提交。`,
          plan.behind ? `本地记录显示落后 ${plan.behind} 个提交，普通推送可能被拒绝。` : '数量根据本地记录计算，远端可能已有更新。',
          plan.followTags ? '已启用 push.followTags，Git 还可能推送此分支历史中远端缺少的附注标签。' : '',
          plan.setUpstream ? '推送成功后将建立上游跟踪。' : '',
        ].filter(Boolean).join('\n'),
      }, '确认推送');
    if (!confirmed) return;
    verifyPush(plan, await preparePush(git, chosen));
    ensureOpen(ctx);
    try {
      await repo.push(plan.remote, plan.refspec, false);
    } catch {
      throw new UserError('推送失败，本地提交已保留。请检查远端更新和凭据，然后使用「GitLume: 推送」单独重试。');
    }
    try {
      if (plan.setUpstream) {
        await establishUpstream(git, plan);
        await repo.status();
      }
      // A push that skipped the superproject can still exit successfully.
      const target = await upstream(git, plan.local);
      if (!target?.tracking || target.remote !== plan.remote || target.branch !== plan.branch ||
          await git.text(['rev-parse', '--verify', target.tracking]) !== plan.head) {
        throw new UserError('上游跟踪引用与已确认提交不符。');
      }
    } catch {
      throw new UserError(`无法确认 ${dest} 已更新到所选提交。请核对远端分支和本地上游设置。`);
    }
    void vscode.window.showInformationMessage(`已推送到 ${dest}。`);
  }

  async split(ctx: Context, initial: IndexState, groups: Group[], guard: () => void): Promise<void> {
    await this.queue.run(keyOf(ctx), async () => {
      const remaining = new Set(initial.changes);
      let head = initial.head;
      let completed = 0;
      for (const [i, group] of groups.entries()) {
        const chosen = group.files.map(n => initial.changes[n]);
        const approved = await vscode.window.showInformationMessage(
          `${name(ctx)} · 第 ${i + 1}/${groups.length} 组 · ${initial.branch || '分离 HEAD'}`,
          { modal: true, detail: [group.message, '', ...chosen.map(changePath)].join('\n') },
          '提交此组', '跳过此组');
        if (!approved) throw new Cancelled();
        if (approved === '跳过此组') continue;
        const current = await staged(ctx.git);
        if (current.head !== head || current.branch !== initial.branch || !sameChanges(current.changes, [...remaining])) {
          throw new UserError('分支或暂存区已变化，已停止剩余分组。');
        }
        const paths = new Set(chosen.map(changePath));
        const items = current.changes.filter(c => paths.has(changePath(c)));
        if (!sameChanges(items, chosen)) throw new UserError('暂存的改名关系发生变化，请重新生成分组。');
        head = await commitGroup(ctx.git, current, items, group.message, commitOptions(ctx), () => {
          ensureOpen(ctx);
          guard();
        });
        chosen.forEach(change => remaining.delete(change));
        completed++;
        // The input still contains the original draft. Let submit detect its stale snapshot.
        await ctx.repo.status();
      }
      void vscode.window.showInformationMessage(`已完成 ${completed} 个分组提交，暂存区剩余 ${remaining.size} 项。`);
    });
  }
}
