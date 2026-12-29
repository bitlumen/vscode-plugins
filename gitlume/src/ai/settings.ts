import * as vscode from 'vscode';
import { Cancelled, UserError } from '../git/client';
import { endpoint, secretId, type Preferences, type Profile, type Mode } from './model';

// Service selection, privacy and automation are always controlled by the user,
// even if workspace settings contain a similarly named key.
function user<T>(key: string, fallback: T): T {
  const setting = vscode.workspace.getConfiguration('gitlume').inspect<T>('ai.' + key);
  return setting?.globalValue ?? setting?.defaultValue ?? fallback;
}

export function preferences(): Preferences {
  return {
    language: user('language', '简体中文'), prompt: user('prompt', ''), template: user('template', ''),
    ticket: user('includeTicket', false), maxChars: Math.min(150_000, Math.max(500, user('maxInputChars', 24000))),
    excludes: user('exclude', []), timeout: 1000 * Math.min(300, Math.max(5, user('timeoutSeconds', 60))),
    localOnly: user('localOnly', false),
  };
}

export function checkMode(mode: Mode): void {
  const missing = mode === 'split' && user<boolean>('enableSplit', false) !== true ? 'enableSplit'
    : (mode === 'auto' || mode === 'autoPush') && user<boolean>('enableAutoCommit', false) !== true ? 'enableAutoCommit'
    : mode === 'autoPush' && user<boolean>('enableAutoPush', false) !== true ? 'enableAutoPush' : undefined;
  if (missing) throw new UserError(`此操作默认关闭。若要使用，请在个人设置中启用 gitlume.ai.${missing}。`);
}

function profiles(): Profile[] {
  const items = user<Profile[]>('profiles', []);
  if (!Array.isArray(items) || items.some(p => !p || ![p.name, p.model, p.baseUrl].every(v => typeof v === 'string' && v.trim()))) {
    throw new UserError('请检查用户设置中的 gitlume.ai.profiles，每项需要名称、地址和模型。');
  }
  if (new Set(items.map(p => p.name)).size !== items.length) throw new UserError('模型配置名称必须唯一。');
  return items.map(({ name, baseUrl, model }) => ({ name, baseUrl, model }));
}

async function input(title: string, value = '', hint?: string): Promise<string> {
  const typed = await vscode.window.showInputBox({
    title, value, placeHolder: hint, ignoreFocusOut: true,
    validateInput: text => text.trim() ? undefined : '此项不能为空。',
  });
  if (typed === undefined) throw new Cancelled();
  return typed.trim();
}

export class Models {
  private static readonly activeKey = 'gitlume.activeProfile';
  constructor(private readonly context: vscode.ExtensionContext) {}

  secret(profile: Profile): Thenable<string | undefined> {
    return this.context.secrets.get(secretId(profile));
  }

  current(): Profile | undefined {
    const selected = this.context.globalState.get<string>(Models.activeKey);
    const list = profiles();
    return list.find(p => p.name === selected) ?? (list.length === 1 ? list[0] : undefined);
  }

  private async save(list: Profile[], active?: string): Promise<void> {
    await vscode.workspace.getConfiguration('gitlume').update('ai.profiles', list, vscode.ConfigurationTarget.Global);
    await this.context.globalState.update(Models.activeKey, active);
  }

  private async edit(profile?: Profile): Promise<Profile> {
    const list = profiles();
    const name = await input('配置名称', profile?.name, '例如 本地模型');
    if (list.some(p => p.name === name && p.name !== profile?.name)) throw new UserError('该配置名称已存在。');
    const baseUrl = await input('OpenAI 兼容的 Base URL', profile?.baseUrl, 'http://localhost:11434/v1');
    const url = endpoint(baseUrl);
    const model = await input('模型名称', profile?.model);
    const updated = { name, baseUrl, model };
    const unchanged = profile && secretId(updated) === secretId(profile);
    const key = await vscode.window.showInputBox({
      title: `${url} · API Key`, password: true, ignoreFocusOut: true,
      prompt: unchanged ? '留空保留原密钥。可通过「管理模型配置」单独清除。' : '无需鉴权时可留空。密钥单独存入 VS Code 密钥存储。',
    });
    if (key === undefined) throw new Cancelled();
    if (key.trim()) await this.context.secrets.store(secretId(updated), key.trim());
    else if (!unchanged) await this.context.secrets.delete(secretId(updated));
    await this.save([...list.filter(p => p.name !== profile?.name), updated], name);
    if (profile && !unchanged) await this.context.secrets.delete(secretId(profile));
    return updated;
  }

  async select(): Promise<Profile> {
    const list = profiles();
    if (!list.length) return this.edit();
    const selected = this.current()?.name;
    const choice = await vscode.window.showQuickPick([
      ...list.map(p => ({ label: p.name, description: p.model, detail: p.name === selected ? '当前模型' : '', profile: p })),
      { label: '$(add) 添加模型配置', description: '', detail: '', profile: undefined },
    ], { title: '选择提交说明生成模型', matchOnDescription: true });
    if (!choice) throw new Cancelled();
    if (!choice.profile) return this.edit();
    await this.context.globalState.update(Models.activeKey, choice.profile.name);
    return choice.profile;
  }

  async manage(): Promise<void> {
    const choose = await vscode.window.showQuickPick([
      { label: '$(add) 添加模型配置', key: 'add' },
      { label: '$(edit) 编辑模型或更新密钥', key: 'edit' },
      { label: '$(key) 清除密钥', key: 'key' },
      { label: '$(trash) 删除模型配置', key: 'remove' },
      { label: '$(settings-gear) 打开 GitLume 设置', key: 'settings' },
    ], { title: '管理模型配置' });
    if (!choose) return;
    if (choose.key === 'add') { await this.edit(); return; }
    if (choose.key === 'settings') {
      await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:bitlumen.gitlume');
      return;
    }
    const list = profiles();
    if (!list.length) throw new UserError('尚未添加模型配置。');
    const picked = await vscode.window.showQuickPick(list.map(p => ({ label: p.name, description: p.model, profile: p })),
      { title: choose.label });
    if (!picked) return;
    const profile = picked.profile;
    if (choose.key === 'edit') { await this.edit(profile); return; }
    const remove = choose.key === 'remove';
    const yes = await vscode.window.showWarningMessage(remove ? '删除此模型配置和密钥？' : '清除此配置的密钥？',
      { modal: true, detail: profile.name }, '确认');
    if (!yes) return;
    await this.context.secrets.delete(secretId(profile));
    if (remove) {
      const current = this.current()?.name;
      await this.save(list.filter(item => item.name !== profile.name), current === profile.name ? undefined : current);
    }
  }
}
