import * as vscode from 'vscode';
import { ApiError, request } from './api';
import { boundKey, ConfigError, connectionFor, exclusionFilter, isLoopback, labels, RequestLimit, roles } from './config';
import type { Connection, Prompt, Role, Runtime } from './contracts';

export const secretId = (role: Role) => 'editlume.credential.' + role;

function counters() {
  return { sent: 0, hits: 0, accepted: 0, canceled: 0, errors: 0, success: 0, ms: 0, known: 0, input: 0, output: 0 };
}

export class Service implements Runtime, vscode.Disposable {
  private readonly status = vscode.window.createStatusBarItem('editlume', vscode.StatusBarAlignment.Right, 100);
  private readonly stats = { completion: counters(), nextEdit: counters() };
  private readonly limit = new RequestLimit();
  private readonly active = new Map<Role, AbortController>();
  private readonly connections = new Map<Role, Connection>();
  private readonly errors = new Map<Role, string>();
  private exclude: (path: string) => boolean = () => true;
  private invalidRules = false;
  private maxRequests = 30;
  paused = false;

  constructor(private readonly secrets: vscode.SecretStorage) {
    this.status.name = 'EditLume';
    this.status.command = 'editlume.menu';
    this.reload();
  }

  reload(): void {
    this.cancel();
    this.errors.clear();
    this.connections.clear();
    const config = vscode.workspace.getConfiguration('editlume');
    // Machine-scoped settings cannot be overridden by .vscode/settings.json.
    const get = (key: string) => config.get(key);
    const limit = config.get('requestsPerMinute', 30);
    this.maxRequests = Number.isInteger(limit) && limit >= 1 && limit <= 300 ? limit : 30;
    try {
      this.exclude = exclusionFilter(config.get('exclude', []));
      this.invalidRules = false;
    } catch {
      this.exclude = () => true;
      this.invalidRules = true;
    }
    for (const role of roles) {
      if (get(role + '.enabled') !== true) continue;
      try {
        this.connections.set(role, connectionFor(role, get));
      } catch (error) {
        if (get(role + '.baseUrl') || get(role + '.model')) {
          this.errors.set(role, error instanceof ConfigError ? error.message : '请检查模型配置。');
        }
      }
    }
    this.updateStatus();
  }

  private cancel(): void {
    for (const controller of this.active.values()) controller.abort();
    this.active.clear();
  }

  dispose(): void {
    this.cancel();
    this.status.dispose();
  }

  allowed(doc: vscode.TextDocument, role: Role): boolean {
    if (this.paused || !this.connections.has(role) || !vscode.workspace.isTrusted || doc.isClosed ||
        !['file', 'untitled', 'vscode-remote'].includes(doc.uri.scheme)) return false;
    if (doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > 300000) return false;
    // A UNC server lives in the URI authority, outside both path and workspace-relative names.
    return !this.exclude(doc.uri.path) && (doc.uri.scheme !== 'file' || !this.exclude(doc.uri.fsPath)) &&
      !this.exclude(vscode.workspace.asRelativePath(doc.uri, false));
  }

  busy(role: Role): boolean { return this.active.has(role); }
  accepted(role: Role): void { this.stats[role].accepted++; }
  cacheHit(role: Role): void { this.stats[role].hits++; }

  private updateStatus(): void {
    const warning = this.errors.size > 0 || this.invalidRules;
    this.status.text = this.paused ? '$(debug-pause) EditLume' : warning ? '$(warning) EditLume' :
      !this.connections.size ? '$(gear) 配置 EditLume' : this.active.size ? '$(sync~spin) EditLume' : '$(sparkle) EditLume';
    const header = this.invalidRules ? '排除规则无效，已禁止发送文件。请检查 editlume.exclude。\n' : '';
    this.status.tooltip = header + (this.paused ? '建议已暂停\n' : '') + roles.map(role =>
      labels[role] + ' · ' + (this.errors.get(role) ?? this.connections.get(role)?.model ?? '未启用或未配置')
    ).join('\n') + '\n点击管理连接和建议';
    this.status.show();
  }

  async query(role: Role, prompt: Prompt, signal: AbortSignal, manual = false): Promise<string | undefined> {
    const config = this.connections.get(role);
    if (signal.aborted || this.paused || !config || !vscode.workspace.isTrusted) {
      if (manual && !signal.aborted) void vscode.window.showWarningMessage('EditLume · 请检查工作区信任、暂停状态和模型配置。');
      return;
    }
    this.active.get(role)?.abort();
    const controller = new AbortController();
    this.active.set(role, controller);
    const combined = AbortSignal.any([controller.signal, signal]);
    const stats = this.stats[role];
    let sent = false;
    try {
      const apiKey = boundKey(await this.secrets.get(secretId(role)), config.endpoint);
      if (combined.aborted) return;
      if (role === 'nextEdit' && apiKey && prompt.user.includes(JSON.stringify(apiKey).slice(1, -1))) {
        throw new ConfigError('编辑上下文可能含有当前 API Key，已停止发送。');
      }
      if (!apiKey && !isLoopback(new URL(config.endpoint))) {
        throw new ConfigError('请为当前地址设置 API Key。');
      }
      const start = Date.now();
      const wait = this.limit.wait(config.endpoint, this.maxRequests, start);
      if (wait > 0) throw new ConfigError('已限流，请在 ' + Math.ceil(wait / 1000) + ' 秒后重试。');
      this.limit.sent(start);
      stats.sent++;
      sent = true;
      this.errors.delete(role);
      this.updateStatus();
      const result = await request({ ...config, apiKey }, prompt, combined);
      if (combined.aborted) { stats.canceled++; return; }
      stats.success++;
      stats.ms += Date.now() - start;
      if (result.usage) {
        stats.known++;
        stats.input += result.usage.input;
        stats.output += result.usage.output;
      }
      return result.text;
    } catch (error) {
      if (combined.aborted) {
        if (sent) stats.canceled++;
        return;
      }
      if (sent) stats.errors++;
      if (error instanceof ApiError && error.retryAfterMs) {
        this.limit.cooldown(config.endpoint, Date.now() + error.retryAfterMs);
      }
      const message = error instanceof ApiError || error instanceof ConfigError ? error.message : '无法读取凭据或请求模型。';
      this.errors.set(role, message);
      if (manual) void vscode.window.showWarningMessage('EditLume · ' + labels[role] + ' · ' + message);
    } finally {
      if (this.active.get(role) === controller) {
        this.active.delete(role);
        this.updateStatus();
      }
    }
  }

  showStats(): void {
    const detail = roles.map(role => {
      const s = this.stats[role];
      const mean = s.success ? Math.round(s.ms / s.success) + ' ms' : '暂无';
      return [
        labels[role] + ' · 已发送 ' + s.sent + ' 次，平均响应 ' + mean,
        '接受 ' + s.accepted + ' · 命中缓存 ' + s.hits + ' · 取消 ' + s.canceled + ' · 失败 ' + s.errors,
        '已知 token 用量 · 输入 ' + s.input + '，输出 ' + s.output + '，另有 ' + (s.sent - s.known) + ' 次用量未知',
      ].join('\n');
    }).join('\n\n');
    void vscode.window.showInformationMessage('EditLume · 当前窗口会话统计', { modal: true, detail });
  }
}
