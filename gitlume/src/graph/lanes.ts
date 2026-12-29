import type { Commit, Lane, LaneLine } from '../git/types';

type Track = { target: string; color: number };

/** The bottom tracks of a row are the exact top tracks of the next row, including across pages. */
export class LaneLayout {
  private tracks: Track[] = [];
  private nextColor = 0;

  append(commit: Pick<Commit, 'id' | 'parents'>): Lane {
    const before = this.tracks;
    const existing = before.findIndex(item => item.target === commit.id);
    const column = existing === -1 ? before.length : existing;
    const color = before[column]?.color ?? this.nextColor++;
    const after = before.slice();
    if (existing !== -1) after.splice(existing, 1);
    const parents = Array.from(new Set(commit.parents));
    let index = column;
    for (const [i, parent] of parents.entries()) {
      if (after.some(t => t.target === parent)) continue;
      after.splice(index++, 0, { target: parent, color: i === 0 ? color : this.nextColor++ });
    }
    const positions = new Map(after.map((t, i) => [t.target, i]));
    const lines: LaneLine[] = before.map((t, from) => from === existing
      ? { part: 'in', from, to: column, color }
      : { part: 'through', from, to: positions.get(t.target)!, color: t.color });
    for (const [i, parent] of parents.entries()) {
      const to = positions.get(parent)!;
      lines.push({ part: 'out', from: column, to, color: i === 0 ? color : after[to].color });
    }
    this.tracks = after;
    return { column, color, width: Math.max(column + 1, before.length, after.length), lines };
  }
}
