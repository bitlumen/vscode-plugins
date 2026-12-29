import picomatch = require('picomatch');
import type { Connection, Protocol, Role } from './contracts';

export const roles: Role[] = ['completion', 'nextEdit'];
export const labels: Record<Role, string> = { completion: '自动补全', nextEdit: '下一处编辑' };
const paths: Record<Protocol, string> = { chat: '/chat/completions', responses: '/responses', fim: '/completions' };

export class ConfigError extends Error {}

export function isLoopback(url: URL): boolean {
  return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
}

export function endpointFor(input: string, protocol: Protocol, exact = false): string {
  if (!/^https?:\/\//i.test(input) || /[\s\\?#]/.test(input)) {
    throw new ConfigError('请填写 HTTP(S) 地址，不能包含空格、查询参数或片段。');
  }
  let url: URL;
  try { url = new URL(input); }
  catch { throw new ConfigError('API 地址格式不正确。'); }
  if (url.username || url.password) throw new ConfigError('请从地址中移除用户名和密码。');
  if (url.protocol !== 'https:' && !isLoopback(url)) throw new ConfigError('非本机 API 必须使用 HTTPS。');
  if (exact) return url.href;
  const path = url.pathname.replace(/\/+$/, '');
  const suffix = Object.values(paths).find(value => path.endsWith(value));
  if (suffix && suffix !== paths[protocol]) throw new ConfigError('完整端点与所选协议不符，请检查地址。');
  url.pathname = suffix ? path : path + paths[protocol];
  return url.href;
}

export function validModel(value: string): boolean {
  return !!value.trim() && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
}

export function validKey(value: string): boolean {
  return /^[\x21-\x7e]{1,4096}$/.test(value);
}

// Keep credentials in a separate SecretStorage slot per role. Never forward a
// previously saved key when the user changes endpoint in settings.
export function boundKey(raw: string | undefined, endpoint: string): string | undefined {
  if (!raw) return;
  try {
    const secret = JSON.parse(raw);
    if (secret?.endpoint === endpoint && typeof secret.key === 'string' && validKey(secret.key)) return secret.key;
  } catch { /* Missing or unreadable credentials require re-entry. */ }
}

type Get = (key: string) => unknown;

export function connectionFor(role: Role, get: Get): Connection {
  const read = (key: string) => get(role + '.' + key);
  const protocol = read('protocol') ?? 'chat';
  if (protocol !== 'chat' && protocol !== 'responses' && !(protocol === 'fim' && role === 'completion')) {
    throw new ConfigError('接口协议不支持此功能。');
  }
  const model = read('model');
  const url = read('baseUrl');
  if (typeof url !== 'string' || !url.trim() || typeof model !== 'string' || !validModel(model)) {
    throw new ConfigError('请先配置 API 地址和模型。');
  }
  const number = (key: string, min: number, max: number, fallback: number) => {
    const value = read(key);
    return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
  };
  return {
    protocol, endpoint: endpointFor(url.trim(), protocol, read('exactUrl') === true), model: model.trim(),
    stream: read('stream') !== false,
    timeoutMs: number('timeoutMs', 500, 120000, role === 'completion' ? 6000 : 12000),
    maxTokens: number('maxTokens', 16, 16384, role === 'completion' ? 256 : 1024),
  };
}

const sensitive = [
  '**/.env', '**/.env.*', '**/*.env', '**/.envrc', '**/.{npmrc,pypirc,netrc,git-credentials}',
  '**/.{aws,ssh,gnupg,azure,kube,git}/**', '**/.config/gcloud/**', '**/.docker/config.json',
  '**/*.{pem,key,ppk,pfx,p12,jks,keystore,kdbx}', '**/id_{rsa,dsa,ecdsa,ed25519}*',
  '**/{credentials,secret,secrets,service-account,service_account,client_secret}{,.*,-*,_*}',
  '**/*.secret.*', '**/secrets/**', '**/*service-account*.json', '**/*-firebase-adminsdk-*.json',
  '**/settings.json', '**/local.settings.json', '**/*.code-workspace',
];

export function exclusionFilter(extra: unknown): (path: string) => boolean {
  if (!Array.isArray(extra) || extra.some(p => typeof p !== 'string' || !p || p.length > 512)) {
    throw new ConfigError('排除规则无效，请检查 editlume.exclude。');
  }
  const normalize = (path: string) => path.replace(/\\/g, '/').replace(/^(\.\/|\/+)/, '');
  const patterns = [...sensitive, ...extra.map(normalize)];
  const match = picomatch(patterns, { dot: true, nocase: true, nonegate: true, noext: true, strictBrackets: true });
  return path => match(normalize(path));
}

export class RequestLimit {
  private times: number[] = [];
  private readonly cooldowns = new Map<string, number>();

  wait(endpoint: string, max: number, now: number): number {
    this.times = this.times.filter(time => time + 60000 > now);
    for (const [key, end] of this.cooldowns) if (end <= now) this.cooldowns.delete(key);
    const available = this.times.length >= max ? this.times[this.times.length - max] + 60000 : now;
    return Math.max(available, this.cooldowns.get(endpoint) ?? now) - now;
  }

  sent(now: number): void { this.times.push(now); }

  cooldown(endpoint: string, until: number): void {
    this.cooldowns.set(endpoint, Math.max(until, this.cooldowns.get(endpoint) ?? 0));
  }
}
