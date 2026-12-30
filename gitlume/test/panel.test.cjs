const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');

// Deliver real panel messages with a controlled completion order for Git lookups.
function graph(t, pageSize = 10, singleFile = false, state = new Map()) {
  const updates = [];
  const pending = [];
  const ids = ['a'.repeat(40), 'b'.repeat(40)];
  const subscription = { dispose() {} };
  const webview = {
    asWebviewUri: value => value,
    onDidReceiveMessage(fn) { this.receive = fn; return subscription; },
    postMessage(message) { updates.push(message); },
  };
  const panel = { webview, reveal() {}, onDidDispose(fn) { this.dispose = fn; return subscription; } };
  const vscode = {
    window: { createWebviewPanel: () => panel },
    Uri: { joinPath: (...parts) => parts.join('/') }, ViewColumn: { Active: 1 },
    workspace: { getConfiguration: () => ({ get: () => pageSize }) },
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
  const panels = new exports.HistoryPanels('test', {
    get: key => state.get(key), update: async (key, value) => state.set(key, value),
  });
  t.after(() => panels.dispose());
  const git = {
    root: 'repo', head: async () => ids[0], branch: async () => 'main',
    async raw([command], { onChunk }) {
      assert.equal(command, 'log');
      const status = singleFile ? ['M', 'a.txt'] : [];
      onChunk(Buffer.from(ids.map(id => [id, '', 'author', '1', 'subject', ...status, ''].join('\0')).join('')));
    },
    async text([command], { signal }) {
      if (command === 'for-each-ref') return '';
      if (command === 'log') return ids.map(id => [id, '', 'author', '1', 'subject', ''].join('\0')).join('');
      assert.equal(command, 'rev-parse');
      return new Promise(resolve => pending.push({ signal, resolve }));
    },
  };
  const api = { onDidCloseRepository: () => subscription };
  const repo = { state: { onDidChange: () => subscription } };
  panels.open({ api, repo, git }, singleFile ? { path: 'a.txt', directory: false, revision: ids[0] } : undefined);
  const send = message => { webview.receive(message); return setImmediate(); };
  return { send, pending, updates, ids, reveal: id => panels.open({ api, repo, git }, undefined, id) };
}

test('从归属卡片跳转时解除原有分支限制并选中目标', async t => {
  const { send, updates, ids, reveal } = graph(t);
  await send({ type:'ready' });
  await send({ type:'branch', ref:'HEAD' });
  reveal(ids[1]);
  await setImmediate();
  assert.equal(updates.filter(msg=>msg.type === 'init').at(-1).info.ref, '');
  assert.deepEqual(updates.find(msg=>msg.type === 'focus'), { type:'focus', id:ids[1], external:true });
});

test('切换变更文件视图只保存合法偏好，不重新查询历史，其他面板读取同一偏好', async t => {
  const state = new Map();
  const first = graph(t, 10, false, state);
  await first.send({ type: 'ready' });
  assert.equal(first.updates.find(m=>m.type === 'init').info.changeView, 'tree');
  first.updates.length = 0;
  await first.send({ type:'changeView', mode:'list' });
  await first.send({ type:'changeView', mode:'bad' });
  assert.deepEqual(first.updates, [{ type:'changeView', mode:'list' }]);
  const second = graph(t, 10, true, state);
  await second.send({ type: 'ready' });
  assert.equal(second.updates.find(m=>m.type === 'init').info.changeView, 'list');
});

test('无效页长回退到默认值，文件历史不会反复返回空页', async t => {
  const { send, updates, ids } = graph(t, 'invalid', true);
  await send({ type: 'ready' });
  const page = updates.find(msg => msg.type === 'page');
  assert.deepEqual(page.items.map(item => item.id), ids);
  assert.equal(page.more, false);
});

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
