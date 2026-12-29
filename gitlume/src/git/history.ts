import { StringDecoder } from 'node:string_decoder';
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

export type Cursor = {
  offset: number;
  path?: string;
  pending?: { items: Commit[]; more: boolean };
};
export type LogPage = { items: Commit[]; cursor: Cursor; more: boolean };

async function stagedOrigin(git: Git, path: string, signal?: AbortSignal): Promise<string> {
  const raw = await git.text(['diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-ext-diff',
    '--no-textconv', '-M', '--diff-filter=R', '--'], { signal });
  return parseChanges(raw).find(c => c.after?.path === path)?.before?.path ?? path;
}

const logArgs = ['log', '--topo-order', '--no-color', '-z', '--encoding=UTF-8', '--format=' + summary];

export async function logPage(git: Git, tips: string[], scope: Scope | undefined, cursor: Cursor,
  count: number, signal?: AbortSignal): Promise<LogPage> {
  if (!tips.length) return { items: [], cursor, more: false };
  if (!scope || scope.directory) {
    const args = [...logArgs, '--skip=' + cursor.offset, '--max-count=' + (count + 1), '--stdin', '--'];
    if (scope?.path) args.push(checkPath(scope.path));
    const output = await git.text(args, { input: tips.map(checkOid).join('\n') + '\n', signal });
    const fields = output.split('\0');
    const items: Commit[] = [];
    for (let i = 0; i < fields.length;) {
      if (!fields[i]) { i++; continue; }
      items.push(parseSummary(fields, i));
      i += 5;
    }
    const more = items.length > count;
    if (more) items.pop();
    return { items, more, cursor: { offset: cursor.offset + items.length } };
  }

  // A single look-ahead commit loses parallel parent chains. Revisit the original
  // tips and path instead. Amortize the replay with bounded, growing read-ahead.
  const next = { ...cursor };
  let pending = cursor.pending;
  if (!pending || (pending.items.length < count && pending.more)) {
    const limit = Math.max(count, Math.min(cursor.offset, 2048));
    const items: Commit[] = [];
    let bytes = 0;
    let more = false;
    await walkCommits(git, tips, next, scope, signal, item => {
      if (items.length >= count && (items.length >= limit || bytes >= 2 * 1024 * 1024)) {
        more = true;
        return false;
      }
      bytes += Buffer.byteLength(item.subject) + Buffer.byteLength(item.author) + Buffer.byteLength(item.path ?? '');
      if (bytes > 16 * 1024 * 1024) throw new UserError('Git 输出超出大小限制，请缩小范围。');
      items.push(item);
      return true;
    });
    pending = { items, more };
  }
  const items = pending.items.slice(0, count);
  next.offset += items.length;
  next.pending = { items: pending.items.slice(count), more: pending.more };
  return { items, cursor: next, more: next.pending.items.length > 0 || next.pending.more };
}

/** Read a NUL-delimited summary and its optional name-status records across pipe boundaries. */
function logReader(path: string | undefined, visit: (item: Commit) => boolean) {
  const fields: string[] = [];
  let item: Commit | undefined;
  let changed = false;
  let pathsLeft = 0;
  let before: string | undefined;
  function flush(): boolean {
    // -c also prints empty merge headers. Only a combined change belongs in
    // the file history; the parents already describe inherited content.
    const keepGoing = !item || (path !== undefined && !changed) || visit(item);
    item = undefined;
    changed = false;
    return keepGoing;
  }
  function field(value: string): boolean {
    if (pathsLeft) {
      pathsLeft--;
      if (pathsLeft) before = value;
      else {
        if (item && before && value === path && before !== path) {
          item.previousPath = before;
          path = before;
        }
        before = undefined;
      }
      return true;
    }
    if (!value && !fields.length) return true;
    if (item) {
      if (!isId(value)) {
        const status = value.replace(/^\n/, '');
        if (!/^[ACDMRTUXB]+\d*$/.test(status)) throw new UserError('无法解析历史文件状态。');
        // Combined merge statuses (e.g. MM) have one path, ordinary renames two.
        pathsLeft = /^[RC]\d*$/.test(status) ? 2 : 1;
        changed = true;
        return true;
      }
      if (!flush()) return false;
    }
    fields.push(value);
    if (fields.length < 5) return true;
    item = parseSummary(fields, 0);
    fields.length = 0;
    if (path === undefined) return flush();
    item.path = path;
    return true;
  }
  function finish(): void {
    if (fields.length || pathsLeft) throw new UserError('Git 历史记录格式无效。');
    flush();
  }
  return { field, finish };
}

export async function walkCommits(git: Git, tips: string[], cursor: Cursor, scope: Scope | undefined,
  signal: AbortSignal | undefined, visit: (item: Commit) => boolean): Promise<void> {
  if (!tips.length) return;
  const args = [...logArgs];
  const file = scope && !scope.directory;
  let skip = 0;
  if (file) {
    cursor.path ??= scope.revision ? scope.path : await stagedOrigin(git, scope.path, signal);
    // --skip would hide the rename records required by --follow. Decode them
    // before counting output rows, including combined diffs for resolved merges.
    skip = cursor.offset;
    args.push('--follow', '-M', '-c', '--name-status');
  } else args.push('--skip=' + cursor.offset);
  args.push('--stdin', '--');
  if (scope?.path) args.push(checkPath(cursor.path ?? scope.path));
  const reader = logReader(cursor.path, item => {
    if (!skip) return visit(item);
    skip--;
    return true;
  });
  const decoder = new StringDecoder('utf8');
  let tail = '';
  let stopped = false;
  await git.raw(args, {
    input: tips.map(checkOid).join('\n') + '\n', signal, timeout: 120_000,
    onChunk(chunk) {
      const parts = (tail + decoder.write(chunk)).split('\0');
      tail = parts.pop()!;
      if (tail.length > 2 * 1024 * 1024) throw new UserError('单条提交信息过长，无法继续读取。');
      for (const part of parts) {
        if (!reader.field(part)) { stopped = true; return false; }
      }
      return true;
    },
  });
  if (!stopped) {
    if (tail || decoder.end()) throw new UserError('Git 历史记录格式无效。');
    reader.finish();
  }
}

export async function pathMatches(git: Git, tips: string[], scope: Scope, signal?: AbortSignal): Promise<Set<string>> {
  if (!tips.length || !scope.path) return new Set();
  const tracked = scope.directory ? scope.path : await stagedOrigin(git, scope.path, signal);
  // Use exactly the same combined merge and rename handling as file history.
  if (!scope.directory && await entryAt(git, tips[0], tracked, signal)) {
    const matches = new Set<string>();
    let bytes = 0;
    await walkCommits(git, tips, { offset: 0, path: tracked }, scope, signal, item => {
      bytes += item.id.length + 1;
      if (bytes > 32 * 1024 * 1024) throw new UserError('Git 输出超出大小限制，请缩小范围。');
      matches.add(item.id);
      return true;
    });
    return matches;
  }
  const args = ['log', '--format=%H', '--no-color', '--stdin', '--', checkPath(tracked)];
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

/** Resolve a historical file to its worktree name using committed and then staged renames. */
export async function currentPath(git: Git, id: string, file: string, signal?: AbortSignal): Promise<string> {
  const head = await git.head(signal);
  if (!head) return file;
  const rename = async (args: string[], current: string) => {
    const raw = await git.text([...args, '--raw', '--no-abbrev', '-z', '--no-ext-diff', '--no-textconv', '-M',
      '--diff-filter=R', '--'], { signal });
    return parseChanges(raw).find(c => c.before?.path === current)?.after?.path ?? current;
  };
  if (id !== head && !await entryAt(git, head, file, signal)) {
    file = await rename(['diff-tree', '-r', '--no-commit-id', checkOid(id), checkOid(head)], file);
  }
  return rename(['diff', '--cached', checkOid(head)], file);
}

/** Keep divergent history pinned to the chosen commit, even for a same-named working file. */
export async function fileScopeAt(git: Git, id: string, file: string, signal?: AbortSignal): Promise<Scope> {
  checkOid(id);
  checkPath(file);
  const head = await git.head(signal);
  if (!head || (id !== head && await git.text(['merge-base', id, checkOid(head)], { signal, allow: [1] }) !== id)) {
    return { path: file, directory: false, revision: id };
  }
  return { path: await currentPath(git, id, file, signal), directory: false };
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
