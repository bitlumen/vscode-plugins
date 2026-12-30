const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatOverview, selectRepository } = require('../out/git/overview');

test('仓库行保留提交图，更改标题栏只显示 AI 按钮，更多菜单仍能打开提交图', () => {
  const { menus, commands } = require('../package.json').contributes;
  assert.deepEqual(menus['scm/repository'], [
    { command: 'gitlume.openGraph', when: 'scmProvider == git', group: 'inline@10' },
  ]);
  assert.equal(commands.find(c => c.command === 'gitlume.openGraph').icon, '$(git-merge)');
  assert.equal(commands.find(c => c.command === 'gitlume.generateMessage').icon, '$(sparkle)');
  assert.deepEqual(menus['scm/title'], [
    { submenu: 'gitlume.actions', group: 'gitlume@1', when: 'scmProvider == git' },
    { command: 'gitlume.generateMessage', group: 'navigation@81', when: 'scmProvider == git' },
  ]);
  assert.ok(menus['gitlume.actions'].some(item => item.command === 'gitlume.openGraph'));
  assert.ok(menus['gitlume.actions'].some(item => item.command === 'gitlume.regenerateMessage'));
});

function repository(path, HEAD) {
  return {
    rootUri: { fsPath: path, toString: () => 'file://' + path },
    state: { HEAD, indexChanges: [] },
  };
}

test('侧栏按完整仓库路径选择，不依赖仓库顺序或同名目录', async () => {
  const a = repository('/a/app');
  const b = repository('/b/app');
  assert.equal(await selectRepository([a, b], b.rootUri, assert.fail), b);
  assert.equal(await selectRepository([a], b.rootUri, assert.fail), undefined);
});

test('无指定目标时，单仓库直接使用，多仓库可选择或取消', async () => {
  const a = repository('/a');
  const b = repository('/b');
  assert.equal(await selectRepository([], undefined, assert.fail), undefined);
  assert.equal(await selectRepository([a], undefined, assert.fail), a);
  assert.equal(await selectRepository([a, b], undefined, async list => list[1]), b);
  assert.equal(await selectRepository([a, b], undefined, async () => undefined), undefined);
});

test('概览显示已暂存项和本地记录的上下游计数，保留零值', () => {
  const repo = repository('/中文 路径', {
    name: 'main', commit: '0123456789abcdef',
    upstream: { remote: 'origin', name: 'main' }, ahead: 2, behind: 0,
  });
  repo.state.indexChanges.push({}, {});
  const summary = formatOverview(repo);
  assert.match(summary, /\/中文 路径/);
  assert.match(summary, /HEAD  0123456789ab\n/);
  assert.match(summary, /已暂存  2 项/);
  assert.match(summary, /origin\/main  ↑2 ↓0/);
});

test('新分支、分离 HEAD 和状态未知各自有明确提示', () => {
  const unborn = formatOverview(repository('/new', { name: 'main' }));
  assert.match(unborn, /尚无提交/);
  assert.match(unborn, /上游  未设置/);
  assert.match(formatOverview(repository('/detached', { commit: '1234567' })), /分离 HEAD/);
  assert.match(formatOverview(repository('/unknown')), /暂时不可用/);
});

test('尚未计算的领先落后数量不显示为零', () => {
  const repo = repository('/x', { name: 'dev', upstream: { remote: 'origin', name: 'dev' } });
  assert.match(formatOverview(repo), /↑\? ↓\?/);
});
