export type Scope = { path: string; directory: boolean; revision?: string };
export type Reference = { full: string; label: string; kind: 'branch' | 'remote' | 'tag' | 'head'; id: string };
export type Snapshot = { head: string; branch: string; refs: Reference[]; tips: string[] };
export type Commit = {
  id: string;
  parents: string[];
  author: string;
  time: number;
  subject: string;
  path?: string;
  previousPath?: string;
};
export type Entry = { path: string; oid: string; mode: string };
export type Change = { status: string; before?: Entry; after?: Entry };
export type Detail = {
  commit: Commit;
  message: string;
  base: string;
  changes: Change[];
};
export type LaneLine = {
  from: number; to: number; color: number; part: 'in' | 'out' | 'through';
};
export type Lane = { column: number; color: number; width: number; lines: LaneLine[] };
export type Row = Commit & { lane?: Lane; matchesPath?: boolean };

export function changePath(change: Change): string {
  return (change.after ?? change.before)!.path;
}

/** Git treats a literal path as recursive when a file and a directory replace each other. */
export function nestedPaths(paths: string[]): [string, string][] {
  const unique = new Set(paths);
  const result: [string, string][] = [];
  for (const child of unique) {
    for (let i = child.indexOf('/'); i >= 0; i = child.indexOf('/', i + 1)) {
      const parent = child.slice(0, i);
      if (unique.has(parent)) result.push([parent, child]);
    }
  }
  return result;
}

export function touches(change: Change, scope: Scope, item?: Commit): boolean {
  return [change.before, change.after].some(entry => {
    if (!entry) return false;
    if (scope.directory) return !scope.path || entry.path.startsWith(scope.path + '/');
    return entry.path === (item?.path ?? scope.path) || entry.path === item?.previousPath;
  });
}
