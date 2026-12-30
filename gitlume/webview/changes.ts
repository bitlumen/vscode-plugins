import { changePath, type Change } from '../src/git/types';

export interface FileRow {
  kind: 'file';
  index: number;
  path: string;
  previous?: string;
  name: string;
  status: string;
  depth: number;
}

interface FolderRow {
  kind: 'folder';
  path: string;
  name: string;
  count: number;
  depth: number;
}

export type ChangeRow = FileRow | FolderRow;

// Keep the original index, including -1 for a file-to-file comparison, throughout presentation.
export function fileRow(change: Change, index: number): FileRow {
  const path = changePath(change);
  return {
    kind: 'file', index, path, status: change.status[0], depth: 0,
    name: path.slice(path.lastIndexOf('/') + 1),
    previous: change.before?.path === path ? undefined : change.before?.path,
  };
}

interface Folder {
  folders: Map<string, Folder>;
  files: FileRow[];
  count: number;
}

function folder(): Folder {
  return { folders: new Map(), files: [], count: 0 };
}

const names = new Intl.Collator('zh-CN', { numeric: true });

/** Compact runs of single subdirectories without hiding files alongside the subdirectories. */
export function treeRows(files: FileRow[]): ChangeRow[] {
  const root = folder();
  for (const file of files) {
    let current = root;
    for (const part of file.path.split('/').slice(0, -1)) {
      if (!current.folders.has(part)) current.folders.set(part, folder());
      current = current.folders.get(part)!;
      current.count++;
    }
    current.files.push(file);
  }

  const rows: ChangeRow[] = [];
  function visit(current: Folder, prefix: string, depth: number) {
    for (let [name, child] of [...current.folders].sort(([a], [b]) => names.compare(a, b))) {
      while (child.folders.size === 1 && !child.files.length) {
        const [next, sub] = child.folders.entries().next().value!;
        name += '/' + next;
        child = sub;
      }
      const path = prefix + name;
      rows.push({ kind: 'folder', path, name, count: child.count, depth });
      visit(child, path + '/', depth + 1);
    }
    current.files.sort((a, b) => names.compare(a.name, b.name));
    for (const file of current.files) rows.push({ ...file, depth });
  }
  visit(root, '', 0);
  return rows;
}

export function visibleRows(rows: ChangeRow[], collapsed: Set<string>): ChangeRow[] {
  if (!collapsed.size) return rows;
  let closedDepth = Infinity;
  return rows.filter(row => {
    if (row.depth > closedDepth) return false;
    closedDepth = row.kind === 'folder' && collapsed.has(row.path) ? row.depth : Infinity;
    return true;
  });
}
