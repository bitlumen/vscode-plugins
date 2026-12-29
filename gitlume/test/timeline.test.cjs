const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Timeline } = require('../out/history/timeline');
const { fileScopeAt } = require('../out/git/history');
const { UserError } = require('../out/git/client');
const { fixture } = require('./repository.cjs');

test('单文件跨合并分页保留两条父链，归属的冲突解决提交可定位且只高亮一次', async t => {
  const { git, run, write, commit } = fixture(t);
  const { blame } = require('../out/blame/model');
  const signal = new AbortController().signal;
  const scope = { path: 'file.txt', directory: false };
  write('旧.txt', 'old\n');
  const first = commit('root');
  run('mv', '旧.txt', scope.path);
  const rename = commit('rename');
  const branches = [];
  run('branch', 'topic');
  for (const branch of ['main', 'topic']) {
    run('checkout', '-q', branch);
    for (let i = 0; i < 4; i++) {
      write(scope.path, branch + i + '\n');
      branches.push(commit(branch + i));
    }
  }
  run('checkout', '-q', 'main');
  assert.throws(() => run('merge', 'topic', '-m', 'conflict'), { status: 1 });
  write(scope.path, 'resolution\n');
  const merge = commit('resolve');
  const line = (await blame(git, scope.path, 'resolution\n', { start: 0, end: 0 })).get(0);
  assert.equal(line.id, merge);
  run('checkout', '-qb', 'unrelated');
  write('other', 'elsewhere');
  commit('elsewhere');
  run('checkout', '-q', 'main');
  run('merge', '--no-ff', 'unrelated', '-m', 'irrelevant merge');
  const head = await git.head();
  const full = await Timeline.create(git, scope, '', undefined, signal);
  const expected = await full.page(150, signal);
  assert.equal(expected[0].id, merge);
  assert.equal(expected.length, branches.length + 3);
  assert.deepEqual(new Set(full.rows.keys()), new Set([first, rename, merge, ...branches]));
  assert.equal(expected.at(-1).path, '旧.txt');
  const paged = await Timeline.create(git, scope, '', undefined, signal);
  while (paged.more) await paged.page(3, signal);
  assert.deepEqual([...paged.rows.values()], expected);
  const located = await Timeline.create(git, scope, '', undefined, signal);
  await located.locate(line.id, 3, signal, () => {});
  assert.ok(located.rows.has(merge));
  await located.locate(expected.at(-3).id, 3, signal, () => {});
  assert.ok(located.rows.has(expected.at(-3).id));
  while (located.more) await located.page(3, signal);
  assert.deepEqual([...located.rows.values()], expected);
  const graph = await Timeline.create(git, undefined, '', scope.path, signal);
  await graph.page(150, signal);
  assert.equal(graph.rows.get(merge).matchesPath, true);
  assert.equal(graph.rows.get(head).matchesPath, false);
});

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
  await walkCommits(git,[id],{offset:0},undefined,new AbortController().signal,c=>{list.push(c); return true;});
  assert.equal(list.length,2);
  assert.equal(list[0].subject,title);
  assert.equal(list[1].subject,'');
  assert.equal(list[1].author,'');
});

test('单文件跨块解析改名及合并状态，翻页预读和取消定位不改变起点', async () => {
  const { logPage } = require('../out/git/history');
  const { Cancelled } = require('../out/git/client');
  const signal = new AbortController().signal;
  const id = n => n.toString(16).padStart(40, '0');
  const old = id(999);
  const scope = { path: '新文件', directory: false, revision: id(500) };
  const fields = [];
  for (let i = 500; i >= 1; i--) {
    const parents = i === 500 ? id(499) + ' ' + id(498) : i === 1 ? '' : id(i - 1);
    fields.push(id(i), parents, '作者', '1', '');
    if (i === 500) fields.push('', 'MM', scope.path);
    else if (i === 351) fields.push('\nR100', old, scope.path);
    else fields.push('\nM', i < 351 ? old : scope.path);
  }
  const buffer = Buffer.from(fields.join('\0') + '\0');
  let runs = 0;
  const git = { raw: async (args, options) => {
    runs++;
    assert.equal(options.input, id(500) + '\n');
    assert.equal(args.at(-1), scope.path);
    for (let i = 0; i < buffer.length; i += 73) {
      if (options.signal.aborted) throw new Cancelled();
      if (!options.onChunk(buffer.subarray(i, i + 73))) break;
    }
  } };
  const loaded = [];
  let cursor = { offset: 0 };
  do {
    const page = await logPage(git, [id(500)], scope, cursor, 150, signal);
    loaded.push(...page.items);
    cursor = page.cursor;
    if (!page.more) break;
  } while (loaded.length < 500);
  assert.equal(runs, 3);
  assert.deepEqual(loaded.map(row => row.id), Array.from({ length: 500 }, (_, i) => id(500 - i)));
  assert.equal(loaded[149].previousPath, old);
  assert.equal(loaded[150].path, old);
  const list = await Timeline.create(git, scope, '', undefined, signal, { refs: [] });
  const abort = new AbortController();
  await assert.rejects(list.locate(id(1), 150, abort.signal, () => abort.abort()), Cancelled);
  assert.equal(list.rows.size, 150);
  await list.locate(id(1), 150, signal, () => {});
  assert.deepEqual([...list.rows.values()], loaded);
});
