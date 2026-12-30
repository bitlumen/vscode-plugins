const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { readFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

function splitEditors(t) {
  const path = require.resolve('../out/blame/controller');
  const load = createRequire(path);
  const exports = {};
  const ctx = { repo: { state: { HEAD: {commit: 'a'} } } };
  const doc = { uri: {scheme: 'file', toString: () => 'file:///example'}, lineCount: 50000, version: 1 };
  const left = {document:doc, visibleRanges:[], setDecorations() {}};
  const right = { ...left };
  const menu = new Map();
  const copied = [];
  const vscode = {
    commands: { executeCommand: (_, key, value) => menu.set(key, value) },
    window: {activeTextEditor:left, visibleTextEditors:[left,right], setStatusBarMessage() {}},
    env: {clipboard:{writeText: async text=>copied.push(text)}},
  };
  const modules = {
    vscode, './hover': {}, './options': {}, '../git/repositories': { ensureOpen() {} },
  };
  compileFunction(readFileSync(path, 'utf8'), ['exports', 'require'], {filename:path})(
    exports, name => modules[name] ?? load(name));
  const controller = Object.create(exports.BlameController.prototype);
  const makeCache = (line, id) => ({
    ctx, head:'a', version:1, lines:new Map([[line,{id}]]), ranges:[{start:line, end:line}],
  });
  const first = {whole:true,cache:makeCache(0,'1'.repeat(40))};
  const second = {whole:true,cache:makeCache(40000,'2'.repeat(40))};
  controller.wholeFiles = new Set([doc]);
  controller.watchers = new Map([[left,first],[right,second]]);
  t.after(()=>{for (const watch of controller.watchers.values()) clearTimeout(watch.timer);});
  return {controller, left, right, first, second, menu, copied, doc};
}

test('同一大文件的分栏共享行号菜单，按实际点击行命中对应栏的缓存', async t => {
  const {controller, first, menu, copied, doc} = splitEditors(t);
  const original = first.cache;
  controller.menu();
  assert.deepEqual(menu.get('gitlume.committedLines'), [1,40001]);
  await controller.lineAction({uri:doc.uri,lineNumber:40001},'copy');
  assert.equal(first.cache,original);
  assert.deepEqual(copied,['2'.repeat(40)]);
  await assert.rejects(controller.lineAction({uri:doc.uri,lineNumber:0},'copy'), /不可用/);
  await assert.rejects(controller.lineAction({uri:doc.uri,lineNumber:2},'copy'), /尚无可用/);
  await assert.rejects(controller.lineAction({uri:'file:///other',lineNumber:1},'copy'), /不可用/);
  assert.equal(copied.length,1);
});

test('旧链接不能操作归属已改变的行，失效后的刷新不会被一次跳转取消', async t => {
  const {controller, left, first, copied} = splitEditors(t);
  const original = first.cache;
  await assert.rejects(controller.act(left, 0, 'copy', 'a'.repeat(40)),/已改变/);
  assert.equal(copied.length,0);
  let paints = 0;
  controller.render = async ()=>{ paints++; };
  controller.invalidate(left,first);
  controller.read = async ()=>{
    clearTimeout(first.timer);
    return first.cache = original;
  };
  await controller.act(left, 0, 'copy', '1'.repeat(40));
  await delay(350);
  assert.equal(paints,1);
  assert.deepEqual(copied,['1'.repeat(40)]);
});
