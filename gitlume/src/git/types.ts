export type Scope = { path: string; directory: boolean };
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

export function touches(change: Change, scope: Scope, item?: Commit): boolean {
  return [change.before, change.after].some(entry => {
    if (!entry) return false;
    if (scope.directory) return !scope.path || entry.path.startsWith(scope.path + '/');
    return entry.path === (item?.path ?? scope.path) || entry.path === item?.previousPath;
  });
}
