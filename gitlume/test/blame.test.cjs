const { test } = require('node:test');
const assert = require('node:assert/strict');
const { blame, label, requiredRanges } = require('../out/blame/model');
const { fixture } = require('./repository.cjs');

test('整文件归属默认日期和作者，支持独立字段、相对时间和按作者或时间着色', () => {
  const { background, displaySettings } = require('../out/blame/model');
  const value = {id:'abc0123'.repeat(6), time:new Date(2025, 0, 2, 12).getTime(), author:'甲', subject:'说明'};
  const now = value.time + 120000;
  assert.equal(label(value, true), '2025/01/02  甲');
  const fmt = (fields, dateFormat, color) => displaySettings(fields, dateFormat, color);
  assert.equal(label(value, true, fmt(['date','commit'],'dash')), '2025-01-02  abc0123');
  assert.equal(label(value, true, fmt(['date'],'relative'), now), '2分钟前');
  assert.equal(label(value, true, fmt(['author'])), '甲');
  assert.equal(label(value, true, fmt([], 'bad')), '2025/01/02  甲');
  assert.equal(background(value,'off',now), undefined);
  assert.equal(background(value,'author',now), background({...value, time:1},'author',now));
  assert.notEqual(background(value,'time',now), background({...value,time:1},'time',now));
  assert.equal(background({author:'未提交'},'time',now), undefined);
});

test('整个文件只从行号菜单切换，保留原有命令和当前行入口', () => {
  const { commands, menus } = require('../package.json').contributes;
  assert.ok(commands.some(c => c.command === 'gitlume.toggleFileBlame'));
  assert.ok(!menus['editor/title'].some(c => c.command === 'gitlume.toggleFileBlame'));
  assert.ok(menus['editor/title'].some(c => c.command === 'gitlume.toggleLineBlame'));
  const line = menus['editor/lineNumber/context'];
  assert.equal(line.filter(c=>c.when.includes('editorLineNumber in gitlume.committedLines')).length, 5);
  for (const c of line) assert.ok(commands.some(entry => entry.command === c.command));
});

function watchedFile(t, git, file, text, head) {
  const { readFileSync } = require('node:fs');
  const { createRequire } = require('node:module');
  const { compileFunction } = require('node:vm');
  const path = require('node:path');
  const uri = { fsPath: path.join(git.root, file) };
  let notify;
  const state = {
    HEAD: { commit: head }, indexChanges: [],
    onDidChange(fn) { notify = fn; return { dispose() { notify = undefined; } }; },
  };
  const modulePath = require.resolve('../out/blame/controller');
  const load = createRequire(modulePath);
  const exports = {};
  const modules = {
    vscode: { window: {} }, './hover': {}, './options': {},
    '../git/repositories': { contextFor: async () => ({ git, repo: { state } }) },
  };
  compileFunction(readFileSync(modulePath, 'utf8'), ['exports', 'require'], { filename: modulePath })(
    exports, name => modules[name] ?? load(name));
  const controller = Object.create(exports.BlameController.prototype);
  const editor = {
    document: { version: 1, lineCount: text.split('\n').length, uri, getText: () => text },
    selection: { active: { line: 0 } }, visibleRanges: [], setDecorations() {},
  };
  const watch = { whole: true };
  t.after(() => { clearTimeout(watch.timer); watch.repository?.dispose(); });
  return {
    uri, watch, read: () => controller.read(editor, watch),
    visible: (...ranges) => { editor.visibleRanges = ranges.map(([a,b]) => ({ start: { line: a }, end: { line: b } })); },
    change(index) { state.indexChanges = index; notify(); },
  };
}

test('文档及 HEAD 未变时，暂存改名和取消暂存使代码归属失效，并中止旧查询', async t => {
  const { git, run, write, commit, root } = fixture(t);
  const text = 'text\n';
  const original = write('old', text);
  const first = commit('initial');
  require('node:fs').renameSync(original, require('node:path').join(root, 'new'));
  const file = watchedFile(t, git, 'new', text, first);
  const untracked = await file.read();
  assert.equal(untracked.lines.get(0).id, undefined);
  file.change([{ uri: { fsPath: original + '-unrelated' } }]);
  assert.equal(await file.read(), untracked);
  run('add', '-A');
  const old = { fsPath: original };
  file.change([{ uri: old, originalUri: old, renameUri: file.uri, status: 3 }]);
  assert.equal(file.watch.cache, undefined);
  assert.equal((await file.read()).lines.get(0).id, first);
  run('reset', '--quiet', 'HEAD', '--', 'old', 'new');
  file.change([]);
  assert.equal((await file.read()).lines.get(0).id, undefined);
  file.change([{ uri: file.uri, status: 1 }]);
  const pending = file.read();
  await Promise.resolve();
  const signal = file.watch.task.signal;
  file.change([]);
  assert.equal(signal.aborted, true);
  await assert.rejects(pending, require('../out/git/client').Cancelled);
  assert.equal(file.watch.cache, undefined);
});

test('折叠大文件按区间查询并缓存，打开隐藏区时补查，不跨越空隙', async t => {
  const { git, write, commit } = fixture(t);
  const text = 'line\n'.repeat(180000);
  write('large', text);
  const first = commit('large');
  const file = watchedFile(t, git, 'large', text, first);
  file.visible([0,20], [179975,179999]);
  const ends = await file.read();
  assert.equal(ends.lines.size, 196);
  assert.equal(ends.lines.get(179999).id, first);
  assert.equal(ends.lines.has(90000), false);
  file.visible([10,20], [179990,179999]);
  assert.equal(await file.read(), ends);
  file.visible([89990,90000], [90005,90010]);
  const middle = await file.read();
  assert.equal(middle.lines.size, 171);
  assert.equal(middle.lines.get(90000).id, first);
});

test('归属保留提交时的路径，跨目录改名后仍能对比原文件', async t => {
  const { git, run, write, commit } = fixture(t);
  const old = '中文 [x] #%.ts';
  write(old, 'line\n');
  const original = commit('original');
  run('mv', old, 'new.ts');
  commit('rename');
  const data = await blame(git, 'new.ts', 'line\n', { start: 0, end: 0 });
  assert.equal(data.get(0).id, original);
  assert.equal(data.get(0).file, old);
});

test('未保存插入行有独立标记，历史行随文本向下移动，切片保持绝对行号', async t => {
  const { git, run, write, commit } = fixture(t);
  const file = '模板 [x].txt';
  const firstLine = 'first\n';
  write(file, firstLine);
  const original = commit('最初一行');
  run('config', 'user.name', '作者 B');
  write(file, firstLine + 'second\n');
  const next = commit('加入第二行');
  const content = 'unsaved\n' + firstLine + 'second\n';
  const result = await blame(git, file, content, {start:0, end:3});
  assert.equal(result.get(0).id, undefined);
  assert.equal(result.get(1).id, original);
  assert.equal(result.get(2).id, next);
  assert.equal(result.size, 3);
  assert.match(label(result.get(2),false), /作者 B.*加入第二行/);
  const piece = await blame(git, file, content, {start:2, end:2});
  assert.deepEqual([...piece.keys()], [2]);
  assert.equal(piece.get(2).id, next);
  const longAuthor = { ...piece.get(2), author: '一二三四五六七八九十' };
  assert.match(label(longAuthor, true), /一二三四五…$/);
  assert.match(label(longAuthor, false), /一二三四五六七八九十/);
});

test('空仓库、未跟踪文件、空内容及大文件可视区', async t => {
  const { git, write } = fixture(t);
  write('new','local');
  const data = await blame(git,'new','local',{start:0,end:0});
  assert.equal(label(data.get(0),true),'未提交');
  assert.equal((await blame(git,'new','',{start:0,end:0})).size,0);
  assert.deepEqual(requiredRanges(45000, [{start:1100,end:1125}]), [{start:1025,end:1200}]);
  assert.deepEqual(requiredRanges(45000, [{start:12,end:12}]), [{start:0,end:87}]);
});
