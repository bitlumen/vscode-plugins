import * as vscode from 'vscode';
import { boundKey, ConfigError, endpointFor, isLoopback, labels, roles, validKey, validModel } from './config';
import type { Protocol, Role } from './contracts';
import { editPrompt, parseEdit } from './edits';
import { cleanCompletion, completionPrompt } from './inline';
import { secretId, Service } from './service';

const { window, workspace } = vscode;
const settings = () => workspace.getConfiguration('editlume');
const protocols: Record<Protocol, string> = {
  chat: 'Chat Completions · OpenAI 兼容', responses: 'Responses · OpenAI', fim: 'FIM · 中间填充',
};

async function selectRoles(title: string, both?: string): Promise<Role[] | undefined> {
  const config = settings();
  const items = roles.map(role => ({
    label: labels[role], description: config.get(role + '.model', '') || '未配置', roles: [role],
  }));
  if (both) items.unshift({ label: '自动补全和下一处编辑', description: both, roles });
  return (await window.showQuickPick(items, { title, placeHolder: '选择功能' }))?.roles;
}

async function askKey(endpoint: string, optional: boolean): Promise<string | undefined> {
  return window.showInputBox({
    title: 'EditLume · API Key',
    password: true, ignoreFocusOut: true,
    prompt: '接收请求的端点为 ' + endpoint,
    placeHolder: optional ? '留空保留各自已绑定的密钥，本机服务可以无密钥' : '仅输入密钥，不含 Bearer 前缀',
    validateInput: value => (optional && !value.trim()) || validKey(value.trim())
      ? undefined : '请输入有效的 API Key，不含空白字符。',
  });
}

function credential(endpoint: string, key: string): string {
  return JSON.stringify({ endpoint, key: key.trim() });
}

async function saveConnections(secrets: vscode.SecretStorage, models: Map<Role, string>,
  options: { baseUrl: string; exactUrl: boolean; protocol: Protocol }, endpoint: string, key: string): Promise<void> {
  // Settings and SecretStorage have separate writes. Keep all selected roles disabled until both are ready.
  type Restore = () => Promise<boolean>;
  const rollback: Restore[] = [];
  const restoreEnabled: Restore[] = [];
  const target = vscode.ConfigurationTarget.Global;
  const update = async (name: string, value: string | boolean, undo = rollback) => {
    const current = () => settings().inspect(name)?.globalValue;
    const before = current();
    if (before === value) return;
    await settings().update(name, value, target);
    undo.push(async () => {
      // Another settings editor may have changed this value while the wizard was saving.
      if (current() !== value) return false;
      await settings().update(name, before, target);
      return true;
    });
  };
  try {
    for (const role of models.keys()) await update(role + '.enabled', false, restoreEnabled);
    for (const [role, model] of models) {
      for (const [name, value] of Object.entries({ ...options, model })) await update(role + '.' + name, value);
      if (!key.trim()) continue;
      const id = secretId(role);
      const before = await secrets.get(id);
      const saved = credential(endpoint, key);
      if (before === saved) continue;
      await secrets.store(id, saved);
      rollback.push(async () => {
        if (await secrets.get(id) !== saved) return false;
        if (before === undefined) await secrets.delete(id);
        else await secrets.store(id, before);
        return true;
      });
    }
    for (const role of models.keys()) await update(role + '.enabled', true);
  } catch {
    let restored = true;
    for (const undo of rollback.reverse()) {
      if (!await undo().catch(() => false)) restored = false;
    }
    // Do not reactivate an incomplete connection if a rollback failed.
    if (restored) {
      for (const undo of restoreEnabled) if (!await undo().catch(() => false)) restored = false;
    }
    throw new ConfigError(restored
      ? '保存失败，已恢复原配置。请检查用户设置和密钥存储。'
      : '保存失败，部分设置无法恢复。请核对服务地址、密钥和启用状态。');
  }
}

function configuredEndpoint(role: Role): string {
  const url = settings().get<string>(role + '.baseUrl', '');
  const protocol = settings().get<Protocol>(role + '.protocol', 'chat');
  if (!url || !Object.hasOwn(protocols, protocol) || (role === 'nextEdit' && protocol === 'fim')) {
    throw new ConfigError('请先为' + labels[role] + '配置 API 地址和协议。');
  }
  return endpointFor(url.trim(), protocol, settings().get(role + '.exactUrl') === true);
}

async function configure(secrets: vscode.SecretStorage): Promise<void> {
  const chosen = await selectRoles('EditLume · 配置 API 和模型', '共用地址和密钥，模型分别填写');
  if (!chosen) return;
  const config = settings();
  const first = chosen[0];
  const options = (Object.keys(protocols) as Protocol[])
    .filter(key => key !== 'fim' || !chosen.includes('nextEdit'))
    .map(key => ({ label: protocols[key], key }));
  const current = config.get(first + '.protocol', 'chat');
  const protocol = (await window.showQuickPick(options.sort((a, b) =>
    Number(b.key === current) - Number(a.key === current)), { title: 'EditLume · 选择接口协议' }))?.key;
  if (!protocol) return;
  const url = await window.showInputBox({
    title: 'EditLume · API 地址',
    value: config.get(first + '.baseUrl', ''),
    ignoreFocusOut: true, placeHolder: 'https://api.example.com/v1',
    prompt: '输入含版本路径的基础地址或完整标准端点。保存后会启用所选功能，当前文件的代码片段可能发往此服务。',
    validateInput: value => {
      try { endpointFor(value.trim(), protocol, true); return; }
      catch (error) { return error instanceof ConfigError ? error.message : '请检查 API 地址。'; }
    },
  });
  if (!url) return;
  const exact = endpointFor(url.trim(), protocol, true);
  const standard = endpointFor(url.trim(), protocol);
  let exactUrl = false;
  if (standard !== exact && (!/\/v\d+\/?$/i.test(exact) || config.get(first + '.exactUrl'))) {
    const options = [
      { label: '添加协议路径', detail: standard, exactUrl: false },
      { label: '使用完整自定义地址', detail: exact, exactUrl: true },
    ];
    if (config.get(first + '.exactUrl')) options.reverse();
    const selected = await window.showQuickPick(options, { title: 'EditLume · 确认最终请求地址' });
    if (!selected) return;
    exactUrl = selected.exactUrl;
  }
  const endpoint = exactUrl ? exact : standard;
  const models = new Map<Role, string>();
  for (const role of chosen) {
    const model = await window.showInputBox({
      title: 'EditLume · ' + labels[role] + '模型',
      value: config.get(role + '.model', '') || models.get(first) || '',
      prompt: '输入此服务支持的模型 ID',
      ignoreFocusOut: true, validateInput: value => validModel(value) ? undefined : '请输入模型 ID（最多 256 个字符）。',
    });
    if (!model) return;
    models.set(role, model.trim());
  }
  const previous = await Promise.all(chosen.map(async role => boundKey(await secrets.get(secretId(role)), endpoint)));
  const key = await askKey(endpoint, isLoopback(new URL(endpoint)) || previous.every(Boolean));
  if (key === undefined) return;

  await saveConnections(secrets, models, { baseUrl: url.trim(), exactUrl, protocol }, endpoint, key);
  void window.showInformationMessage('EditLume · 已配置' + chosen.map(r => labels[r]).join('和') + '。');
}

async function changeKey(secrets: vscode.SecretStorage, remove: boolean): Promise<void> {
  const chosen = await selectRoles(remove ? 'EditLume · 清除 API Key' : 'EditLume · 设置 API Key',
    remove ? '清除两项功能的密钥' : '仅在两项功能使用同一端点时可用');
  if (!chosen) return;
  if (remove) {
    const ok = await window.showWarningMessage('清除' + chosen.map(r => labels[r]).join('和') + '的 API Key？',
      { modal: true }, '清除');
    if (ok !== '清除') return;
    for (const role of chosen) await secrets.delete(secretId(role));
  } else {
    const endpoints = chosen.map(configuredEndpoint);
    if (endpoints[0] !== endpoints.at(-1)) throw new ConfigError('两个端点不同，请分别设置 API Key。');
    const key = await askKey(endpoints[0], false);
    if (!key) return;
    for (const role of chosen) await secrets.store(secretId(role), credential(endpoints[0], key));
  }
  void window.showInformationMessage(remove ? 'EditLume · 已清除密钥。' : 'EditLume · 已保存密钥。');
}

async function testConnection(service: Service): Promise<void> {
  const role = (await selectRoles('EditLume · 发送内置样例测试连接，可能产生 API 费用'))?.[0];
  if (!role) return;
  const sample = { language: 'javascript', prefix: 'function add(a, b) {\n  return ', suffix: ';\n}' };
  const candidates = [{ id: 'c1', start: 0, text: 'const user = {displayName: "Sam"};\nconsole.log(user.name);' }];
  const prompt = role === 'completion' ? completionPrompt(sample)
    : editPrompt('javascript', [{ start: 0, oldText: 'name', newText: 'displayName' }], candidates);
  await window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'EditLume · 测试' + labels[role],
    cancellable: true }, async (_, token) => {
    const abort = new AbortController();
    const listener = token.onCancellationRequested(() => abort.abort());
    try {
      const result = await service.query(role, prompt, abort.signal, true);
      if (result === undefined) return;
      const valid = role === 'completion' ? cleanCompletion(result, sample, 8) : parseEdit(result, candidates);
      if (valid) void window.showInformationMessage('EditLume · ' + labels[role] + '已连接，返回了可用的建议格式。');
      else void window.showWarningMessage(valid === null ? 'EditLume · 已连接，模型对此样例未给出修改。'
        : 'EditLume · 已连接，但返回内容不符合' + labels[role] + '的格式。请检查模型。');
    } finally {
      listener.dispose();
    }
  });
}

export function setupCommands(secrets: vscode.SecretStorage, service: Service): vscode.Disposable {
  async function menu(): Promise<void> {
    const item = await window.showQuickPick([
      { label: '$(settings-gear) 配置 API 和模型', id: 'configure' },
      { label: '$(key) 设置或更换 API Key', id: 'setApiKey' },
      { label: '$(plug) 测试模型连接', id: 'testConnection' },
      { label: service.paused ? '$(play) 恢复建议' : '$(debug-pause) 暂停建议', id: 'togglePause' },
      { label: '$(graph) 查看本次会话统计', id: 'showStats' },
      { label: '$(settings) 打开设置', id: 'openSettings' },
      { label: '$(trash) 清除 API Key', id: 'clearApiKey' },
    ], { title: 'EditLume' });
    if (item) await vscode.commands.executeCommand('editlume.' + item.id);
  }
  const actions = {
    menu, configure: () => configure(secrets),
    setApiKey: () => changeKey(secrets, false), clearApiKey: () => changeKey(secrets, true),
    testConnection: () => testConnection(service),
  };
  return vscode.Disposable.from(...Object.entries(actions).map(([id, run]) =>
    vscode.commands.registerCommand('editlume.' + id, async () => {
      try { await run(); }
      catch (error) {
        void window.showWarningMessage('EditLume · ' + (error instanceof ConfigError ? error.message : '操作失败，请检查用户设置和密钥存储。'));
      }
    })));
}
