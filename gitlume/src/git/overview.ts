import type { Uri } from 'vscode';

// 仅依赖概览视图用到的 vscode.git API v1 字段。
export interface Repository {
  readonly rootUri: Uri;
  readonly state: {
    readonly HEAD?: {
      readonly name?: string;
      readonly commit?: string;
      readonly upstream?: { remote: string; name: string };
      readonly ahead?: number;
      readonly behind?: number;
    };
    readonly indexChanges: readonly { uri: Uri }[];
  };
}

export async function selectRepository(
  repositories: readonly Repository[],
  root: Uri | undefined,
  pick: (choices: readonly Repository[]) => Thenable<Repository | undefined>,
): Promise<Repository | undefined> {
  // 来自 SCM 标题栏的目标已关闭时，不能退回到另一个仓库。
  if (root) {
    return repositories.find(repo => repo.rootUri.toString() === root.toString());
  }
  return repositories.length > 1 ? pick(repositories) : repositories[0];
}

export function formatOverview({ rootUri, state }: Repository): string {
  const head = state.HEAD;
  const branch = head?.name ?? (head?.commit ? '分离 HEAD' : '暂时不可用');
  const commit = head?.commit?.slice(0, 12) ?? (head?.name ? '尚无提交' : '未知');
  const lines = [
    `仓库  ${rootUri.fsPath}`,
    `分支  ${branch}`,
    `HEAD  ${commit}`,
    `已暂存  ${state.indexChanges.length} 项`,
  ];
  if (head?.upstream) {
    const { remote, name } = head.upstream;
    lines.push(`上游  ${remote}/${name}  ↑${head.ahead ?? '?'} ↓${head.behind ?? '?'}`);
  } else if (head?.name) {
    lines.push('上游  未设置');
  }
  return lines.join('\n');
}
