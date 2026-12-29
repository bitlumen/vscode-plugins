const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { fixture } = require('./repository.cjs');
const { Timeline } = require('../out/history/timeline');
const { blame } = require('../out/blame/model');
const { Cancelled } = require('../out/git/client');

test('两万条提交可分页、取消、定位至首个提交，大文件仅计算可见行', {timeout:120000},async t=>{
  const { git, root, run, commit, write } = fixture(t);
  const lines = 'line\n'.repeat(50000);
  write('large.txt', lines);
  const first = commit('initial');
  let data='';
  for(let i=1;i<20000;i++){
    const msg='item #' + i;
    data += 'commit refs/heads/main\ncommitter Test <test@example.invalid> ' + (1700000000+i) + ' +0000\ndata '+
      msg.length + '\n' + msg + '\n' + (i===1 ? 'from '+ first + '\n':'') + '\n';
  }
  execFileSync('git',['fast-import','--quiet'],{cwd:root,windowsHide:true,input:data,stdio:'pipe'});
  assert.equal(run('rev-list','--count','HEAD'),'20000');
  const start = performance.now();
  const controller = new AbortController();
  const mark = (label,begin) => t.diagnostic(label + ' ' + Math.round(performance.now()-begin) + 'ms');
  const list = await Timeline.create(git,undefined,'',undefined,controller.signal);
  assert.equal((await list.page(150,controller.signal)).length,150);
  mark('First 150',start);
  const cancel = new AbortController();
  const aborted=list.page(500,cancel.signal);
  cancel.abort();
  await assert.rejects(aborted,Cancelled);
  assert.equal(list.rows.size,150);
  const resume=performance.now();
  await list.locate(first,500,controller.signal,()=>{});
  assert.equal(list.rows.size,20000);
  assert.equal([...list.rows.keys()].at(-1),first);
  mark('Oldest commit',resume);
  t.diagnostic('Heap after 20k rows ' + Math.round(process.memoryUsage().heapUsed / 1048576) + ' MiB');
  const then=performance.now();
  const visible = await blame(git,'large.txt',lines,{start:25000,end:25199},controller.signal);
  assert.equal(visible.size,200);
  assert.equal(visible.get(25000).id,first);
  mark('200 of 50,000 lines',then);
});
