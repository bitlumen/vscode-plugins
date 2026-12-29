const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Timeline } = require('../out/history/timeline');
const { fileScopeAt } = require('../out/git/history');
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

test('从未合并分支追溯文件时固定到所选版本，不受当前分支同名文件及暂存改名影响', async t => {
  const { git, write, commit, run } = fixture(t);
  const signal = new AbortController().signal;
  write('original.txt', 'start\n');
  const first = commit('root');
  run('checkout', '-qb', 'topic');
  run('mv', 'original.txt', 'shared.txt');
  const rename = commit('rename on topic');
  write('shared.txt', 'topic\n');
  const selected = commit('update on topic');
  run('checkout', '-q', 'main');
  write('main-only.txt', 'other content\n');
  const main = commit('different file');
  run('mv', 'main-only.txt', 'shared.txt');
  const branch = await fileScopeAt(git, selected, 'shared.txt', signal);
  assert.equal(branch.revision, selected);
  const list = await Timeline.create(git, branch, '', undefined, signal);
  const rows = [...await list.page(1,signal), ...await list.page(5,signal)];
  assert.deepEqual(rows.map(row => row.id), [selected,rename,first]);
  const current = await fileScopeAt(git, main, 'main-only.txt', signal);
  assert.deepEqual(current, {path:'shared.txt',directory:false});
  assert.equal(run('branch','--show-current'),'main');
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

test('跨页定位命中后可继续翻页，包含特殊字符的标题不乱码、不重复', async t=>{
  const { git, write, commit } = fixture(t);
  const signal = new AbortController().signal;
  const ids = [];
  for (let i=0;i<7;i++) {
    write('a.txt', String(i));
    ids.unshift(commit('变更 ' + i + ' | 内容'));
  }
  const list = await Timeline.create(git,undefined,'',undefined,signal);
  const collected = [];
  await list.locate(ids[1],3,signal,items=>collected.push(...items));
  assert.equal(list.more, true);
  assert.equal(collected.length, 3);
  assert.equal(collected[1].subject,'变更 5 | 内容');
  collected.push(...await list.page(2,signal));
  await list.locate(ids.at(-1),3,signal,items=>collected.push(...items));
  assert.deepEqual(collected.map(r=>r.id),ids);
  assert.equal(list.more,false);
});

test('流式读取能跨缓冲区解析中文、空作者和空标题', async()=>{
  const { walkCommits } = require('../out/git/history');
  const id = 'f'.repeat(40);
  const title = '超长提交标题'.repeat(12000);
  const buffer = Buffer.from([id,'','甲','1',title,id,id,'','2','',''].join('\0'));
  const git = { raw: async (_, opts) => {
    for (let i=0;i<buffer.length;i+=103) opts.onChunk(buffer.subarray(i,i+103));
  }};
  const list=[];
  await walkCommits(git,[id],0,undefined,new AbortController().signal,c=>{list.push(c); return true;});
  assert.equal(list.length,2);
  assert.equal(list[0].subject,title);
  assert.equal(list[1].subject,'');
  assert.equal(list[1].author,'');
});
