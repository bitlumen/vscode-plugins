import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { Git, UserError, checkOid } from '../git/client';
import { changesBetween, parseChanges } from '../git/history';
import { changePath, type Change } from '../git/types';

export type IndexState = {
  root: string;
  branch: string;
  head: string;
  fingerprint: string;
  changes: Change[];
};

export async function verifyIdle(git: Git, signal?: AbortSignal): Promise<void> {
  const dir = await git.text(['rev-parse', '--absolute-git-dir'], { signal });
  const files = await readdir(dir);
  const busy = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock'];
  if (busy.some(name => files.includes(name))) {
    throw new UserError('仓库正在合并、变基或写入索引，请先在源代码管理中处理。');
  }
}

export async function staged(git: Git, signal?: AbortSignal): Promise<IndexState> {
  const [state] = await Promise.all([readIndex(git, signal), verifyIdle(git, signal)]);
  if (state.changes.some(change => change.status === 'U')) throw new UserError('请先解决合并冲突。');
  return state;
}

/** Staging a conflict resolution needs a snapshot even while a merge is in progress. */
export async function readIndex(git: Git, signal?: AbortSignal): Promise<IndexState> {
  const [head, branch] = await Promise.all([git.head(signal), git.branch(signal)]);
  const raw = await git.raw(['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-ext-diff',
    '--no-textconv', '--ignore-submodules=none', '-M', ...(head ? [checkOid(head)] : []), '--'], { signal });
  const changes = parseChanges(raw.toString('utf8'));
  return {
    root: git.root, head, branch, changes,
    fingerprint: createHash('sha256').update(raw).digest('hex'),
  };
}

export function requireStaged(state: IndexState): void {
  if (!state.changes.length) throw new UserError('没有已暂存的变更，请先暂存要提交的文件或代码块。');
}

/** A staged rename is a deletion plus an addition. A copy only affects its destination. */
export function unstagePaths(change: Change): string[] {
  return change.status.startsWith('R') && change.before && change.after
    ? [change.before.path, change.after.path] : [changePath(change)];
}

export function ensureSame(a: IndexState, b: IndexState): void {
  if (a.root !== b.root || a.branch !== b.branch || a.head !== b.head || a.fingerprint !== b.fingerprint) {
    throw new UserError('仓库、分支或暂存内容已变化。请重新检查变更后再操作。');
  }
}

export function ensureDraft(a: IndexState, b: IndexState, input: string, current: string, active: boolean): void {
  ensureSame(a, b);
  if (!active || input !== current) throw new UserError('输入框或当前仓库已变化，已保留原文并停止此次操作。');
}

// Compare the actual tree transition to the approved paths even if a hook or another Git process ran.
export async function verifyCommit(git: Git, state: IndexState, approved = state.changes): Promise<string> {
  const [head, branch] = await Promise.all([git.head(), git.branch()]);
  if (!head || head === state.head || branch !== state.branch) {
    throw new UserError('提交后的分支状态异常，请核对本地历史。已停止后续操作。');
  }
  const parentIds = await git.text(['show', '-s', '--format=%P', checkOid(head), '--']);
  const actual = await changesBetween(git, state.head, head);
  if (parentIds !== state.head || !sameChanges(actual, approved)) {
    throw new UserError('提交已创建，但内容与确认的暂存快照不同。请检查本地提交，已停止后续操作。');
  }
  return head;
}

export function sameChanges(a: Change[], b: Change[]): boolean {
  const normalized = (items: Change[]) => items.flatMap(c => [
    ...(c.before ? [JSON.stringify(['-', c.before.path, c.before.mode, c.before.oid])] : []),
    ...(c.after ? [JSON.stringify(['+', c.after.path, c.after.mode, c.after.oid])] : []),
  ]).sort();
  const x = normalized(a);
  const y = normalized(b);
  return x.length === y.length && x.every((item, i) => item === y[i]);
}

export class WriteQueue {
  private pending = new Map<string, Promise<void>>();

  async run<T>(root: string, job: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(root) ?? Promise.resolve();
    const next = previous.then(job);
    const done = next.then(() => {}, () => {});
    this.pending.set(root, done);
    try {
      return await next;
    } finally {
      if (this.pending.get(root) === done) this.pending.delete(root);
    }
  }
}
