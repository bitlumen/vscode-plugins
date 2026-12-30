import * as vscode from 'vscode';
import { Completion } from './completion';
import { NextEdit } from './nextEdit';
import { Service } from './service';
import { setupCommands } from './setup';

export function activate(context: vscode.ExtensionContext): void {
  const service = new Service(context.secrets);
  const completion = new Completion(service);
  const next = new NextEdit(service);
  function reload(): void {
    service.reload();
    completion.reset();
    next.reset();
  }
  context.subscriptions.push(
    service, completion, next, setupCommands(context.secrets, service),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('editlume')) reload();
    }),
    context.secrets.onDidChange(reload),
    vscode.commands.registerCommand('editlume.togglePause', () => {
      service.paused = !service.paused;
      reload();
    }),
    vscode.commands.registerCommand('editlume.showStats', () => service.showStats()),
    vscode.commands.registerCommand('editlume.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`)),
  );
}
