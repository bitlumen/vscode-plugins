const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./repository.cjs');
const { staged, ensureSame, requireStaged, unstagePaths, verifyCommit, WriteQueue, ensureDraft } = require('../out/commit/state');
const { commitGroup, validateGroups } = require('../out/commit/split');
const { establishUpstream, preparePush, verifyPush } = require('../out/commit/push');
const { changePath } = require('../out/git/types');
const { UserError } = require('../out/git/client');
const fs = require('node:fs');
const path = require('node:path');
const settings = { sign: false, requireUserConfig: true };

test('拒绝空提交和过期草稿，同名重新暂存、手改、切换仓库或分支都会使快照失效', async t => {
  const { git, run, write, commit } = fixture(t);
  write('a','first'); commit('initial');
  assert.throws(() => requireStaged({changes:[]}), UserError);
  write('a','second'); run('add','a');
  const snap = await staged(git);
  write('a','third');
  const unchanged = await staged(git);
  ensureSame(snap, unchanged);
  assert.throws(() => ensureDraft(snap,unchanged,'draft','manual',true), UserError);
  assert.throws(() => ensureDraft(snap,unchanged,'draft','draft',false), UserError);
  assert.throws(() => ensureSame(snap,{...snap,root:'/another'}), UserError);
  run('add','a');
  const updated = await staged(git);
  assert.throws(() => ensureSame(snap,updated), UserError);
  run('checkout','-q','-b','topic');
  const switched = await staged(git);
  assert.throws(() => ensureSame(updated,switched), UserError);
  run('commit','-m','commit');
  assert.equal(await verifyCommit(git,switched),run('rev-parse','HEAD'));
});

test('取消暂存改名时同时还原新旧路径，保留工作区和其他暂存项', async t => {
  const { git, root, run, write, commit } = fixture(t);
  write('原名 [a].ts','original\n');
  commit('base');
  run('mv','原名 [a].ts','renamed.ts');
  write('renamed.ts','unsaved in index\n');
  write('other.txt','separate change\n');
  run('add','other.txt');
  const change = (await staged(git)).changes.find(item => item.status.startsWith('R'));
  assert.deepEqual(unstagePaths(change),['原名 [a].ts','renamed.ts']);
  assert.deepEqual(unstagePaths({...change, status:'C100'}),['renamed.ts']);
  run('--literal-pathspecs','reset','-q','HEAD','--',...unstagePaths(change));
  assert.equal(run('diff','--cached','--name-only'),'other.txt');
  assert.equal(fs.readFileSync(path.join(root,'renamed.ts'),'utf8'),'unsaved in index\n');
  assert.equal(fs.existsSync(path.join(root,'原名 [a].ts')),false);
});

test('拆分校验限定为已审核的文件编号，拒绝漏项、重复和越界', () => {
  const groups = [{message:'feat: add',files:[2]}, {message:'docs: describe',files:[5]}];
  assert.deepEqual(validateGroups(JSON.stringify({groups}),[2,5]),groups);
  for(const ids of [[2],[2,4,5],[2,6],[5,8]]) assert.throws(()=> validateGroups(JSON.stringify({groups}),ids), UserError);
  assert.throws(()=>validateGroups('{"groups":[{"files":[1],"message":"a"},{"files":[1],"message":"b"}]}',[1,2]),UserError);
  assert.throws(()=>validateGroups('bad',[1,2]),UserError);
});

test('按组提交只读取暂存 blob，保留同一文件未暂存编辑、改名、删除和其他暂存项', async t => {
  const { run, write, commit, git } = fixture(t);
  write('原 [名].ts','unchanged\n');
  write('tracked','base\n');
  write('gone','deleted\n');
  commit('base');
  run('mv','原 [名].ts','改名.ts');
  run('rm','gone');
  write('tracked','staged version\n');
  write('extra','other staged\n');
  run('add','-A');
  write('tracked','unstaged version\n');
  const before = await staged(git);
  const items = before.changes.filter(c=>['tracked','改名.ts','gone'].includes(changePath(c)));
  assert.equal(items.length, 3);
  await commitGroup(git,before,items,'feat: grouped',settings,()=>{});
  assert.equal(run('show','HEAD:tracked'),'staged version');
  assert.equal(run('show','HEAD:改名.ts'),'unchanged');
  assert.match(run('diff','--','tracked'),/unstaged version/);
  assert.equal(run('diff','--cached','--name-only'),'extra');
  assert.doesNotMatch(run('ls-tree','--name-only','HEAD'),/gone/);
  const left = await staged(git);
  await commitGroup(git,left,left.changes,'chore: extra',settings,()=>{});
  assert.equal(run('diff','--cached','--name-only'),'');
  assert.equal(run('log','-1','--format=%s'),'chore: extra');
});

test('启动提交前另一进程推进 HEAD 时，不能用旧索引反向删除新文件', async t => {
  const { git, run, write, commit } = fixture(t);
  write('a', 'base'); commit('base');
  write('a', 'approved'); run('add', 'a');
  const state = await staged(git);
  let concurrent;
  await assert.rejects(commitGroup(git, state, state.changes, 'stale', settings, () => {
    write('other', 'from another process');
    run('add', 'other');
    run('commit', '-qm', 'other', '--', 'other');
    concurrent = run('rev-parse', 'HEAD');
  }), UserError);
  assert.equal(run('rev-parse', 'HEAD'), concurrent);
  assert.equal(run('show', 'HEAD:other'), 'from another process');
  assert.equal(run('diff', '--cached', '--name-only'), 'a');
});

test('分离 HEAD 保留以 # 开头的提交说明，修改临时索引的钩子不能带入额外文件', async t => {
  const { git, run, write, commit } = fixture(t);
  write('a', 'base'); commit('base');
  run('checkout', '--detach');
  run('config', 'commit.verbose', 'true');
  write('a', 'approved'); run('add', 'a');
  const state = await staged(git);
  await commitGroup(git, state, state.changes, '#123 title\n\nmessage', settings, () => {});
  assert.equal(run('log', '-1', '--format=%B'), '#123 title\n\nmessage');
  write('a', 'second'); run('add', 'a');
  write('extra', 'untracked');
  const hook = write('.git/hooks/pre-commit', '#!/bin/sh\ngit add extra\n');
  fs.chmodSync(hook, 0o755);
  const second = await staged(git);
  await assert.rejects(commitGroup(git, second, second.changes, 'second', settings, () => {}), UserError);
  ensureSame(second, await staged(git));
});

test('首次提交支持临时索引，钩子拒绝后用户暂存区和本地历史不变', async t => {
  const { git, run, root, write } = fixture(t);
  write('first','one');
  write('second','two');
  run('add','-A');
  const initial = await staged(git);
  await commitGroup(git,initial,[initial.changes[0]],'initial',settings,()=>{});
  const state = await staged(git);
  const hook = path.join(root,'.git/hooks/pre-commit');
  fs.writeFileSync(hook,'#!/bin/sh\nexit 1\n',{mode:0o755});
  await assert.rejects(commitGroup(git,state,state.changes,'refuse',settings,()=>{}),UserError);
  ensureSame(state,await staged(git));
  assert.equal(run('rev-list','--count','HEAD'),'1');
});

test('推送检查覆盖首推、跟踪分支与全部待推提交，拒绝切换目的地和分离 HEAD',async t=>{
  const { run, git, write, commit } = fixture(t);
  const target = fixture(t);
  write('file','one'); commit('one');
  run('remote','add','origin',target.root);
  await assert.rejects(preparePush(git),UserError);
  const first = await preparePush(git,{remote:'origin',branch:'topic'});
  assert.equal(first.ahead,undefined);
  assert.equal(first.setUpstream,true);
  run('push','origin',first.refspec);
  run('config','branch.main.remote','origin');
  run('config','branch.main.merge','refs/heads/other');
  await assert.rejects(establishUpstream(git,first),/上游分支已变化/);
  assert.equal(run('config','branch.main.merge'),'refs/heads/other');
  run('branch','--unset-upstream');
  await establishUpstream(git,first);
  assert.equal(target.run('show','topic:file'),'one');
  write('file','two'); commit('two');
  write('file','three'); commit('three');
  const plan = await preparePush(git);
  assert.equal(plan.ahead,2);
  assert.equal(plan.branch,'topic');
  assert.equal(plan.behind,0);
  assert.equal(plan.setUpstream,false);
  run('remote','set-url','--push','origin',git.root);
  const changed = await preparePush(git);
  assert.throws(()=>verifyPush(plan,changed),UserError);
  run('checkout','--detach','-q');
  await assert.rejects(preparePush(git),UserError);
});

test('同一仓库串行写入，失败不阻塞后续操作，其他仓库可独立工作', async () => {
  const queue = new WriteQueue();
  const order = [];
  let go;
  const gate = new Promise(resolve => { go = resolve; });
  const first = queue.run('A',async()=>{order.push(1); await gate; throw new Error('hook');});
  const second = queue.run('A',async()=>{order.push(3);});
  await queue.run('B',async()=>{order.push(2);});
  assert.deepEqual(order,[1,2]);
  go();
  await assert.rejects(first,/hook/);
  await second;
  assert.deepEqual(order,[1,2,3]);
});
