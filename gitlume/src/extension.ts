import * as vscode from 'vscode';
import { formatOverview } from './git/overview';
import { type Source, chooseScope, contextFor, report } from './git/repositories';
import { UserError } from './git/client';
import { logPage } from './git/history';
import { HistoryPanels } from './history/panel';
import { BlameController, type LineContext } from './blame/controller';
import { chooseOptions } from './blame/options';
import { CommitWorkflow } from './commit/workflow';
import { AIController } from './ai/controller';

export function activate(context: vscode.ExtensionContext): void {
  context.globalState.setKeysForSync(['gitlume.activeProfile', 'gitlume.changeView']);
  const output = vscode.window.createOutputChannel('GitLume');
  let overview: vscode.OutputChannel | undefined;
  const panels = new HistoryPanels(context.extensionUri, context.globalState);
  const blame = new BlameController(panels);
  const workflow = new CommitWorkflow();
  const ai = new AIController(context, workflow, output);
  context.subscriptions.push(output, panels, blame, ai, workflow);

  function register<A extends unknown[]>(name: string, handler: (...args: A) => Promise<void> | void): void {
    context.subscriptions.push(vscode.commands.registerCommand('gitlume.' + name, async (...args: A) => {
      try {
        await handler(...args);
      } catch (error) {
        report(error);
      }
    }));
  }

  register('manageModels', () => ai.models.manage());
  register('selectModel', async () => { await ai.models.select(); });
  const modes = {
    generateMessage: 'draft', regenerateMessage: 'draft', aiCommit: 'auto',
    aiCommitAndPush: 'autoPush', splitCommit: 'split',
  } as const;
  for (const [command, mode] of Object.entries(modes)) {
    register(command, async (source?: Source) => ai.generate(await contextFor(source), mode));
  }
  register('stage', async (source?: Source) => workflow.stage(await contextFor(source), false));
  register('unstage', async (source?: Source) => workflow.stage(await contextFor(source), true));
  register('commit', async (source?: Source) => workflow.submit(await contextFor(source), false));
  register('commitAndPush', async (source?: Source) => workflow.submit(await contextFor(source), true));
  register('push', async (source?: Source) => workflow.push(await contextFor(source)));
  register('toggleFileBlame', (target?: LineContext) => blame.toggleFile(target));
  register('showFileBlame', (target: LineContext) => blame.toggleFile(target, true));
  register('hideFileBlame', (target: LineContext) => blame.toggleFile(target, false));
  register('blameOptions', chooseOptions);
  const lineCommands = {
    blameDiff: 'diff', blameDetails: 'detail', blameGraph: 'graph', blameCopy: 'copy', blameHistory: 'history',
  } as const;
  for (const [command, action] of Object.entries(lineCommands)) {
    register(command, (target: LineContext) => blame.lineAction(target, action));
  }
  register('toggleLineBlame', () => blame.toggleLine());
  register('lineHistory', () => blame.locate(false));
  register('lineGraph', () => blame.locate(true));
  register('showRepository', async (source?: Source) => {
    const { repo } = await contextFor(source);
    // The interactive overview includes local paths. Keep it separate from diagnostics.
    if (!overview) {
      overview = vscode.window.createOutputChannel('GitLume · 仓库概览');
      context.subscriptions.push(overview);
    }
    overview.replace(formatOverview(repo));
    overview.show(true);
  });
  register('showHistory', async (source?: Source) => {
    const { ctx, scope } = await chooseScope(source);
    panels.open(ctx, scope);
  });
  register('folderHistory', async () => {
    const { ctx, scope } = await chooseScope(undefined, true);
    panels.open(ctx, scope);
  });
  register('openGraph', async (source?: Source) => panels.open(await contextFor(source)));
  register('locateInGraph', async (source?: Source) => {
    const { ctx, scope } = await chooseScope(source);
    const head = await ctx.git.head();
    const page = await logPage(ctx.git, head ? [head] : [], scope, { offset: 0 }, 1);
    if (!page.items.length) throw new UserError('当前分支没有此路径的历史记录。');
    panels.open(ctx, undefined, page.items[0].id, scope.path);
  });
  register('findCommit', async (source?: Source) => {
    const ctx = await contextFor(source);
    const prefix = await vscode.window.showInputBox({
      title: '在提交图中定位', prompt: '输入至少 7 位提交 ID',
      validateInput: text => /^[0-9a-f]{7,64}$/i.test(text.trim()) ? undefined : '请输入 7 至 64 位十六进制字符。',
    });
    if (!prefix) return;
    const id = await ctx.git.text(['rev-parse', '--quiet', '--verify', prefix.trim() + '^{commit}'], { allow: [1] });
    if (!id) throw new UserError('提交 ID 不存在或不唯一。');
    panels.open(ctx, undefined, id);
  });
}
