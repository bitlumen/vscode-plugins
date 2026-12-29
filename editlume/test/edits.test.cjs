const { test } = require('node:test');
const assert = require('node:assert/strict');
const { recordEdit, candidatesFor, editPrompt, looksSensitive, parseEdit, wouldUndo } = require('../out/edits');

test('credential detection distinguishes literal values from ordinary source identifiers', () => {
  for (const code of ['token: CancellationToken,', 'const token = options.token;', "const route = 'task-management-page';"]) {
    assert.equal(looksSensitive(code), false, code);
  }
  for (const code of ['token: "fixture-value"', 'API_KEY=fixture-key-123', 'Bearer placeholder-token',
    '-----BEGIN PRIVATE KEY-----', 'sk-' + 'mock'.repeat(5)]) assert.equal(looksSensitive(code), true);
});

const change = (start, oldText, newText) => ({ start, oldText, newText });
const answer = (oldText, newText, candidateId = 'c1') =>
  JSON.stringify({ edit: { candidateId, oldText, newText } });

test('typing over a selection, backspacing and replacing adjacent text coalesce into one change', () => {
  const history = [
    change(9, 'name', 'd'), change(10, '', 'isplayNma'), change(17, 'ma', 'ame'),
  ].reduce(recordEdit, []);
  assert.deepEqual(history, [change(9, 'name', 'displayName')]);
  assert.deepEqual(recordEdit(history, change(8, '.displayName()', '.label')), [change(8, '.name()', '.label')]);
  assert.deepEqual(recordEdit(history, change(9, 'displayName', 'name')), []);
});

test('a series of independent edits keeps only the five most recent changes', () => {
  const edits = Array.from({ length: 8 }, (_, i) => change(i * 10, 'a', 'b'));
  const history = edits.reduce(recordEdit, []);
  assert.deepEqual(history, edits.slice(-5));
});

test('skip direct reversals with or without surrounding context, while allowing the same change elsewhere', () => {
  const text = 'user.displayName + user.name';
  const last = change(5, 'name', 'displayName');
  assert.ok(wouldUndo(text, last, change(5, 'displayName', 'name')));
  assert.ok(wouldUndo(text, last, change(0, 'user.displayName', 'user.name')));
  assert.ok(!wouldUndo(text, last, change(text.lastIndexOf('name'), 'name', 'displayName')));
  assert.ok(!wouldUndo(text, last, change(0, 'user.displayName', 'user.displayName.trim()')));
});

test('candidate windows include changed code, diagnostics and distant references without sending the whole file', () => {
  const text = 'user.displayName\n' + '/* nearby */\n'.repeat(300) + 'user.name;\n'
    + '/* distant */\n'.repeat(300) + 'broken();';
  const history = [change(5, 'name', 'displayName')];
  const candidates = candidatesFor(text, 6, history, [text.indexOf('broken')]);
  assert.ok(candidates.length <= 6 && candidates.every(c => c.text.length <= 1000));
  assert.match(candidates[0].text, /user.displayName/);
  assert.match(candidates[1].text, /broken/);
  assert.match(candidates[2].text, /user.name/);
  const prompt = JSON.parse(editPrompt('typescript', history, candidates).user);
  assert.deepEqual(prompt.recentEdits, [{ oldText: 'name', newText: 'displayName' }]);
  assert.deepEqual(Object.keys(prompt.candidates[0]), ['id', 'text']);
  assert.deepEqual(parseEdit(answer('user.name', 'user.displayName', 'c3'), candidates),
    change(text.indexOf('user.name'), 'user.name', 'user.displayName'));
});

test('manual requests work without any history; whitespace-only files have no candidates', () => {
  assert.deepEqual(candidatesFor('   \r\n', 0, [], []), []);
  const raw = '🙂 const a = 1;';
  const candidates = candidatesFor(raw, raw.length, [], []);
  assert.deepEqual(parseEdit(answer('1;', '2;'), candidates), change(raw.indexOf('1;'), '1;', '2;'));
  assert.deepEqual(parseEdit(answer('const a = 1;', ''), candidates), change(3, 'const a = 1;', ''));
  assert.equal(parseEdit('{"edit":null}', candidates), null);
});

test('multiline edits preserve Windows EOL and must anchor insertions in existing code', () => {
  const candidates = [{ id: 'c1', start: 20, text: 'let x = {\r\n  id: 1\r\n};' }];
  assert.deepEqual(parseEdit(answer('id: 1\n}', 'id: 1,\n  name: "张三"\n}'), candidates),
    change(33, 'id: 1\r\n}', 'id: 1,\r\n  name: "张三"\r\n}'));
  assert.equal(parseEdit(answer('', 'unsafe'), candidates), undefined);
});

test('reject invalid, ambiguous, excessive, unanchored and no-op edits', () => {
  const candidates = [{ id: 'c1', start: 123, text: 'foo() + foo() + bar(aaa)' }];
  for (const reply of [
    'garbage', 'null', '{}', '{"edit":', '{"edit":[]}', '{"edit":null,"path":"dir"}',
    answer('bar', 'other', 'c2'), answer('foo', 'x'), answer('aa', 'b'), answer('miss', 'x'),
    answer('bar', ' bar '), answer(' ', 'text'), answer('bar', 1), answer('bar', 'x'.repeat(1601)),
    answer('bar', 'u\x00'), answer('bar', 'x\u202e'), answer('bar', '\ud800'),
    answer('bar', 'x\u009b'), answer('bar', '\u200f42'),
    JSON.stringify({ edit: { candidateId: 'c1', oldText: 'bar', newText: 'x', range: [1, 2] } }),
  ]) assert.equal(parseEdit(reply, candidates), undefined, reply);
});
