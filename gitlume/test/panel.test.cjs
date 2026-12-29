const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');

// Deliver real panel messages with a controlled completion order for Git lookups.
function graph(t) {
  const updates = [];
  const pending = [];
  const ids = ['a'.repeat(40), 'b'.repeat(40)];
  const subscription = { dispose() {} };
  const webview = {
    asWebviewUri: value => value,
    onDidReceiveMessage(fn) { this.receive = fn; return subscription; },
    postMessage(message) { updates.push(message); },
  };
  const panel = { webview, onDidDispose(fn) { this.dispose = fn; return subscription; } };
  const vscode = {
    window: { createWebviewPanel: () => panel },
    Uri: { joinPath: (...parts) => parts.join('/') }, ViewColumn: { Active: 1 },
    workspace: { getConfiguration: () => ({ get: () => 10 }) },
  };
  const file = require.resolve('../out/history/panel');
  const load = createRequire(file);
  const exports = {};
  const modules = {
    vscode,
    '../git/repositories': { ensureOpen() {}, keyOf: () => 'repo' },
    './documents': { HistoryDocuments: class { dispose() {} } },
  };
  compileFunction(readFileSync(file, 'utf8'), ['exports', 'require'], { filename: file })(
    exports, name => modules[name] ?? load(name));
  const panels = new exports.HistoryPanels('test');
  t.after(() => panels.dispose());
  const git = {
    root: 'repo', head: async () => ids[0], branch: async () => 'main',
    async text([command], { signal }) {
      if (command === 'for-each-ref') return '';
      if (command === 'log') return ids.map(id => [id, '', 'author', '1', 'subject', ''].join('\0')).join('');
      assert.equal(command, 'rev-parse');
      return new Promise(resolve => pending.push({ signal, resolve }));
    },
  };
  const api = { onDidCloseRepository: () => subscription };
  const repo = { state: { onDidChange: () => subscription } };
  panels.open({ api, repo, git });
  const send = message => { webview.receive(message); return setImmediate(); };
  return { send, pending, updates, ids };
}

test('旧提交 ID 查询晚于新查询返回时，不抢占当前提交', async t => {
  const { send, pending, updates, ids } = graph(t);
  await send({ type: 'ready' });
  for (const id of ids) await send({ type: 'locate', id: id.slice(0, 8) });
  pending[1].resolve(ids[1]);
  await setImmediate();
  pending[0].resolve(ids[0]);
  await setImmediate();
  assert.deepEqual(updates.filter(msg => msg.type === 'focus').map(msg => msg.id), [ids[1]]);
  assert.equal(pending[0].signal.aborted, true);
});

test('提交 ID 解析期间取消或切换分支，迟到的查询不能重置列表', async t => {
  const { send, pending, updates, ids } = graph(t);
  await send({ type: 'ready' });
  for (const action of [{ type: 'cancel' }, { type: 'branch', ref: 'HEAD' }]) {
    await send({ type: 'locate', id: ids[0].slice(0, 8), all: true });
    const query = pending.at(-1);
    await send(action);
    query.resolve(ids[0]);
    await setImmediate();
    assert.equal(query.signal.aborted, true);
  }
  assert.deepEqual(updates.filter(msg => msg.type === 'init').map(msg => msg.info.ref), ['', 'HEAD']);
  assert.equal(updates.some(msg => msg.type === 'focus' || msg.type === 'notice'), false);
  assert.deepEqual(updates.at(-1), { type: 'busy', loading: false, locating: false });
});
