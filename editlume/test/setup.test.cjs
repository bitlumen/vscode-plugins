const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');

test('open settings filters by the active extension ID', () => {
  const commands = new Map();
  const vscode = {
    commands: { registerCommand: (id, run) => commands.set(id, run), executeCommand: (...args) => args },
    workspace: { onDidChangeConfiguration() {} }
  };
  const modules = {
    vscode, './service': { Service: class {} }, './completion': { Completion: class {} },
    './nextEdit': { NextEdit: class {} }, './setup': { setupCommands() {} }
  };
  const filename = require.resolve('../out/extension');
  const extension = {};
  compileFunction(readFileSync(filename, 'utf8'), ['exports', 'require'], { filename })(extension, id => modules[id]);
  const id = 'test.custom-extension';
  extension.activate({ extension: { id }, subscriptions: [], secrets: { onDidChange() {} } });
  assert.deepEqual(commands.get('editlume.openSettings')(), ['workbench.action.openSettings', '@ext:' + id]);
});

// Isolate the command dialogs and secret store. No prompts in the user's own VS Code profile.
function fixture(t) {
  const values = new Map();
  const store = new Map();
  const commands = new Map();
  const messages = [];
  const requests = [];
  const steps = [];
  const secrets = {
    get: id => store.get(id),
    store: (id, value) => store.set(id, value),
    delete: id => store.delete(id)
  };
  const vscode = {
    Disposable: { from() {} }, ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Right: 2 },
    commands: { registerCommand: (id, run) => commands.set(id, run) },
    workspace: {
      isTrusted: true,
      getConfiguration: () => ({
        get: (key, fallback) => values.get(key) ?? fallback,
        inspect: key => ({ globalValue: values.get(key) }),
        update(key, value, target) {
          assert.equal(target, 1);
          if (value === undefined) values.delete(key);
          else values.set(key, value);
        }
      })
    },
    window: {
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      showQuickPick: items => items[steps.shift()],
      showInputBox(options) {
        const value = steps.shift();
        if (value === undefined) return;
        if (value.startsWith('test-key')) assert.equal(options.password, true);
        assert.equal(options.validateInput(value), undefined);
        return value;
      },
      showInformationMessage: message => messages.push(message),
      showWarningMessage(message, _, action) { messages.push(message); return action; }
    }
  };
  function load(name) {
    const filename = require.resolve('../out/' + name);
    const local = createRequire(filename);
    const result = {};
    const run = compileFunction(readFileSync(filename, 'utf8'), ['exports', 'require'], { filename });
    run(result, id => id === 'vscode' ? vscode : id === './service' ? serviceModule : local(id));
    return result;
  }
  const serviceModule = load('service');
  const service = new serviceModule.Service(secrets);
  load('setup').setupCommands(secrets, service);
  t.after(() => service.dispose());
  t.mock.method(global, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push([url, init.headers.Authorization, body.model]);
    return Response.json(body.input
      ? { output_text: '{"edit":null}' }
      : { choices: [{ message: { content: '1' }, finish_reason: 'stop' }] });
  });
  async function run(id, ...choices) {
    steps.push(...choices);
    await commands.get('editlume.' + id)();
    assert.equal(steps.length, 0);
    service.reload();
    assert.doesNotMatch(JSON.stringify([...values, ...messages]), /test-key/);
  }
  const query = role => service.query(role, { system: 'system', user: 'test' }, new AbortController().signal);
  return { values, store, secrets, messages, run, query, requests, service, vscode };
}

test('next edit rejects its own key in outgoing history before sending any request', async t => {
  const { run, service, messages, query, requests } = fixture(t);
  const key = 'test-key-"quoted"';
  await run('configure', 2, 0, 'https://one.example/v1', 'edit', key);
  const user = JSON.stringify({ recentEdits: [{ oldText: key, newText: 'value' }] });
  await service.query('nextEdit', { system: 'system', user }, new AbortController().signal, true);
  assert.equal(requests.length, 0);
  assert.match(messages.at(-1), /API Key/);
  assert.doesNotMatch(messages.join(' '), /test-key/);
  await query('nextEdit');
  assert.equal(requests.length, 1);
});

test('a failed second credential write restores both original connections without logging secrets', async t => {
  const { values, store, secrets, messages, run, query, requests } = fixture(t);
  await run('configure', 0, 0, 'https://first.example/v1', 'fast', 'edit', 'test-key-before');
  const originalSettings = new Map(values);
  const originalSecrets = new Map(store);
  const write = secrets.store;
  secrets.store = (id, value) => {
    if (id.endsWith('nextEdit') && value.includes('test-key-new')) throw new Error('test-key-new');
    return write(id, value);
  };
  await run('configure', 0, 0, 'https://other.example/v1', 'second', 'another', 'test-key-new');
  assert.deepEqual(values, originalSettings);
  assert.deepEqual(store, originalSecrets);
  assert.match(messages.at(-1), /恢复/);
  await query('completion');
  await query('nextEdit');
  assert.deepEqual(requests.map(([url, , model]) => [url, model]), [
    ['https://first.example/v1/chat/completions', 'fast'],
    ['https://first.example/v1/chat/completions', 'edit']
  ]);
});

test('a failed first setup leaves no new settings or key', async t => {
  const { values, store, secrets, run } = fixture(t);
  secrets.store = () => { throw new Error('storage unavailable'); };
  await run('configure', 1, 0, 'https://one.example/v1', 'fast', 'test-key-1');
  assert.equal(values.size, 0);
  assert.equal(store.size, 0);
});

test('batch key rotation restores the first key on failure but preserves concurrent changes', async t => {
  const { store, secrets, messages, run } = fixture(t);
  await run('configure', 0, 0, 'https://one.example/v1', 'fast', 'edit', 'test-key-before');
  const original = new Map(store);
  const write = secrets.store;
  let concurrent = false;
  secrets.store = (id, value) => {
    if (id.endsWith('nextEdit')) {
      if (concurrent) store.set('editlume.credential.completion', 'other-window');
      throw new Error('test-key-new');
    }
    return write(id, value);
  };
  await run('setApiKey', 0, 'test-key-new');
  assert.deepEqual(store, original);
  assert.match(messages.at(-1), /恢复/);
  concurrent = true;
  await run('setApiKey', 0, 'test-key-new');
  assert.equal(store.get('editlume.credential.completion'), 'other-window');
  assert.match(messages.at(-1), /部分设置无法恢复/);
});

test('batch clear reports failed roles, keeps successful deletions and allows retry', async t => {
  const { store, secrets, messages, run } = fixture(t);
  await run('configure', 0, 0, 'https://one.example/v1', 'fast', 'edit', 'test-key-before');
  const remove = secrets.delete;
  secrets.delete = id => {
    if (id.endsWith('completion')) throw new Error('test-key-before');
    return remove(id);
  };
  await run('clearApiKey', 0);
  assert.deepEqual([...store.keys()], ['editlume.credential.completion']);
  assert.match(messages.at(-1), /自动补全.*重试/);
  secrets.delete = remove;
  await run('clearApiKey', 1);
  assert.equal(store.size, 0);
});

test('clear preserves a credential replaced while the confirmation is open', async t => {
  const { store, messages, run, vscode } = fixture(t);
  await run('configure', 0, 0, 'https://one.example/v1', 'fast', 'edit', 'test-key-before');
  const confirm = vscode.window.showWarningMessage;
  vscode.window.showWarningMessage = (message, options, action) => {
    if (options?.modal) store.set('editlume.credential.nextEdit', 'newer');
    return confirm(message, options, action);
  };
  await run('clearApiKey', 0);
  assert.deepEqual([...store], [['editlume.credential.nextEdit', 'newer']]);
  assert.match(messages.at(-1), /下一处编辑.*变化.*重试/);
});

test('wizard detects changes to a later role before overwriting it or enabling the connection', async t => {
  const { values, store, vscode, messages, run } = fixture(t);
  await run('configure', 0, 0, 'https://one.example/v1', 'fast', 'edit', 'test-key-before');
  const original = new Map(store);
  const get = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = () => ({
    ...get(),
    update(key, value, target) {
      get().update(key, value, target);
      if (key === 'completion.baseUrl' && value === 'https://two.example/v1') {
        values.set('nextEdit.model', 'other-window');
      }
    }
  });
  await run('configure', 0, 0, 'https://two.example/v1', 'second', 'new-edit', 'test-key-new');
  assert.equal(values.get('nextEdit.model'), 'other-window');
  assert.equal(values.get('completion.baseUrl'), 'https://one.example/v1');
  assert.equal(values.get('nextEdit.enabled'), false);
  assert.deepEqual(store, original);
  assert.match(messages.at(-1), /变化/);
});

test('credentials changed during the prompt or before re-enabling are preserved', async t => {
  const { values, store, secrets, vscode, messages, run } = fixture(t);
  await run('configure', 0, 0, 'https://one.example/v1', 'fast', 'edit', 'test-key-before');
  const input = vscode.window.showInputBox;
  const id = 'editlume.credential.completion';
  vscode.window.showInputBox = options => {
    if (options.password) store.set(id, 'other-window');
    return input(options);
  };
  await run('setApiKey', 0, 'test-key-new');
  assert.equal(store.get(id), 'other-window');
  assert.match(messages.at(-1), /变化/);
  vscode.window.showInputBox = input;
  const write = secrets.store;
  secrets.store = (name, value) => {
    write(name, value);
    if (name.endsWith('nextEdit')) store.set(id, 'later-change');
  };
  await run('configure', 0, 0, 'https://two.example/v1', 'fast', 'edit', 'test-key-new');
  assert.equal(store.get(id), 'later-change');
  assert.equal(values.get('completion.enabled'), false);
  assert.match(messages.at(-1), /变化/);
});

test('rollback preserves concurrent settings changes and leaves incomplete connections disabled', async t => {
  const { values, secrets, messages, run, query, requests } = fixture(t);
  await run('configure', 1, 0, 'https://one.example/v1', 'fast', 'test-key-1');
  secrets.store = () => {
    values.set('completion.model', 'user-edited');
    throw new Error('storage unavailable');
  };
  await run('configure', 1, 0, 'https://two.example/v1', 'other', 'test-key-2');
  assert.equal(values.get('completion.model'), 'user-edited');
  assert.equal(values.get('completion.baseUrl'), 'https://one.example/v1');
  assert.equal(values.get('completion.enabled'), false);
  assert.match(messages.at(-1), /部分设置无法恢复/);
  await query('completion');
  assert.equal(requests.length, 0);
});

test('wizard binds two role-specific models and supports independent endpoint and key rotation', async t => {
  const { values, store, run, query, requests } = fixture(t);
  await run('configure', 0, 0, 'https://one.example/v1', 'fast', 'edit', 'test-key-shared');
  assert.equal(store.size, 2);
  await query('completion');
  await query('nextEdit');
  await run('configure', 2, 1, 'https://two.example/custom', 1, 'other', 'test-key-edit');
  await run('setApiKey', 1, 'test-key-inline');
  await query('completion');
  await query('nextEdit');
  assert.deepEqual(requests, [
    ['https://one.example/v1/chat/completions', 'Bearer test-key-shared', 'fast'],
    ['https://one.example/v1/chat/completions', 'Bearer test-key-shared', 'edit'],
    ['https://one.example/v1/chat/completions', 'Bearer test-key-inline', 'fast'],
    ['https://two.example/custom', 'Bearer test-key-edit', 'other']
  ]);
  assert.equal(values.get('nextEdit.protocol'), 'responses');
  await run('clearApiKey', 2);
  await query('nextEdit');
  assert.equal(store.size, 1);
  assert.equal(requests.length, 4, 'a removed remote key disables requests');
});

test('cancelled setup, endpoint changes, pause and untrusted workspaces never leak a stored key', async t => {
  const { values, store, run, query, requests, service, vscode } = fixture(t);
  await run('configure', 1, 0, 'https://one.example/v1', 'fast', undefined);
  assert.equal(values.size, 0);
  assert.equal(store.size, 0);
  await run('configure', 1, 0, 'https://one.example/v1', 'fast', 'test-key-1');
  service.paused = true;
  await query('completion');
  service.paused = false;
  vscode.workspace.isTrusted = false;
  await query('completion');
  vscode.workspace.isTrusted = true;
  values.set('completion.baseUrl', 'https://two.example/v1');
  service.reload();
  await query('completion');
  assert.equal(requests.length, 0);
});
