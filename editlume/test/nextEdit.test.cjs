const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');

// Deliver selection changes and retry timers separately, as in the extension host.
function fixture(t, initial, exclude = []) {
  let text = initial;
  let changed, selected, timer;
  const point = offset => ({ offset, isEqual: other => other.offset === offset });
  const doc = {
    uri: { scheme: 'file', authority: 'files', path: '/docs/src/a.ts', fsPath: '\\\\files\\docs\\src\\a.ts' },
    languageId: 'typescript', version: 1, lineCount: 1,
    getText: () => text, lineAt: () => ({ range: { end: point(text.length) } }),
    positionAt: point, offsetAt: p => p.offset,
  };
  const editor = { document: doc, get selections() { return [this.selection]; } };
  const disposable = { dispose() {} };
  const settings = { exclude };
  for (const role of ['completion', 'nextEdit']) {
    settings[role + '.enabled'] = true;
    settings[role + '.baseUrl'] = 'http://localhost:9/v1';
    settings[role + '.model'] = 'mock';
  }
  const vscode = {
    window: {
      activeTextEditor: editor, createStatusBarItem: () => ({ show() {}, ...disposable }),
      createTextEditorDecorationType: () => disposable, onDidChangeActiveTextEditor: () => disposable,
      onDidChangeTextEditorSelection(fn) { selected = fn; return disposable; },
    },
    workspace: {
      isTrusted: true, asRelativePath: () => 'src/a.ts',
      getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }),
      registerTextDocumentContentProvider: () => disposable,
      onDidChangeTextDocument(fn) { changed = fn; return disposable; },
    },
    commands: { registerCommand: () => disposable }, languages: { getDiagnostics: () => [] },
    ThemeColor: class {}, StatusBarAlignment: {}, OverviewRulerLane: {},
  };
  function load(name) {
    const filename = require.resolve('../out/' + name);
    const local = createRequire(filename);
    const result = {};
    const run = compileFunction(readFileSync(filename, 'utf8'), ['exports', 'require', 'setTimeout', 'clearTimeout']);
    run(result, id => id === 'vscode' ? vscode : local(id),
      fn => timer = fn, id => { if (timer === id) timer = undefined; });
    return result;
  }
  const sent = [];
  const service = new (load('service').Service)({});
  service.query = async (_, prompt) => { sent.push(JSON.parse(prompt.user)); };
  const next = new (load('nextEdit').NextEdit)(service);
  t.after(() => { next.dispose(); service.dispose(); });
  function move(offset) {
    editor.selection = { isEmpty: true, active: point(offset) };
    selected({ textEditor: editor });
  }
  function edit(start, length, value) {
    text = text.slice(0, start) + value + text.slice(start + length);
    doc.version++;
    changed({ document: doc, contentChanges: [{ rangeOffset: start, rangeLength: length, text: value }] });
    move(start + value.length);
  }
  move(0);
  return { doc, service, settings, sent, move, edit, tick: () => timer?.() };
}

test('history can be disabled and pure deletions do not transmit the deleted text from earlier edits', t => {
  for (const flag of [false, 'false']) {
    const job = fixture(t, 'oldName + count');
    job.settings['nextEdit.includeHistory'] = flag;
    job.edit(0, 7, 'newName');
    job.tick();
    assert.deepEqual(job.sent[0].recentEdits, []);
    assert.ok(!JSON.stringify(job.sent).includes('oldName'));
    assert.match(job.sent[0].candidates[0].text, /newName/);
  }
  const job = fixture(t, 'foo + bar');
  job.edit(0, 3, 'removed');
  job.edit(10, 3, 'amount');
  job.edit(0, 7, '');
  job.tick();
  assert.ok(!JSON.stringify(job.sent).includes('removed'));
  job.edit(3, 6, 'count');
  job.tick();
  assert.deepEqual(job.sent.at(-1).recentEdits, [{ oldText: 'amount', newText: 'count' }]);
  assert.ok(!JSON.stringify(job.sent).includes('removed'));
});

test('a jump while debouncing or retrying cancels the pending prediction even if the cursor returns', t => {
  for (const retry of [false, true]) {
    const job = fixture(t, 'old' + ' '.repeat(5000) + 'far');
    job.edit(0, 3, 'new');
    if (retry) {
      job.service.busy = () => true;
      job.tick();
      job.service.busy = () => false;
    }
    job.move(5002);
    job.move(3);
    job.tick();
    assert.equal(job.sent.length, 0);
  }
});

test('ordinary typing preserves rename history across a busy inline provider', t => {
  const job = fixture(t, 'name + name');
  job.edit(0, 4, 'dis');
  job.edit(3, 0, 'playName');
  job.service.busy = () => true;
  job.tick();
  assert.equal(job.sent.length, 0);
  job.service.busy = () => false;
  job.tick();
  assert.deepEqual(job.sent[0].recentEdits, [{ oldText: 'name', newText: 'displayName' }]);
});

test('do not send credentials in removed text, assigned values, prior edits or candidate windows', t => {
  const key = 'sk-' + 'fixture'.repeat(4);
  const old = fixture(t, key + ' + name');
  old.edit(0, key.length, '');
  old.tick();
  const literal = fixture(t, 'password = "fictional-value"');
  literal.edit(12, 15, '');
  literal.tick();
  const candidate = fixture(t, 'name + ' + key);
  candidate.edit(0, 4, 'value');
  candidate.tick();
  const history = fixture(t, 'foo + bar');
  history.edit(0, 0, key);
  history.edit(key.length + 6, 3, 'other');
  history.edit(0, key.length, '');
  history.tick();
  for (const job of [old, literal, candidate, history]) assert.deepEqual(job.sent, []);
  old.edit(3, 4, 'value');
  old.tick();
  assert.equal(old.sent.length, 1);
  assert.ok(!JSON.stringify(old.sent).includes(key));
});

test('UNC server rules, workspace paths and extension patterns apply at both request gates', t => {
  for (const rule of ['//files/docs/**', 'src/**', '**/*.ts', '//other/docs/**']) {
    const job = fixture(t, 'foo + bar', [rule]);
    const allowed = rule.startsWith('//other');
    for (const role of ['completion', 'nextEdit']) assert.equal(job.service.allowed(job.doc, role), allowed);
    job.edit(0, 3, 'value');
    job.tick();
    assert.equal(job.sent.length, Number(allowed));
  }
});
