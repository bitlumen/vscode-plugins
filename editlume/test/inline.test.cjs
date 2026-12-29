const assert = require('node:assert/strict');
const test = require('node:test');
const { cleanCompletion, CompletionCache, completionPrompt } = require('../out/inline');

function at(prefix, suffix = '', uri = 'file:///a.ts') {
  return { language: 'typescript', uri, offset: prefix.length, prefix, suffix };
}

test('Chat and FIM use the same bounded code, excluding file URI and cursor metadata', () => {
  const cursor = at('const n = ', ';');
  const prompt = completionPrompt(cursor);
  assert.deepEqual(JSON.parse(prompt.user), { language: 'typescript', prefix: 'const n = ', suffix: ';' });
  assert.equal(prompt.prefix, cursor.prefix);
  assert.equal(prompt.suffix, cursor.suffix);
});

test('extracts fenced code without copying repeated indentation, braces, or CRLF', () => {
  const ctx = at('function add(a, b) {\r\n    ', '\r\n}\r\n');
  const output = '```ts\r\n    return a + b;\r\n}\r\n```\n';
  assert.equal(cleanCompletion(output, ctx, 8), 'return a + b;');
  assert.equal(cleanCompletion(' return value;', at('if (ok)'), 8), ' return value;');
  assert.equal(cleanCompletion('   const n = 42;', at('   const n = '), 8), '42;');
  assert.equal(cleanCompletion('const n = 42;', at('   const n = '), 8), '42;');
  assert.equal(cleanCompletion('\n  a();\n  b();\n  c();', at('if (x) {'), 2), '\n  a();\n  b();');
});

test('avoids duplicating existing text and keeps nested closing delimiters', () => {
  const ctx = at('log(', ');');
  assert.equal(cleanCompletion('name);', ctx, 8), 'name');
  assert.equal(cleanCompletion('name)', ctx, 8), 'name');
  assert.equal(cleanCompletion('user.name()', ctx, 8), 'user.name()');
  assert.equal(cleanCompletion('user.name());', ctx, 8), 'user.name()');
  assert.equal(cleanCompletion('Name = user.name;', at('const user', ' = user.name;'), 8), 'Name');
  assert.equal(cleanCompletion('return user;', at('  ', 'user;'), 8), 'return ');
  assert.equal(cleanCompletion('\n  return 1;\n}', at('function f() {', '}'), 8), '\n  return 1;\n');
  assert.equal(cleanCompletion(');', ctx, 8), '');
  assert.equal(cleanCompletion(' = 1;', at('let n', ' = 1;\nconsole.log(n);'), 8), '');
});

test('brackets inside strings and comments cannot close a nested call', () => {
  const ctx = at('f(', ');');
  for (const text of ['g(")")', 'g("\\")")', "g(')')", 'g(/* ) */ 2)', 'g(1 // )\n)']) {
    const result = cleanCompletion(text, ctx, 8);
    assert.equal(result, text);
    assert.doesNotThrow(() => new Function(ctx.prefix + result + ctx.suffix));
  }
  assert.equal(cleanCompletion('g(")"))', ctx, 8), 'g(")")');
  assert.equal(cleanCompletion('a["]"]', at('f[', ']'), 8), 'a["]"]');
  assert.equal(cleanCompletion('{key: "}"}', at('{', '}'), 8), '{key: "}"}');
  assert.equal(cleanCompletion('this.#value)', ctx, 8), 'this.#value');
  assert.equal(cleanCompletion('a // b)', { ...ctx, language: 'python' }, 8), 'a // b');
  assert.equal(cleanCompletion('g(a # )\n)', { ...ctx, language: 'python' }, 8), 'g(a # )\n)');
});

test('suffix deduplication carries string, escape and comment state across the cursor', () => {
  for (const [prefix, raw, expected] of [
    ['f("', 'value")', 'value"'],
    ['f("a', 'bc");', 'bc"'],
    ['f("a\\', '"b")', '"b"'],
    ['f("a', 'b" + g(")")', 'b" + g(")")'],
    ['f(/* ', '(" */ value)', '(" */ value'],
    ['f(// ', '(" \nvalue)', '(" \nvalue'],
  ]) {
    const ctx = at(prefix, ');');
    const result = cleanCompletion(raw, ctx, 8);
    assert.equal(result, expected, prefix + raw);
    assert.doesNotThrow(() => new Function(prefix + result + ctx.suffix));
  }
  assert.equal(cleanCompletion('value)', at('f("', ')");'), 8), 'value)');
});

test('keeps prose, malformed fences, empty and binary output out of the editor', () => {
  const ctx = at('const x = ');
  for (const output of ['Sure, here is the answer', "Here's some code:", '以下是补全', '42;\0', '   ',
    '```js\n42;', '42;\n```', '```js\n42;\n```\nExplanation: ...']) {
    assert.equal(cleanCompletion(output, ctx, 8), '');
  }
});

test('inline text rejects hidden controls and malformed Unicode but keeps ordinary Unicode and tabs', () => {
  const ctx = at('const x = ');
  for (const output of ['1;\u202e', '\u2067x', 'x\u0007', 'x\ud800', 'x\u009b', '\u200f42']) {
    assert.equal(cleanCompletion(output, ctx, 8), '');
  }
  assert.equal(cleanCompletion('"你好🙂";\n\treturn x;', ctx, 8), '"你好🙂";\n\treturn x;');
});

test('cache matches exact cursors and typed prefixes, including a sliding window', () => {
  const cache = new CompletionCache();
  const ctx = at('let a = ', ';');
  cache.put(ctx, 'user.name', 500);
  assert.equal(cache.get(ctx, 600), 'user.name');
  assert.equal(cache.get(at('let a = user.', ';'), 600), 'name');
  assert.equal(cache.get({ ...at('let a = user.', ';'), prefix: ' = user.' }, 600), 'name');
  assert.equal(cache.get(at('let a = user.', ','), 600), undefined);
  assert.equal(cache.get(at('let a = team.', ';'), 600), undefined);
  assert.equal(cache.get(at('let a = ', ';', 'file:///b.ts'), 600), undefined);
  assert.equal(cache.get({ ...ctx, language: 'python' }, 600), undefined);
  assert.equal(cache.get(ctx, 30_500), undefined);
});

test('cache caps entries, evicts least recently used, and clears on demand', () => {
  const cache = new CompletionCache();
  for (let i = 0; i < 24; i++) cache.put(at('x' + i), 'abc');
  assert.equal(cache.get(at('x0')), 'abc');
  cache.put(at('x24'), 'abc');
  assert.equal(cache.get(at('x1')), undefined);
  assert.equal(cache.get(at('x0')), 'abc');
  cache.clear();
  assert.equal(cache.get(at('x0')), undefined);
});
