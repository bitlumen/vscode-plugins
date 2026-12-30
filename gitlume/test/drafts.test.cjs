const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { setImmediate: tick } = require('node:timers/promises');
const { Cancelled } = require('../out/git/client');
const model = require('../out/ai/model');
const properties = require('../package.json').contributes.configuration.properties;

function event() {
  const listeners = new Set();
  const subscribe = fn => {
    listeners.add(fn);
    return { dispose: () => listeners.delete(fn) };
  };
  subscribe.fire = value => { for (const fn of [...listeners]) fn(value); };
  return subscribe;
}

// Use the real preview lifecycle, settings, request builder, snapshot guards and draft writer.
// Keep control of the network response and of focus changes during panel.dispose().
function fixture(t, preview = false) {
  const log = [], calls = [], panels = [], prompts = [], progress = [];
  const settings = {
    'ai.previewBeforeGenerate': preview,
    'ai.profiles': [{name:'private-profile', model:'test', baseUrl:'https://model.example'}],
  };
  const focus = event();
  const close = event();
  const api = { repositories: [], onDidCloseRepository: close, getRepository: uri => uri.repo };
  function repository(root) {
    const repo = { rootUri: root, inputBox: { value: '' }, onDidCommit: event(),
      ui: { selected: true, onDidChange: event() } };
    api.repositories.push(repo);
    const git = { root, branch:'main', head:'start', fingerprint:'staged', changes:[{}] };
    return { api, repo, git };
  }
  const a = repository('private-a'), b = repository('private-b');
  const activate = ctx => focus.fire({ document: { uri: { scheme:'file', repo:ctx.repo } } });
  const window = {
    onDidChangeActiveTextEditor: focus,
    setStatusBarMessage() {},
    showInformationMessage(title, options, action) {
      prompts.push(title);
      return window.choose?.(action);
    },
    withProgress(options, fn) {
      assert.ok(options.cancellable);
      const cancel = event();
      progress.push(cancel);
      return fn({}, {onCancellationRequested:cancel});
    },
    createWebviewPanel() {
      const receive = event(), closed = event();
      const panel = {
        webview: { onDidReceiveMessage: receive },
        onDidDispose: closed,
        confirm() { receive.fire({ action:'send', messages:[] }); },
        dispose() {
          assert.ok(!panel.disposed);
          panel.disposed = true;
          closed.fire();
          activate(b);
        },
      };
      panels.push(panel);
      return panel;
    },
  };
  const vscode = {
    window, ProgressLocation: {Notification:1}, ViewColumn: { Active:1 }, CancellationError: class extends Error {},
    Disposable: { from: (...all) => ({ dispose: () => all.forEach(sub => sub.dispose()) }) },
    workspace: { getConfiguration: () => ({
      inspect: key => ({globalValue:settings[key],defaultValue:properties['gitlume.' + key].default}),
    }) },
  };
  const mocks = { vscode };
  function load(name) {
    const file = require.resolve('../out/' + name);
    const local = createRequire(file), result = {};
    compileFunction(readFileSync(file, 'utf8'), ['exports', 'require'], {filename:file})(
      result, key => mocks[key] ?? local(key));
    return result;
  }
  mocks['../git/repositories'] = load('git/repositories');
  mocks['../commit/state'] = { ...require('../out/commit/state'), staged: async git => ({ ...git }) };
  mocks['./diff'] = { reviewDiff: async () => ({diff:'private-diff',included:[0],skipped:[]}) };
  mocks['./settings'] = load('ai/settings');
  mocks['./preview'] = load('ai/preview');
  mocks['./model'] = {
    ...model, complete: (url, key, payload, timeout, signal) => new Promise((resolve, reject) => {
      calls.push({resolve, reject, signal});
      signal.addEventListener('abort', () => reject(new Cancelled()), {once:true});
    }),
  };
  const workflow = new (load('commit/workflow').CommitWorkflow)();
  const ai = new (load('ai/controller').AIController)({
    secrets:{get: async () => 'private-key'}, globalState:{get: () => undefined},
  }, workflow, {appendLine: line => log.push(line)});
  t.after(() => {
    ai.dispose();
    workflow.dispose();
    assert.doesNotMatch(log.join('\n'), /private-|model\.example/);
  });
  return {a,b,log,settings,window,activate,panels,calls,prompts,progress,close, generate:ctx=>ai.generate(ctx,'draft')};
}

test('确认前切仓取消，确认时预览关闭恢复另一仓库焦点后仍只回填原仓库', async t => {
  const {a,b,activate,generate,panels,calls,log} = fixture(t,true);
  b.repo.inputBox.value = 'private-manual';
  const pending = assert.rejects(generate(a),Cancelled);
  await tick();
  activate(b);
  await pending;
  assert.ok(panels[0].disposed);
  assert.equal(calls.length,0);
  const request = generate(a);
  await tick();
  panels[1].confirm();
  a.repo.ui.selected = false;
  a.repo.ui.onDidChange.fire();
  await tick();
  assert.equal(calls.length,1);
  calls[0].resolve('private-generated');
  await request;
  assert.equal(a.repo.inputBox.value,'private-generated');
  assert.equal(b.repo.inputBox.value,'private-manual');
  assert.match(log.join('\n'), /confirmed[\s\S]*send[\s\S]*draft_written/);
});

test('从命令面板指定非活动仓库后，在源代码管理中选中再切走会取消待确认预览', async t => {
  const {a,generate,panels,calls} = fixture(t,true);
  const ui = a.repo.ui;
  ui.selected = false;
  const pending = assert.rejects(generate(a),Cancelled);
  await tick();
  ui.selected = true;
  ui.onDidChange.fire();
  assert.ok(!panels[0].disposed);
  ui.selected = false;
  ui.onDidChange.fire();
  assert.ok(panels[0].disposed);
  await pending;
  assert.equal(calls.length,0);
});

test('同仓库新请求取代旧请求，其他仓库独立执行，主动取消不写入', async t => {
  const {a,b,generate,calls,progress,panels} = fixture(t);
  const first = assert.rejects(generate(a),Cancelled);
  const other = generate(b);
  await tick();
  const last = generate(a);
  await first;
  await tick();
  assert.equal(calls[0].signal.aborted,true);
  calls[2].resolve('new');
  calls[1].resolve('other');
  await Promise.all([last,other]);
  const cancelled = assert.rejects(generate(a),Cancelled);
  await tick();
  progress.at(-1).fire();
  await cancelled;
  assert.equal(a.repo.inputBox.value,'new');
  assert.equal(b.repo.inputBox.value,'other');
  assert.equal(panels.length,0);
});

test('人工输入须确认，拒绝或确认时编辑保留原文，重复生成仅直接替换未改动的本仓库草稿', async t => {
  const {a,b,window,generate,calls,prompts} = fixture(t);
  async function respond(ctx,text) {
    const pending = generate(ctx);
    await tick();
    calls.at(-1).resolve(text);
    return pending;
  }
  const input = a.repo.inputBox;
  input.value = 'private-manual';
  await respond(a,'private-reply');
  assert.equal(input.value,'private-manual');
  window.choose = action => { input.value = 'changed'; return action; };
  await assert.rejects(respond(a,'discard'),/输入框已修改/);
  assert.equal(input.value,'changed');
  window.choose = action => action;
  await respond(a,'approved');
  assert.equal(input.value,'approved');
  await respond(a,'new');
  assert.equal(input.value,'new');
  assert.equal(prompts.length,3);
  window.choose = () => undefined;
  b.repo.inputBox.value = 'new';
  await respond(b,'discard');
  assert.equal(b.repo.inputBox.value,'new');
  input.value = 'edited';
  await respond(a,'discard');
  assert.equal(input.value,'edited');
  input.value = 'new';
  await respond(a,'discard');
  assert.equal(input.value,'new');
  a.repo.onDidCommit.fire();
  await respond(a,'discard');
  assert.equal(prompts.length,7);
});

test('预览期间更改分支或预览偏好阻止发送，响应过期或仓库关闭重开不回填', async t => {
  const {a,generate,calls,panels,settings,close} = fixture(t,true);
  for (const change of [()=>a.git.branch='next', ()=>settings['ai.previewBeforeGenerate']=false]) {
    const blocked = assert.rejects(generate(a),/已变化|已更改/);
    await tick();
    change();
    panels.at(-1).confirm();
    await blocked;
  }
  assert.equal(calls.length,0);
  for (const change of [()=>a.git.head='new', ()=>a.git.fingerprint='changed',
    ()=>settings['ai.profiles'][0].model='other', ()=>settings['ai.exclude']=['**/secret']]) {
    const pending = assert.rejects(generate(a),/已变化|已更改/);
    await tick();
    change();
    calls.at(-1).resolve('stale');
    await pending;
  }
  const closed = assert.rejects(generate(a),/仓库已关闭/);
  await tick();
  close.fire(a.repo);
  a.api.repositories[0] = {...a.repo};
  await closed;
  assert.equal(a.repo.inputBox.value,'');
});

test('输出通道只记录请求阶段与失败类别，HTTP 错误和未知异常不泄露私有数据', async t => {
  const {a,generate,calls,log} = fixture(t);
  for (const error of [new model.ModelError('authentication','private-body',401),new Error('private-error')]) {
    const pending = assert.rejects(generate(a),e=>e===error);
    await tick();
    calls.at(-1).reject(error);
    await pending;
  }
  assert.match(log.join('\n'),/request authentication HTTP 401/);
  assert.match(log.join('\n'),/request failed/);
  assert.equal(a.repo.inputBox.value,'');
});
