import type { Request } from '../src/history/protocol';

declare function acquireVsCodeApi(): { postMessage(value: Request): void };
const host = acquireVsCodeApi();
export function send(value: Request): void { host.postMessage(value); }

export const rowHeight = 34;
const when = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
export function date(ms: number): string { return when.format(ms).replaceAll('/', '-'); }
export function fullDate(ms: number): string { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); }
export const labels: Record<string, string> = {
  A: '新增', D: '删除', M: '修改', T: '类型变更', C: '复制', R: '改名', '=': '相同',
};
