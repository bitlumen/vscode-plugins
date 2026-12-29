const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./repository.cjs');
const { snapshot, detail, logPage, readBlob, entryAt, pathMatches } = require('../out/git/history');
const { touches } = require('../out/git/types');
const { UserError, Cancelled, gitPath } = require('../out/git/client');
const { LaneLayout } = require('../out/graph/lanes');

test('空仓库、取消、越界路径与无效提交 ID', async t => {
  const { git, root } = fixture(t);
  const view = await snapshot(git);
  assert.equal(view.head, '');
  assert.deepEqual(view.tips, []);
  assert.equal((await logPage(git, [], undefined, { offset: 0 }, 10)).more, false);
  assert.throws(() => gitPath(root, root + '/../outside'), UserError);
  await assert.rejects(detail(git, '--help'), UserError);
  await assert.rejects(git.head(AbortSignal.abort()), Cancelled);
  await assert.rejects(git.raw(['--version'], { maxBytes: 2 }), UserError);
});

test('文件历史跨页追溯跨目录改名，目录只匹配原路径，新增和删除使用空白侧', async t => {
  const { git, run, write, commit } = fixture(t);
  const old = '甲/[v1] 名称.ts';
  const current = '乙/文件 空格.ts';
  write(old, 'one\ntwo\n');
  const first = commit('初始 | 版本 %s <html>');
  write(old, 'one\ntwo\nthree\n');
  const second = commit('修改');
  write('乙/readme.md', 'note');
  run('mv', old, current);
  const moved = commit('跨目录改名');
  write(current, 'line\none\ntwo\nthree\n');
  const last = commit('更新\n\n一段正文');
  run('rm', current);
  const removed = commit('删除');
  const view = await snapshot(git);
  const scope = { directory: false, path: current };
  const all = (await logPage(git, [view.head], scope, { offset: 0 }, 10)).items;
  assert.deepEqual(all.map(item => item.id), [removed, last, moved, second, first]);
  assert.deepEqual(all.map(item => item.path), [current, current, current, old, old]);
  assert.equal(all.at(-1).subject, '初始 | 版本 %s <html>');
  const paged = [];
  let cursor = { offset: 0 };
  for (;;) {
    const page = await logPage(git, [view.head], scope, cursor, 1);
    paged.push(...page.items);
    if (!page.more) break;
    cursor = page.cursor;
  }
  assert.deepEqual(paged, all);
  const directory = { directory: true, path: '乙' };
  const ids = await pathMatches(git, [view.head], directory);
  assert.ok(ids.has(moved) && !ids.has(first));
  const previous = (await detail(git, moved)).changes.find(c => c.status.startsWith('R'));
  assert.ok(touches(previous, directory));
  assert.ok(touches(previous, { directory: true, path: '甲' }));
  assert.equal(previous.before.path, old);
  assert.equal(previous.after.path, current);
  const root = await detail(git, first);
  assert.equal(root.base, '');
  assert.equal(root.changes[0].before, undefined);
  assert.equal((await readBlob(git, root.changes[0].after)).text, 'one\ntwo\n');
  assert.equal((await detail(git, removed)).changes[0].after, undefined);
  assert.equal((await readBlob(git, await entryAt(git, second, old))).text, 'one\ntwo\nthree\n');
  assert.equal((await detail(git, last)).message, '更新\n\n一段正文');
  assert.equal((await detail(git, last, first)).base, first);
});

test('固定分支和标签快照，双亲比较、分页与提交图轨道连续', async t => {
  const { git, run, write, commit } = fixture(t);
  write('-first', 'a');
  const start = commit('root');
  run('tag', '-a', 'v1', '-m', 'version');
  run('checkout', '-qb', 'topic');
  write('topic', 'topic'); const topic = commit('topic');
  run('checkout', '-q', 'main');
  write('main', 'main'); const main = commit('main');
  run('merge', '--no-ff', 'topic', '-m', 'merge');
  const merge = run('rev-parse', 'HEAD');
  write('binary', Buffer.from([0, 3, 7])); const binary = commit('binary');
  const view = await snapshot(git);
  assert.ok(view.refs.some(ref => ref.label === 'v1' && ref.id === start));
  const a = await detail(git, merge);
  assert.deepEqual(a.commit.parents, [main, topic]);
  assert.equal(a.changes[0].after.path, 'topic');
  assert.equal((await detail(git, merge, topic)).changes[0].after.path, 'main');
  const blob = await readBlob(git, (await detail(git, binary)).changes[0].after);
  assert.equal(blob.reason, '二进制文件');
  assert.equal(blob.size, 3);
  const full = (await logPage(git, view.tips, undefined, { offset: 0 }, 20)).items;
  const part = await logPage(git, view.tips, undefined, { offset: 0 }, 3);
  write('later', 'later'); commit('later');
  const rest = await logPage(git, view.tips, undefined, part.cursor, 3);
  assert.deepEqual(part.items.concat(rest.items), full);
  const layout = new LaneLayout();
  const once = new LaneLayout();
  const lanes = part.items.map(c => layout.append(c)).concat(rest.items.map(c => layout.append(c)));
  assert.deepEqual(lanes, full.map(c => once.append(c)));
  assert.equal(lanes[1].lines.filter(line => line.part === 'out').length, 2);
  for (let i = 1; i < lanes.length; i++) {
    const ends = lanes[i - 1].lines.filter(l => l.part !== 'in').map(l => l.to);
    assert.deepEqual([...new Set(ends)].sort(), lanes[i].lines.filter(l => l.part !== 'out').map(l => l.from).sort());
  }
});
