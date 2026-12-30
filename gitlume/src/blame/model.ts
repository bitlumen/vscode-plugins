import { type Git, checkPath, checkAbort, UserError } from '../git/client';
import { entryAt } from '../git/history';

export interface Attribution {
  id?: string;
  file?: string;
  author: string;
  time?: number;
  subject: string;
}
const uncommitted: Attribution = { author: '未提交', subject: '此行尚未提交' };

// core.quotepath=false keeps UTF-8 intact. Git still C-quotes special characters.
function originalPath(value: string): string {
  if (!value.startsWith('"')) return value;
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
  return value.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
    code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : escapes[code] ?? code);
}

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
      const id = current.id && current.id + '/' + current.file;
      if (id && !byId.has(id)) byId.set(id, current);
      result.set(line, id ? byId.get(id)! : uncommitted);
      current = undefined;
    } else if (current.id) {
      if (part.startsWith('author ')) current.author = part.slice(7);
      else if (part.startsWith('author-time ')) current.time = Number(part.slice(12)) * 1000;
      else if (part.startsWith('summary ')) current.subject = part.slice(8);
      else if (part.startsWith('filename ')) current.file = originalPath(part.slice(9));
    }
  }
  return result;
}

export interface LineRange { start: number; end: number }

export function requiredRanges(total: number, visible: LineRange[]): LineRange[] {
  if (total <= 3000) return [{ start: 0, end: total - 1 }];
  const ranges: LineRange[] = [];
  for (const part of [...visible].sort((a, b) => a.start - b.start)) {
    const start = Math.max(0, part.start - 75);
    const end = Math.min(total - 1, part.end + 75);
    const last = ranges.at(-1);
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
  }
  return ranges;
}

export async function blame(git: Git, file: string, text: string, range: LineRange | LineRange[],
  signal?: AbortSignal): Promise<Map<number, Attribution>> {
  if (Buffer.byteLength(text) > 16 * 1024 * 1024) throw new UserError('文件超过 16 MiB，已停用代码归属。');
  const result = new Map<number, Attribution>();
  const total = text.length ? (text.match(/\n/g)?.length ?? 0) + (text.endsWith('\n') ? 0 : 1) : 0;
  const ranges = (Array.isArray(range) ? range : [range])
    .map(({ start, end }) => ({ start, end: Math.min(end, total - 1) }))
    .filter(({ start, end }) => start <= end);
  if (!ranges.length) return result;
  checkPath(file);
  try {
    const raw = await git.text([
      'blame', '--line-porcelain', '--encoding=UTF-8',
      ...ranges.flatMap(({ start, end }) => ['-L', `${start + 1},${end + 1}`]),
      '--contents', '-', '--', file,
    ], { input: text, maxBytes: 32 * 1024 * 1024, signal });
    return parseBlame(raw);
  } catch (error) {
    checkAbort(signal);
    const head = await git.head(signal);
    if (head && await entryAt(git, head, file, signal)) throw error;
    for (const { start, end } of ranges) {
      for (let i = start; i <= end; i++) result.set(i, uncommitted);
    }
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
