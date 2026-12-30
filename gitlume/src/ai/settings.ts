import * as vscode from 'vscode';
import { Cancelled, UserError } from '../git/client';
import { endpoint, secretId, type Preferences, type Profile, type Mode } from './model';

// Service selection, privacy and automation are always controlled by the user,
// even if workspace settings contain a similarly named key.
function user<T>(key: string, fallback: T): T {
  const setting = vscode.workspace.getConfiguration('gitlume').inspect<T>('ai.' + key);
  return setting?.globalValue ?? setting?.defaultValue ?? fallback;
}

function commitLanguage(): string {
  const read = (key: 'language' | 'customLanguage') => {
    const value = user<unknown>(key, '');
    return typeof value === 'string' ? value.trim() : '';
  };
  // Keep free-form values saved before the language dropdown was introduced.
  const selected = read('language');
  const language = selected === '自定义' ? read('customLanguage') : selected;
  return language && language !== '自定义' ? language : '简体中文';
}

// Use the same defaults that the Settings editor displays on reset.
function messageText(key: 'prompt' | 'template'): string {
  const setting = vscode.workspace.getConfiguration('gitlume').inspect<string>('ai.' + key);
  const custom = setting?.globalValue;
  if (typeof custom === 'string' && custom.trim()) return custom;
  const builtIn = setting?.defaultValue;
  if (typeof builtIn === 'string' && builtIn.trim()) return builtIn;
  throw new UserError(`无法读取 gitlume.ai.${key} 的默认内容，请检查扩展安装。`);
}

export function preferences(): Preferences {
  return {
    language: commitLanguage(), prompt: messageText('prompt'), template: messageText('template'),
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

export function showPreview(mode: Mode): boolean {
  return mode !== 'draft' ||
    vscode.workspace.getConfiguration('gitlume').inspect<boolean>('ai.previewBeforeGenerate')?.globalValue !== false;
}

function profiles(): Profile[] {
  const items = user<Profile[]>('profiles', []);
  if (!Array.isArray(items) || items.some(p => !p || ![p.name, p.model, p.baseUrl].every(v => typeof v === 'string' && v.trim()))) {
    throw new UserError('请检查用户设置中的 gitlume.ai.profiles，每项需要名称、地址和模型。');
  }
  if (new Set(items.map(p => p.name)).size !== items.length) throw new UserError('模型配置名称必须唯一。');
  return items.map(({ name, baseUrl, model }) => ({ name, baseUrl, model }));
}

interface KeyChange { id: string; before: string | undefined; value?: string }

function checkProfiles(expected: Profile[]): void {
  if (JSON.stringify(profiles()) !== JSON.stringify(expected)) {
    throw new UserError('模型配置已变化，请重新选择。');
  }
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
    // Settings and extension state can arrive in either order during sync.
    if (selected === undefined && list.length === 1) return list[0];
    return list.find(p => p.name === selected);
  }

  private async save(list: Profile[], next: Profile[], changes: KeyChange[], active?: string): Promise<void> {
    const { secrets, globalState } = this.context;
    const selected = globalState.get<string>(Models.activeKey);
    const update = (value: unknown) => vscode.workspace.getConfiguration('gitlume')
      .update('ai.profiles', value, vscode.ConfigurationTarget.Global);
    const checkKey = async ({ id, before }: KeyChange) => {
      if (await secrets.get(id) !== before) throw new UserError('密钥已变化，请重新操作。');
    };

    // Write settings first so a rejected update cannot replace or delete a working key.
    for (const change of changes) await checkKey(change);
    checkProfiles(list);
    const previous = vscode.workspace.getConfiguration('gitlume').inspect('ai.profiles')?.globalValue;
    const rollback: (() => Promise<void>)[] = [];
    try {
      await update(next);
      rollback.push(async () => {
        checkProfiles(next);
        await update(previous);
      });
      for (const change of changes) {
        await checkKey(change);
        checkProfiles(next);
        const { id, before, value } = change;
        if (before === value) continue;
        if (value === undefined) await secrets.delete(id);
        else await secrets.store(id, value);
        // An endpoint change can temporarily clear a previous value in the destination slot.
        if (change !== changes.at(-1)) {
          rollback.push(async () => {
            await checkKey({ id, before: value });
            checkProfiles(next);
            if (before === undefined) await secrets.delete(id);
            else await secrets.store(id, before);
          });
        }
      }
    } catch (error) {
      let restored = true;
      for (const restore of rollback.reverse()) {
        try { await restore(); }
        catch { restored = false; }
      }
      if (!restored) throw new UserError('保存失败，部分更改无法恢复。请核对模型配置和密钥。');
      if (error instanceof UserError) throw error;
      throw new UserError('保存失败，请检查用户设置和密钥存储。');
    }

    // The model and key are committed together. A selection failure only requires re-selecting.
    checkProfiles(next);
    if (globalState.get(Models.activeKey) !== selected) throw new UserError('配置已保存，当前模型选择已变化，请重新选择。');
    try { await globalState.update(Models.activeKey, active); }
    catch { throw new UserError('配置已保存，但无法更新当前模型，请重新选择。'); }
  }

  private async edit(profile?: Profile, list = profiles()): Promise<Profile> {
    const original = profile && await this.secret(profile);
    const name = await input('配置名称', profile?.name, '例如 本地模型');
    if (list.some(p => p.name === name && p.name !== profile?.name)) throw new UserError('该配置名称已存在。');
    const baseUrl = await input('OpenAI 兼容的 Base URL', profile?.baseUrl, 'http://localhost:11434/v1');
    const url = endpoint(baseUrl);
    const model = await input('模型名称', profile?.model);
    const updated = { name, baseUrl, model };
    const id = secretId(updated);
    const unchanged = profile && id === secretId(profile);
    const before = unchanged ? original : await this.secret(updated);
    const key = await vscode.window.showInputBox({
      title: `${url} · API Key`, password: true, ignoreFocusOut: true,
      prompt: unchanged ? '留空保留原密钥。可通过「管理模型配置」单独清除。' : '无需鉴权时可留空。密钥单独存入 VS Code 密钥存储。',
    });
    if (key === undefined) throw new Cancelled();
    const changes: KeyChange[] = [{ id, before, value: key.trim() || (unchanged ? before : undefined) }];
    if (profile && !unchanged) changes.push({ id: secretId(profile), before: original });
    await this.save(list, [...list.filter(p => p.name !== profile?.name), updated], changes, name);
    return updated;
  }

  async select(): Promise<Profile> {
    const list = profiles();
    if (!list.length) return this.edit();
    const previous = this.context.globalState.get<string>(Models.activeKey);
    const selected = this.current()?.name;
    const missing = previous !== undefined && !selected;
    const choice = await vscode.window.showQuickPick([
      ...list.map(profile => {
        let address: string;
        try { address = endpoint(profile.baseUrl); }
        catch { address = '地址无效，请编辑模型配置'; }
        return { label: profile.name, description: profile.model, profile,
          detail: profile.name === selected ? '当前模型 · ' + address : address };
      }),
      { label: '$(add) 添加模型配置', description: '', detail: '', profile: undefined },
    ], { title: missing ? '原模型配置不可用，请重新选择提交说明生成模型' : '选择提交说明生成模型',
      matchOnDescription: true });
    if (!choice) throw new Cancelled();
    if (!choice.profile) return this.edit();
    checkProfiles(list);
    if (this.context.globalState.get(Models.activeKey) !== previous) {
      throw new UserError('当前模型选择已变化，请重新选择。');
    }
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
      await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${this.context.extension.id}`);
      return;
    }
    const list = profiles();
    if (!list.length) throw new UserError('尚未添加模型配置。');
    const picked = await vscode.window.showQuickPick(list.map(p => ({ label: p.name, description: p.model, profile: p })),
      { title: choose.label });
    if (!picked) return;
    const profile = picked.profile;
    if (choose.key === 'edit') { await this.edit(profile, list); return; }
    const remove = choose.key === 'remove';
    const before = await this.secret(profile);
    const yes = await vscode.window.showWarningMessage(remove ? '删除此模型配置和密钥？' : '清除此配置的密钥？',
      { modal: true, detail: profile.name }, '确认');
    if (!yes) return;
    if (remove) {
      const next = list.filter(item => item.name !== profile.name);
      const active = this.context.globalState.get<string>(Models.activeKey);
      // An empty selection requires an explicit choice even with just one remaining service.
      const selection = active === profile.name ? (next.length ? '' : undefined) : active;
      await this.save(list, next, [{ id: secretId(profile), before }], selection);
    } else {
      if (await this.secret(profile) !== before) throw new UserError('密钥已变化，请重新操作。');
      checkProfiles(list);
      await this.context.secrets.delete(secretId(profile));
    }
  }
}
