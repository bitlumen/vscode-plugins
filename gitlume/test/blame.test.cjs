const { test } = require('node:test');
const assert = require('node:assert/strict');
const { blame, label, requiredRange } = require('../out/blame/model');
const { fixture } = require('./repository.cjs');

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
  assert.deepEqual(requiredRange(45000, [{start:1100,end:1125}], 2100, true), {start:1025,end:1200});
  assert.deepEqual(requiredRange(45000, [], 12, false), {start:0,end:87});
});
