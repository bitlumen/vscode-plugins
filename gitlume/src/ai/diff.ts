import picomatch = require('picomatch');
import { Git, UserError, checkAbort } from '../git/client';
import type { IndexState } from '../commit/state';
import { changePath, nestedPaths } from '../git/types';
import type { Preferences } from './model';

export type Reviewed = {
  diff: string;
  included: number[];
  skipped: { file: string; reason: string }[];
};

const privatePaths = [
  '**/.env*', '**/*.env', '**/.{npmrc,netrc,pypirc,git-credentials,gitconfig}',
  '**/.{aws,ssh,gnupg,azure,kube}/**', '**/.config/gcloud/**', '**/.docker/config.json',
  '**/id_{rsa,dsa,ecdsa,ed25519}*', '**/*.{pem,key,ppk,pfx,p12,jks,keystore,der,kdbx,gpg,asc}',
  '**/{credentials,secret,secrets,service-account,service_account,client_secret}{,.*,-*,_*}',
  '**/*.secret.*', '**/secrets/**', '**/*service-account*.json', '**/*-firebase-adminsdk-*.json',
];
const generated = /(^|\/)(?:node_modules|dist|out|build|coverage|vendor|\.next|\.cache|\.venv)(\/|$)|(^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|composer\.lock|poetry\.lock|uv\.lock|[^/]+\.(?:min\.js|min\.css|map|vsix))$/i;

export function suspectedSecret(text: string): boolean {
  return /-----BEGIN [\w ]*PRIVATE KEY-----|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}|(?:https?|ssh):\/\/[^/\s:@]+:[^/\s@]+@|bearer\s+[\w./+=-]{8,}|eyJ[\w-]+\.[\w-]{10,}\.[\w-]{10,}/i.test(text)
    || /(?:api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|secret|password|passwd|(?:access|auth|refresh)?[_-]?token|authorization)["']?\s*[:=]\s*["']?[^\s"'\x60,;]{4,}/i.test(text);
}

function excludePatterns(patterns: string[]) {
  const invalid = new UserError('自定义排除规则无效，已停止发送。请检查 gitlume.ai.exclude。');
  if (!Array.isArray(patterns) || patterns.some(p => typeof p !== 'string' || !p.trim())) throw invalid;
  const relative = patterns.map(p => p.replace(/^(\.\/|\/+)/, ''));
  try {
    return picomatch([...privatePaths, ...relative], {
      dot: true, nocase: true, nonegate: true, noext: true, strictBrackets: true,
    });
  } catch { throw invalid; }
}

export async function reviewDiff(git: Git, state: IndexState, prefs: Pick<Preferences, 'excludes' | 'maxChars'>,
  split: boolean, signal?: AbortSignal): Promise<Reviewed> {
  const exclude = excludePatterns(prefs.excludes);
  const data: Reviewed = { diff: '', included: [], skipped: [] };
  const limit = prefs.maxChars;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new UserError('输入上限无效，已停止发送。请检查 gitlume.ai.maxInputChars。');
  }
  const pathsById = state.changes.map(change =>
    Array.from(new Set([change.before?.path, change.after?.path].filter((p): p is string => !!p))));
  const overlapping = new Set(nestedPaths(pathsById.flat()).flat());
  for (const [id, change] of state.changes.entries()) {
    checkAbort(signal);
    const file = changePath(change);
    const paths = pathsById[id];
    const skip = (reason: string) => data.skipped.push({ file, reason });
    if (paths.some(p => overlapping.has(p))) {
      skip('文件与同名目录互换，路径范围重叠');
      continue;
    }
    if (paths.some(p => generated.test(p) || exclude(p))) {
      skip('命中排除规则');
      continue;
    }
    if (change.before?.mode === '160000' || change.after?.mode === '160000') {
      skip('子模块');
      continue;
    }
    if (limit - data.diff.length < 120) {
      skip('已达输入上限');
      continue;
    }
    let patch: string;
    try {
      patch = await git.text(['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv',
        '--no-relative', '--unified=3', '-M', ...(state.head ? [state.head] : []), '--', ...paths],
        { maxBytes: 2 * 1024 * 1024, signal });
    } catch (error) {
      checkAbort(signal);
      if (error instanceof UserError && error.message.includes('大小限制')) { skip('变更过大'); continue; }
      throw error;
    }
    if ((patch.match(/^diff --git /gm)?.length ?? 0) > 1) {
      skip('差异涉及多个路径，无法单独审核');
      continue;
    }
    if (!patch || /^Binary files .* differ$|^GIT binary patch/m.test(patch) || patch.includes('\0')) {
      skip('二进制或空差异');
      continue;
    }
    if (suspectedSecret(patch)) { skip('疑似凭据'); continue; }
    let part = `[${id}]\n${patch}\n\n`;
    if (data.diff.length + part.length > limit) {
      if (split) { skip('分组需完整差异，已达输入上限'); continue; }
      const suffix = '\n…（该文件已截断）\n';
      part = part.slice(0, limit - data.diff.length - suffix.length) + suffix;
      skip('仅发送开头，超出部分已省略');
    }
    data.included.push(id);
    data.diff += part;
  }
  if (!data.included.length) throw new UserError('过滤后没有可发送的暂存差异，未发起模型请求。');
  if (split && data.included.length < 2) throw new UserError('智能拆分需要至少两项可完整发送的暂存变更。');
  return data;
}
