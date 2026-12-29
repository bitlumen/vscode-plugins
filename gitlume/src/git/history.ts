import { Git, checkOid, checkPath, UserError } from './client';
import type { Change, Commit, Detail, Entry, Reference, Scope, Snapshot } from './types';

const summary = '%H%x00%P%x00%an%x00%at%x00%s';
const isId = (value: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

export async function snapshot(git: Git, signal?: AbortSignal): Promise<Snapshot> {
  const [head, branch, output] = await Promise.all([
    git.head(signal), git.branch(signal),
    git.text(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)',
      'refs/heads', 'refs/remotes', 'refs/tags'], { signal }),
  ]);
  const refs: Reference[] = [];
  if (head) refs.push({ id: head, full: 'HEAD', label: 'HEAD', kind: 'head' });
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [full, object, type, peeled, peeledType, symref] = line.split('\0');
    if (symref) continue;
    const id = type === 'commit' ? object : peeledType === 'commit' ? peeled : '';
    if (!id) continue;
    const kind = full.startsWith('refs/heads/') ? 'branch' : full.startsWith('refs/tags/') ? 'tag' : 'remote';
    refs.push({ id: checkOid(id), full, label: full.replace(/^refs\/[^/]+\//, ''), kind });
  }
  return { head, branch, refs, tips: Array.from(new Set(refs.map(r => r.id))) };
}

function parseSummary(fields: string[], start: number): Commit {
  const [id, parentList, author, at, subject] = fields.slice(start, start + 5);
  return { id: checkOid(id), parents: parentList ? parentList.split(' ').map(checkOid) : [],
    author, time: Number(at) * 1000, subject };
}

/** With --follow, Git includes a name-status record after each commit. File names are NUL-delimited. */
export function parseLog(output: string, initialPath?: string): { items: Commit[]; nextPath?: string } {
  const items: Commit[] = [];
  const fields = output.split('\0');
  let path = initialPath;
  let i = 0;
  while (i < fields.length) {
    if (fields[i] === '') { i++; continue; }
    if (!isId(fields[i])) throw new UserError('Git 历史记录格式无效。');
    const commit = parseSummary(fields, i);
    i += 5;
    if (path !== undefined) {
      commit.path = path;
      while (i < fields.length) {
        const status = fields[i].replace(/^\n/, '');
        if (!status) { i++; continue; }
        if (isId(status)) break;
        if (!/^[ACDMRTUXB]\d*$/.test(status)) throw new UserError('无法解析历史文件状态。');
        i++;
        const before = fields[i++];
        const after = /^[RC]/.test(status) ? fields[i++] : before;
        if (after === path && before !== after) {
          commit.previousPath = before;
          path = before;
        }
      }
    }
    items.push(commit);
  }
  return { items, nextPath: path };
}

export type Cursor = { offset: number; path?: string; anchor?: string };
export type LogPage = { items: Commit[]; cursor: Cursor; more: boolean };

export async function logPage(git: Git, tips: string[], scope: Scope | undefined, cursor: Cursor,
  count: number, signal?: AbortSignal): Promise<LogPage> {
  if (!tips.length) return { items: [], cursor, more: false };
  // --skip prevents --follow from observing skipped rename records. Resume at the
  // look-ahead commit with its historical path instead of skipping that rename.
  const file = scope && !scope.directory ? cursor.path ?? scope.path : undefined;
  const start = file && cursor.anchor ? [cursor.anchor] : tips;
  const args = ['log', '--topo-order', '--no-color', '-z', '--encoding=UTF-8', '--format=' + summary,
    '--skip=' + (file ? 0 : cursor.offset), '--max-count=' + (count + 1)];
  if (file) args.push('--follow', '--name-status', '-M');
  args.push('--stdin', '--');
  if (scope?.path) args.push(checkPath(file ?? scope.path));
  const output = await git.text(args, { input: start.map(checkOid).join('\n') + '\n', signal });
  const { items } = parseLog(output, file);
  const more = items.length > count;
  const next = more ? items.pop() : undefined;
  return {
    items, more,
    cursor: { offset: cursor.offset + items.length, path: next?.path, anchor: next?.id },
  };
}

export async function pathMatches(git: Git, tips: string[], scope: Scope, signal?: AbortSignal): Promise<Set<string>> {
  if (!tips.length || !scope.path) return new Set();
  const args = ['log', '--format=%H', '--no-color', '--stdin', '--', checkPath(scope.path)];
  const data = await git.text(args, { input: tips.map(checkOid).join('\n') + '\n', signal, maxBytes: 32 * 1024 * 1024 });
  return new Set(data.split('\n').filter(Boolean));
}

export function parseChanges(raw: string): Change[] {
  const fields = raw.split('\0');
  const changes: Change[] = [];
  let i = 0;
  while (i < fields.length) {
    const header = fields[i++];
    if (!header) continue;
    const [oldMode, newMode, oldId, newId, status] = header.slice(1).split(' ');
    if (!header.startsWith(':') || !/^[ACDMRTUXB]\d*$/.test(status)) throw new UserError('无法解析 Git 文件变更。');
    const oldPath = checkPath(fields[i++]);
    const newPath = /^[RC]/.test(status) ? checkPath(fields[i++]) : oldPath;
    changes.push({
      status,
      before: oldMode === '000000' ? undefined : { mode: oldMode, path: oldPath, oid: checkOid(oldId) },
      after: newMode === '000000' ? undefined : { mode: newMode, path: newPath, oid: checkOid(newId) },
    });
  }
  return changes;
}

export async function changesBetween(git: Git, base: string, id: string, signal?: AbortSignal): Promise<Change[]> {
  const compare = base ? [checkOid(base), checkOid(id)] : ['--root', checkOid(id)];
  const raw = await git.text(['diff-tree', '--no-commit-id', '--no-ext-diff', '--no-textconv', '--raw', '-r',
    '-z', '--no-abbrev', '-M', ...compare, '--'], { signal, maxBytes: 32 * 1024 * 1024 });
  return parseChanges(raw);
}

export async function detail(git: Git, id: string, base?: string, signal?: AbortSignal): Promise<Detail> {
  const raw = await git.text(['show', '-s', '--no-color', '--encoding=UTF-8', '--format=' + summary + '%x00%B',
    checkOid(id), '--'], { signal });
  const fields = raw.split('\0');
  const commit = parseSummary(fields, 0);
  const parent = base ?? commit.parents[0] ?? '';
  const changes = await changesBetween(git, parent, id, signal);
  return { commit, message: fields.slice(5).join('\0').trimEnd(), base: parent, changes };
}

export async function entryAt(git: Git, id: string, path: string, signal?: AbortSignal): Promise<Entry | undefined> {
  const raw = await git.text(['ls-tree', '-z', '--full-tree', checkOid(id), '--', checkPath(path)], { signal });
  if (!raw) return undefined;
  const [mode, type, oid] = raw.slice(0, raw.indexOf('\t')).split(' ');
  if (type === 'tree') return undefined;
  return { mode, path, oid: checkOid(oid) };
}

export const maxBlobSize = 8 * 1024 * 1024;
export type BlobInfo = { size: number; text?: string; reason?: string };

export function decodeBlob(data: Buffer): BlobInfo {
  const size = data.length;
  if (data.subarray(0, 8192).includes(0)) return { size, reason: '二进制文件' };
  try {
    return { size, text: new TextDecoder('utf-8', { fatal: true }).decode(data) };
  } catch {
    return { size, reason: '非 UTF-8 文件' };
  }
}

export async function readBlob(git: Git, entry?: Entry, signal?: AbortSignal): Promise<BlobInfo> {
  if (!entry) return { size: 0, text: '' };
  if (entry.mode === '160000') return { size: 0, text: 'Subproject commit ' + entry.oid + '\n' };
  const size = Number(await git.text(['cat-file', '-s', checkOid(entry.oid)], { signal }));
  if (size > maxBlobSize) return { size, reason: '文件大于 8 MiB' };
  return decodeBlob(await git.raw(['cat-file', 'blob', entry.oid], { signal, maxBytes: maxBlobSize }));
}
