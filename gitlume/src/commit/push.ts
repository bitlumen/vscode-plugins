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
  recurseSubmodules: 'no' | 'check';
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

async function submodulePolicy(git: Git): Promise<PushPlan['recurseSubmodules']> {
  // Git applies both keys in config order, including values inherited from other files.
  const values = await git.text(['config', '--null', '--get-regexp', '^(push\\.recursesubmodules|submodule\\.recurse)$'],
    { allow: [1] });
  const last = values.split('\0').filter(Boolean).at(-1)?.toLowerCase();
  if (!last || /\n(?:no|false|0|off)?$/.test(last)) return 'no';
  if (last === 'push.recursesubmodules\ncheck') return 'check';
  throw new UserError('当前 Git 设置可能推送子模块或跳过主仓库。请在终端核对后推送，或将 push.recurseSubmodules 设为 check 或 no。');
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
  const [urls, mirror, followTags, recurseSubmodules] = await Promise.all([
    git.text(['remote', 'get-url', '--push', '--all', remote]),
    git.text(['config', '--bool', '--get', 'remote.' + remote + '.mirror'], { allow:[1] }),
    git.text(['config', '--bool', '--get', 'push.followTags'], { allow: [1] }),
    submodulePolicy(git),
  ]);
  if (!urls || urls.includes('\n') || mirror === 'true') throw new UserError('仅支持有一个推送地址的普通远端。');
  const expected = upstreamTarget?.remote === remote && upstreamTarget.branch === branch;
  if (upstreamTarget && !expected) throw new UserError('上游分支已变化，请重新核对后推送。');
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
    followTags: followTags === 'true', recurseSubmodules,
    // A plain hex source can also match a branch of that name. Force a revision expression.
    refspec: `${head}^{commit}:refs/heads/${branch}`,
    destination: createHash('sha256').update(urls).digest('hex'),
  };
}

// Git cannot infer a tracking branch from a commit ID passed to push -u.
export async function establishUpstream(git: Git, plan: PushPlan): Promise<void> {
  const current = await preparePush(git, plan);
  if (current.local !== plan.local || current.head !== plan.head || current.tip !== plan.head ||
      current.destination !== plan.destination) throw new UserError('推送后仓库状态已变化。');
  if (current.setUpstream) {
    await git.text(['branch', `--set-upstream-to=refs/remotes/${plan.remote}/${plan.branch}`, '--', plan.local], { write: true });
  }
}

export function verifyPush(before: PushPlan, now: PushPlan): void {
  if (JSON.stringify(before) !== JSON.stringify(now)) {
    throw new UserError('等待确认期间推送目标、范围或本地提交发生变化，请重新核对后推送。');
  }
}
