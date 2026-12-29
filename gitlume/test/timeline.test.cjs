const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Timeline } = require('../out/history/timeline');
const { UserError } = require('../out/git/client');
const { fixture } = require('./repository.cjs');

test('历史标签按提交限制操作，可直接对比改名前后已加载的任意版本', async t => {
  const { run, commit, git, write } = fixture(t);
  const signal = new AbortController().signal;
  write('old.txt', 'a\nb\nc\n');
  const root = commit('first');
  run('mv', 'old.txt', 'new.txt'); commit('renamed');
  write('new.txt', 'd\ne\nf\n');
  const head = commit('last');
  const list = await Timeline.create(git, {path:'new.txt', directory:false}, '', undefined, signal);
  await list.page(1,signal);
  await assert.rejects(list.select(root, undefined,signal), UserError);
  await list.page(2,signal);
  const pair = (await list.select(head,root,signal)).pair;
  assert.equal(pair.before.path,'old.txt');
  assert.equal(pair.after.path,'new.txt');
  assert.equal(list.more,false);
  await assert.rejects(list.select(head,'--not-a-commit',signal), UserError);
});

test('图中按路径高亮而不丢弃其他提交，切换引用范围复用相同快照', async t => {
  const { git, write, commit, run } = fixture(t);
  const signal = new AbortController().signal;
  write('demo','1'); const first = commit('first');
  run('branch','other');
  write('test','2'); commit('second');
  const list = await Timeline.create(git,undefined,'','demo',signal);
  const page = await list.page(3,signal);
  assert.deepEqual(page.map(r => r.matchesPath), [false,true]);
  run('branch','-f','other','HEAD');
  const filtered = await Timeline.create(git,undefined,'refs/heads/other',undefined,signal,list.view);
  assert.deepEqual((await filtered.page(3,signal)).map(r => r.id), [first]);
});
