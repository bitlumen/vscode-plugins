import { Git, UserError, checkAbort } from '../git/client';
import { detail, entryAt, logPage, pathMatches, snapshot, walkCommits, type Cursor } from '../git/history';
import type { Row, Scope, Snapshot } from '../git/types';
import { LaneLayout } from '../graph/lanes';
import type { Selection } from './protocol';

export class Timeline {
  readonly rows = new Map<string, Row>();
  private readonly layout = new LaneLayout();
  private cursor: Cursor = { offset: 0 };
  more = true;

  private constructor(
    readonly git: Git, readonly view: Snapshot, readonly tips: string[],
    readonly scope: Scope | undefined, readonly ref: string, readonly highlight?: string,
    readonly matches?: Set<string>,
  ) {}

  static async create(git: Git, scope: Scope | undefined, ref: string, highlight: string | undefined,
    signal: AbortSignal, previous?: Snapshot): Promise<Timeline> {
    const view = previous ?? await snapshot(git, signal);
    const selected = view.refs.find(item => item.full === ref);
    const start = scope?.revision ?? view.head;
    const tips = scope ? (start ? [start] : []) : selected ? [selected.id] : view.tips;
    const matches = highlight ? await pathMatches(git, tips, { path: highlight, directory: false }, signal) : undefined;
    return new Timeline(git, view, tips, scope, selected?.full ?? '', highlight, matches);
  }

  async page(size: number, signal: AbortSignal): Promise<Row[]> {
    if (!this.more) return [];
    const page = await logPage(this.git, this.tips, this.scope, this.cursor, size, signal);
    checkAbort(signal);
    this.cursor = page.cursor;
    this.more = page.more;
    return this.append(page.items);
  }

  private append(commits: Row[]): Row[] {
    const items: Row[] = [];
    for (const commit of commits) {
      if (this.rows.has(commit.id)) continue;
      const row: Row = { ...commit };
      if (!this.scope) row.lane = this.layout.append(commit);
      if (this.matches) row.matchesPath = this.matches.has(commit.id);
      this.rows.set(row.id, row);
      items.push(row);
    }
    return items;
  }

  async locate(id: string, size: number, signal: AbortSignal, emit: (items: Row[]) => void): Promise<void> {
    if (this.rows.has(id) || !this.more) return;
    if (this.scope && !this.scope.directory) {
      while (this.more && !this.rows.has(id)) emit(await this.page(size, signal));
      return;
    }
    let batch: Row[] = [];
    let found = false;
    let stopped = false;
    const flush = () => {
      this.cursor.offset += batch.length;
      const items = this.append(batch);
      batch = [];
      emit(items);
    };
    await walkCommits(this.git, this.tips, this.cursor.offset, this.scope?.path, signal, item => {
      checkAbort(signal);
      if (batch.length >= size) {
        flush();
        if (found) { stopped = true; return false; }
        size = Math.max(500, size);
      }
      batch.push(item);
      if (item.id === id) found = true;
      return true;
    });
    checkAbort(signal);
    if (!stopped) {
      this.more = false;
      flush();
    }
  }

  async select(id: string, base: string | undefined, signal: AbortSignal): Promise<Selection> {
    const item = this.rows.get(id);
    if (!item || (base && !this.rows.has(base) && !item.parents.includes(base))) {
      throw new UserError('该提交不在已加载的历史中。');
    }
    const result: Selection = await detail(this.git, id, base, signal);
    const other = base && this.rows.get(base);
    if (item.path && other && other.path) {
      const [before, after] = await Promise.all([
        entryAt(this.git, other.id, other.path, signal), entryAt(this.git, id, item.path, signal),
      ]);
      if (before || after) {
        const status = !before ? 'A' : !after ? 'D' : before.path !== after.path ? 'R' : before.oid === after.oid ? '=' : 'M';
        result.pair = { before, after, status };
      }
    }
    return result;
  }
}
