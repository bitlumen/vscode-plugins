import * as vscode from 'vscode';
import { UserError } from '../git/client';
import { displaySettings, type DisplaySettings, type Field } from './model';

export function options(): DisplaySettings {
  const cfg = vscode.workspace.getConfiguration('gitlume.blame');
  return displaySettings(cfg.get('fields'), cfg.get('dateFormat'), cfg.get('background'));
}

export async function chooseOptions(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('gitlume.blame');
  const active = options();
  const fields: Record<Field, string> = { date: '日期', author: '作者', commit: '提交 ID' };
  const formats = { slash: 'YYYY/MM/DD', dash: 'YYYY-MM-DD', relative: '相对时间' };
  const colors = { time: '按提交时间', author: '按作者', off: '关闭' };
  const item = await vscode.window.showQuickPick([
    { label: '显示内容', description: active.fields.map(field => fields[field]).join('、'), key: 'fields' },
    { label: '日期格式', description: formats[active.format], key: 'dateFormat' },
    { label: '背景色', description: colors[active.background], key: 'background' },
  ], { title: 'GitLume · 整文件代码归属' });
  if (!item) return;
  let value: string[] | string;
  if (item.key === 'fields') {
    const selection = await vscode.window.showQuickPick(
      (Object.keys(fields) as Field[]).map(key => ({
        label: fields[key], key, picked: active.fields.includes(key),
      })), { title: '选择要显示的字段', canPickMany: true });
    if (!selection) return;
    if (!selection.length) throw new UserError('请至少保留一个归属字段。');
    value = selection.map(choice => choice.key);
  } else {
    const choices = item.key === 'dateFormat' ? formats : colors;
    const selection = await vscode.window.showQuickPick(Object.entries(choices).map(([key, label]) => ({
      key, label, description: item.description === label ? '当前' : '',
    })), { title: item.label });
    if (!selection) return;
    value = selection.key;
  }
  await cfg.update(item.key, value, vscode.ConfigurationTarget.Global);
}
