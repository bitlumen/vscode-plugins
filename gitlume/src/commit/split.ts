import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { Git, UserError } from '../git/client';
import type { Change } from '../git/types';
import { ensureSame, staged, verifyCommit, type IndexState } from './state';

export interface Group {
  message: string;
  files: number[];
}

/** A model can refer only to the numbered, inspected changes that were sent to it. */
export function validateGroups(result: string, allowed: number[], apiKey?: string): Group[] {
  const invalid = () => new UserError('拆分结果无效。每项变更必须恰好属于一个分组，请重新生成。');
  let data: unknown;
  try {
    data = JSON.parse(result.replace(/^```(?:json)?\s*|\s*```$/gi, ''));
  } catch { throw invalid(); }
  const items = (data as { groups?: unknown })?.groups;
  if (!Array.isArray(items) || items.length < 2 || items.length > 50) throw invalid();
  const remaining = new Set(allowed);
  const groups = items.map(group => {
    if (typeof group?.message !== 'string' || !group.message.trim() || group.message.length > 5000 ||
        group.message.includes('\0') || !Array.isArray(group.files) || !group.files.length) throw invalid();
    if (apiKey && group.message.includes(apiKey)) throw new UserError('分组说明含有凭据信息，已放弃写入。');
    for (const id of group.files) {
      if (!Number.isInteger(id) || !remaining.delete(id)) throw invalid();
    }
    return { message: group.message.trim(), files: group.files as number[] };
  });
  if (remaining.size) throw invalid();
  return groups;
}

/**
 * Use a temporary index built directly from the selected staged blobs. Never stage
 * working-tree bytes or reset the user's index. On success, the committed entries
 * already match HEAD and the other entries remain staged in the original index.
 */
export async function commitGroup(git: Git, state: IndexState, changes: Change[], message: string,
  settings: { sign: boolean; requireUserConfig: boolean }, guard: () => void): Promise<string> {
  if (!message.trim() || !changes.length || changes.some(c => !state.changes.includes(c))) {
    throw new UserError('所选分组不在当前暂存快照中。');
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'gitlume-index-'));
  const indexFile = path.join(dir, 'index');
  const options = { indexFile, write: true };
  try {
    await git.raw(['read-tree', state.head || '--empty'], options);
    const removed = changes.flatMap(c => c.before && c.before.path !== c.after?.path
      ? [`0 ${'0'.repeat(c.before.oid.length)}\t${c.before.path}\0`] : []);
    const added = changes.flatMap(c => c.after
      ? [`${c.after.mode} ${c.after.oid}\t${c.after.path}\0`] : []);
    await git.raw(['update-index', '-z', '--index-info'], { ...options, input: removed.concat(added).join('') });
    const [tree, cleanup] = await Promise.all([
      git.text(['write-tree'], options),
      git.text(['config', '--get', 'commit.cleanup'], { allow: [1] }),
    ]);
    ensureSame(state, await staged(git));
    guard();
    try {
      const config = settings.requireUserConfig ? ['-c', 'user.useConfigOnly=true'] : [];
      // --edit runs a non-interactive guard. Keep the normal --file cleanup
      // semantics and never append the status or a verbose diff to the message.
      const mode = !cleanup || cleanup === 'default' || cleanup === 'scissors' ? 'whitespace' : cleanup;
      await git.raw([...config, 'commit', ...(settings.sign ? ['--gpg-sign'] : []),
        '--file=-', '--edit', '--no-status', '--no-verbose', '--cleanup=' + mode],
        { ...options, input: message, timeout: 0, commitGuard: { branch: state.branch, head: state.head, tree } });
    } catch {
      throw new UserError('提交失败，请检查分支或提交内容是否变化，以及 Git 用户信息、Hooks 和签名。已停止后续操作。');
    }
    return await verifyCommit(git, state, changes);
  } finally {
    // Only remove files from the private temporary index directory.
    for (const name of await readdir(dir)) {
      if (/^(index(?:\.lock)?|sharedindex\.[a-f0-9]+)$/.test(name)) await unlink(path.join(dir, name)).catch(() => {});
    }
    await rmdir(dir).catch(() => {});
  }
}
