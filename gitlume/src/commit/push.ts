import { createHash } from 'node:crypto';
import { Git, UserError } from '../git/client';
import { verifyIdle } from './state';

export interface Target { remote: string; branch: string; tracking?: string }
export interface PushPlan {
  root: string;
  head: string;
  local: string;
  remote: string;
  branch: string;
  setUpstream: boolean;
  followTags: boolean;
  ahead?: number;
  behind?: number;
  tip: string;
  refspec: string;
  destination: string;
}

export async function upstream(git: Git, local: string): Promise<Target | undefined> {
  if (!local) return;
  const info = await git.text(['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)',
    'refs/heads/' + local]);
  const [remote, remoteRef, tracking] = info.split('\0');
  if (!remote || remote === '.' || !remoteRef?.startsWith('refs/heads/')) return;
  return { remote, branch: remoteRef.slice('refs/heads/'.length), tracking };
}

export async function preparePush(git: Git, chosen?: Target): Promise<PushPlan> {
  const [local, head, remotes] = await Promise.all([
    git.branch(), git.head(), git.text(['remote']), verifyIdle(git),
  ]);
  if (!local || !head) throw new UserError('分离 HEAD 或空分支无法推送，请先切换到有提交的本地分支。');
  const upstreamTarget = await upstream(git, local);
  const target = chosen ?? upstreamTarget;
  if (!target) throw new UserError('尚未设置上游，请先选择远端和目标分支。');
  const { remote, branch } = target;
  if (!remotes.split('\n').includes(remote) || remote.startsWith('-') || !remote || !branch || branch.startsWith('-')) {
    throw new UserError('远端或目标分支无效。');
  }
  await git.text(['check-ref-format', 'refs/heads/' + branch]);
  const [urls, mirror, followTags] = await Promise.all([
    git.text(['remote', 'get-url', '--push', '--all', remote]),
    git.text(['config', '--bool', '--get', 'remote.' + remote + '.mirror'], { allow:[1] }),
    git.text(['config', '--bool', '--get', 'push.followTags'], { allow: [1] }),
  ]);
  if (!urls || urls.includes('\n') || mirror === 'true') throw new UserError('仅支持有一个推送地址的普通远端。');
  const expected = upstreamTarget?.remote === remote && upstreamTarget.branch === branch;
  const ref = (expected && upstreamTarget?.tracking) || 'refs/remotes/' + remote + '/' + branch;
  const tip = await git.text(['rev-parse', '--verify', '--quiet', ref], { allow: [1] });
  let ahead: number | undefined;
  let behind: number | undefined;
  if (tip) {
    [ahead, behind] = (await git.text(['rev-list', '--count', '--left-right', head + '...' + tip, '--']))
      .split(/\s+/).map(Number);
  }
  return {
    root: git.root, local, head, remote, branch, tip, ahead, behind, setUpstream: !expected,
    followTags: followTags === 'true',
    refspec: `refs/heads/${local}:refs/heads/${branch}`,
    destination: createHash('sha256').update(urls).digest('hex'),
  };
}

export function verifyPush(before: PushPlan, now: PushPlan): void {
  if (JSON.stringify(before) !== JSON.stringify(now)) {
    throw new UserError('等待确认期间推送目标、范围或本地提交发生变化，请重新核对后推送。');
  }
}
