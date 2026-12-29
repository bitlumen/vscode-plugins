const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const InlineCompletionTriggerKind = { Invoke: 0, Automatic: 1 };

// Control the two editor views and the model response independently.
function fixture(t, auto = true) {
  const point = offset => ({ offset, isEqual: other => other.offset === offset });
  const text = 'const x = ';
  const document = {
    uri: 'file:///example.ts', version: 1, languageId: 'typescript',
    offsetAt: pos => pos.offset, positionAt: point,
    getText: range => text.slice(range.start.offset, range.end.offset),
  };
  const position = point(text.length);
  const selection = { isEmpty: true, active: position };
  const editor = { document, selection, selections: [selection] };
  let selectionChanged;
  const vscode = {
    window: {
      activeTextEditor: editor, onDidChangeActiveTextEditor() {},
      onDidChangeTextEditorSelection(listener) { selectionChanged = listener; },
    },
    workspace: {
      onDidChangeTextDocument() {}, onDidCloseTextDocument() {},
      getConfiguration: () => ({ get: (key, fallback) =>
        key === 'completion.debounceMs' ? 1 : key === 'completion.auto' ? auto : fallback }),
    },
    languages: { registerInlineCompletionItemProvider() {} },
    commands: { registerCommand() {} },
    Disposable: { from: () => ({ dispose() {} }) },
    InlineCompletionTriggerKind, EndOfLine: { CRLF: 2 },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    InlineCompletionItem: class { constructor(text) { this.insertText = text; } },
  };
  const filename = require.resolve('../out/completion');
  const local = createRequire(filename);
  const provider = {};
  compileFunction(readFileSync(filename, 'utf8'), ['exports', 'require'], { filename })(
    provider, id => id === 'vscode' ? vscode : local(id),
  );
  const requests = [];
  const runtime = {
    allowed: () => true,
    query: async (_, prompt, signal) => { requests.push(signal); return '42;'; },
    cacheHit() {},
  };
  const completion = new provider.Completion(runtime);
  t.after(() => completion.dispose());
  const trigger = (triggerKind = InlineCompletionTriggerKind.Invoke, token = { onCancellationRequested: () => ({ dispose() {} }) }) =>
    completion.provideInlineCompletionItems(document, position, { triggerKind }, token);
  return { editor, point, selectionChanged, runtime, requests, trigger };
}

test('only boolean true enables automatic completions, manual invoke stays available', async t => {
  for (const auto of [false, 'false', 'true', 1, null, true]) {
    const { requests, trigger } = fixture(t, auto);
    await trigger(InlineCompletionTriggerKind.Automatic);
    assert.equal(requests.length, auto === true ? 1 : 0);
    assert.equal((await trigger())[0]?.insertText, '42;');
    assert.equal(requests.length, 1);
  }
});

test('moving a second view of the same document does not cancel the active inline request', async t => {
  const { editor, point, selectionChanged, trigger } = fixture(t);
  const result = trigger();
  selectionChanged({ textEditor: { ...editor, selection: { isEmpty: true, active: point(0) } } });
  assert.equal((await result)[0]?.insertText, '42;');
});

test('an active range or extra cursor cancels a request even when its primary position is unchanged', async t => {
  const { editor, selectionChanged, trigger, requests } = fixture(t);
  for (const count of [1, 2]) {
    const result = trigger();
    editor.selection.isEmpty = count === 2;
    if (count === 2) editor.selections.push(editor.selection);
    selectionChanged({ textEditor: editor });
    editor.selection.isEmpty = true;
    editor.selections.length = 1;
    assert.deepEqual(await result, []);
    assert.equal(requests.at(-1).aborted, true);
  }
});

test('rechecking document access before caching prevents reusing a blocked response', async t => {
  const { runtime, trigger, requests } = fixture(t);
  const result = trigger();
  runtime.allowed = () => false;
  assert.deepEqual(await result, []);
  runtime.allowed = () => true;
  assert.equal((await trigger())[0]?.insertText, '42;');
  assert.equal(requests.length, 2);
});

test('revoking access while debouncing prevents sending the pending prompt', async t => {
  const { runtime, trigger, requests } = fixture(t);
  const result = trigger(InlineCompletionTriggerKind.Automatic);
  runtime.allowed = () => false;
  assert.deepEqual(await result, []);
  assert.equal(requests.length, 0);
});

test('cancelling one inline consumer keeps the shared request alive for another', async t => {
  const { trigger, requests } = fixture(t);
  const token = { onCancellationRequested(callback) { this.cancel = callback; return { dispose() {} }; } };
  const first = trigger(InlineCompletionTriggerKind.Automatic, token);
  const second = trigger(InlineCompletionTriggerKind.Automatic);
  token.isCancellationRequested = true;
  token.cancel();
  assert.deepEqual(await first, []);
  assert.equal((await second)[0]?.insertText, '42;');
  assert.equal(requests.length, 1);
});
