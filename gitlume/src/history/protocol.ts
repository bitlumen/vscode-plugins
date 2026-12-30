import type { Change, Detail, Reference, Row, Scope } from '../git/types';

export type Selection = Detail & {
  /** Explicit file-to-file comparison across paths even if Git reports a delete plus add. */
  pair?: Change;
};
export type PanelInfo = {
  changeView?: 'tree' | 'list';
  repo: string;
  graph: boolean;
  branch: string;
  refs: Reference[];
  ref: string;
  scope?: Scope;
  highlight?: string;
};

export type Update =
  | { type: 'changeView'; mode: 'tree' | 'list' }
  | { type: 'init'; info: PanelInfo }
  | { type: 'page'; items: Row[]; more: boolean }
  | { type: 'focus'; id: string; external?: boolean }
  | { type: 'detail'; value: Selection }
  | { type: 'busy'; loading: boolean; locating: boolean }
  | { type: 'notice'; message: string; target?: string }
  | { type: 'stale' };

export type Request =
  | { type: 'changeView'; mode: 'tree' | 'list' }
  | { type: 'ready' | 'refresh' | 'more' | 'cancel' | 'choosePath' | 'clearPath' }
  | { type: 'branch'; ref: string }
  | { type: 'locate'; id: string; all?: boolean }
  | { type: 'select'; id: string; base?: string }
  | { type: 'graph' | 'copy'; id: string }
  | { type: 'change'; id: string; base: string; index: number; action: 'diff' | 'work' | 'view' | 'history' };
