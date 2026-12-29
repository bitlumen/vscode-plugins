import { type Git, checkPath, checkAbort, UserError } from '../git/client';
import { entryAt } from '../git/history';

export interface Attribution {
  id?: string;
  author: string;
  time?: number;
  subject: string;
}
const uncommitted: Attribution = { author: '未提交', subject: '此行尚未提交' };

export function parseBlame(data: string): Map<number, Attribution> {
  const result = new Map<number, Attribution>();
  const byId = new Map<string, Attribution>();
  let current: Attribution | undefined;
  let line = -1;
  for (const part of data.split('\n')) {
    const header = /^([a-f0-9]{40}|[a-f0-9]{64}) \d+ (\d+)(?: \d+)?$/.exec(part);
    if (header) {
      line = Number(header[2]) - 1;
      current = /^0+$/.test(header[1]) ? uncommitted : { id: header[1], author: '', subject: '' };
      continue;
    }
    if (!current) continue;
    if (part.startsWith('\t')) {
      const id = current.id;
      if (id && !byId.has(id)) byId.set(id, current);
      result.set(line, id ? byId.get(id)! : uncommitted);
      current = undefined;
    } else if (current.id) {
      if (part.startsWith('author ')) current.author = part.slice(7);
      else if (part.startsWith('author-time ')) current.time = Number(part.slice(12)) * 1000;
      else if (part.startsWith('summary ')) current.subject = part.slice(8);
    }
  }
  return result;
}

export interface LineRange { start: number; end: number }

export function requiredRange(total: number, visible: LineRange[], cursor: number, whole: boolean): LineRange {
  if (total <= 3000) return { start: 0, end: total - 1 };
  const range = whole && visible.length ? visible : [{ start: cursor, end: cursor }];
  return { start: Math.max(0, range[0].start - 75), end: Math.min(total - 1, range.at(-1)!.end + 75) };
}

export async function blame(git: Git, file: string, text: string, range: LineRange, signal?: AbortSignal): Promise<Map<number, Attribution>> {
  if (Buffer.byteLength(text) > 16 * 1024 * 1024) throw new UserError('文件超过 16 MiB，已停用代码归属。');
  const result = new Map<number, Attribution>();
  const total = text.length ? (text.match(/\n/g)?.length ?? 0) + (text.endsWith('\n') ? 0 : 1) : 0;
  const last = Math.min(range.end + 1, total);
  if (last <= range.start) return result;
  checkPath(file);
  try {
    const raw = await git.text([
      'blame', '--line-porcelain', '--encoding=UTF-8', '-L', `${range.start + 1},${last}`,
      '--contents', '-', '--', file,
    ], { input: text, maxBytes: 32 * 1024 * 1024, signal });
    return parseBlame(raw);
  } catch (error) {
    checkAbort(signal);
    const head = await git.head(signal);
    if (head && await entryAt(git, head, file, signal)) throw error;
    for (let i = range.start; i < last; i++) result.set(i, uncommitted);
    return result;
  }
}

export function label(value: Attribution, whole: boolean): string {
  if (!value.id) return value.author;
  const time = value.time === undefined ? '' : new Date(value.time).toLocaleDateString('sv-SE');
  const name = value.author.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 40);
  // Keep the decoration inside its fixed-width gutter, including wide CJK characters.
  let short = '';
  let columns = 0;
  for (const char of name) {
    columns += char.codePointAt(0)! > 255 ? 2 : 1;
    if (columns > 11) { short += '…'; break; }
    short += char;
  }
  return whole ? `${value.id.slice(0, 7)}  ${time}  ${short}`
    : `${name} · ${time} · ${value.subject.replace(/[\x00-\x1f]/g, ' ').slice(0, 120)}`;
}
