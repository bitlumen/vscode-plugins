import * as vscode from 'vscode';
import { Git, UserError, Cancelled, gitPath } from './client';
import { type Repository, selectRepository } from './overview';
import type { Scope } from './types';

export interface Repo extends Repository {
  readonly inputBox: { value: string };
  readonly ui: { selected: boolean; onDidChange: vscode.Event<void> };
  readonly onDidCommit: vscode.Event<void>;
  readonly state: Repository['state'] & {
    readonly onDidChange: vscode.Event<void>;
    readonly remotes: readonly { name: string; fetchUrl?: string; pushUrl?: string }[];
    readonly mergeChanges: readonly unknown[];
    readonly rebaseCommit?: unknown;
    readonly workingTreeChanges: readonly { uri: vscode.Uri }[];
    readonly untrackedChanges: readonly { uri: vscode.Uri }[];
  };
  status(): Promise<void>;
  commit(message: string, options: { all: false; signCommit?: boolean; useEditor?: boolean }): Promise<void>;
  push(remote: string, refspec: string, setUpstream: boolean): Promise<void>;
  add(paths: string[]): Promise<void>;
  revert(paths: string[]): Promise<void>;
}

interface GitApi {
  state: 'uninitialized' | 'initialized';
  onDidChangeState: vscode.Event<string>;
  repositories: Repo[];
  git: { path: string };
  getRepository(uri: vscode.Uri): Repo | null;
  onDidCloseRepository: vscode.Event<Repo>;
}
interface GitExtension {
  enabled: boolean;
  getAPI(version: 1): GitApi;
}

export type Source = { rootUri?: vscode.Uri; resourceUri?: vscode.Uri } | vscode.Uri | undefined;
export type Context = { git: Git; repo: Repo; api: GitApi };

export function isOpen({ api, repo }: Context): boolean {
  return api.repositories.some(r => r.rootUri.toString() === repo.rootUri.toString());
}

export function ensureOpen(ctx: Context): void {
  if (!isOpen(ctx)) throw new UserError('所选 Git 仓库已关闭，请重新选择。');
}

export function resourceUri(source: Source): vscode.Uri | undefined {
  return source instanceof vscode.Uri ? source : source?.resourceUri;
}

export async function getApi(): Promise<GitApi> {
  const ext = await vscode.extensions.getExtension<GitExtension>('vscode.git')?.activate();
  if (!ext?.enabled) throw new UserError('请启用 VS Code 内置 Git 扩展及 git.enabled 设置。');
  const api = ext.getAPI(1);
  if (api.state !== 'initialized') {
    await new Promise<void>((resolve, reject) => {
      const sub = api.onDidChangeState(state => {
        if (state !== 'initialized') return;
        clearTimeout(timer);
        sub.dispose();
        resolve();
      });
      const timer = setTimeout(() => {
        sub.dispose();
        reject(new UserError('Git 正在初始化，请稍后重试。'));
      }, 15_000);
    });
  }
  return api;
}

export async function contextFor(source?: Source): Promise<Context> {
  const api = await getApi();
  if (!api.repositories.length) throw new UserError('请先打开包含 Git 仓库的文件夹。');
  const uri = resourceUri(source);
  let repo: Repo | undefined;
  if (uri) {
    if (uri.scheme !== 'file') throw new UserError('请选择工作树内的本地文件。');
    repo = api.getRepository(uri) ?? undefined;
  } else {
    const root = (source as { rootUri?: vscode.Uri } | undefined)?.rootUri;
    repo = await selectRepository(api.repositories, root, async list => {
      const picked = await vscode.window.showQuickPick(
        list.map(repository => ({ label: repository.rootUri.fsPath, repository })),
        { placeHolder: '选择 Git 仓库', ignoreFocusOut: true });
      return picked?.repository;
    }) as Repo | undefined;
    if (!repo && !root) throw new Cancelled();
  }
  if (!repo || repo.rootUri.scheme !== 'file') throw new UserError('未找到对应的本地 Git 仓库。');
  const ctx = { repo, git: new Git(repo.rootUri.fsPath, api.git.path), api };
  ensureOpen(ctx);
  return ctx;
}

export async function chooseScope(source: Source, folder = false): Promise<{ ctx: Context; scope: Scope }> {
  let uri = resourceUri(source);
  if (!uri && !folder && vscode.window.activeTextEditor?.document.uri.scheme === 'file') {
    uri = vscode.window.activeTextEditor.document.uri;
  }
  if (!uri) {
    const selected = await vscode.window.showOpenDialog({
      canSelectFiles: !folder, canSelectFolders: folder, canSelectMany: false,
      openLabel: folder ? '查看目录历史' : '选择文件',
    });
    uri = selected?.[0];
  }
  if (!uri) throw new Cancelled();
  const ctx = await contextFor(uri);
  const stat = await vscode.workspace.fs.stat(uri);
  return { ctx, scope: { path: gitPath(ctx.git.root, uri.fsPath), directory: !!(stat.type & vscode.FileType.Directory) } };
}

export function report(error: unknown): void {
  if (error instanceof Cancelled || error instanceof vscode.CancellationError) return;
  const message = error instanceof UserError ? error.message : '无法完成操作，请检查仓库状态和 Git 输出。';
  void vscode.window.showErrorMessage('GitLume · ' + message);
}

export function keyOf(ctx: Context): string {
  return ctx.repo.rootUri.toString();
}
