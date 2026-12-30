const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { secretId } = require('../out/ai/model');
const { publisher, name } = require('../package.json');

const profile = { name: 'work', baseUrl: 'https://one.example/v1', model: 'first' };
const other = { ...profile, name: 'other-window' };
const id = secretId(profile);

function fixture() {
  const store = new Map([[id, 'mock-before']]);
  const secrets = {
    get: key => store.get(key),
    store: (key, value) => store.set(key, value),
    delete: key => store.delete(key),
  };
  const config = {
    list: [profile],
    inspect: name => ({ globalValue: name === 'ai.profiles' ? config.list : undefined, defaultValue: [] }),
    update: (name, value) => { assert.equal(name, 'ai.profiles'); config.list = value; },
  };
  const globalState = {
    active: profile.name,
    get: () => globalState.active,
    update: (_, value) => { globalState.active = value; },
  };
  const steps = [];
  const window = {
    showQuickPick: items => items[steps.shift()],
    showInputBox: () => steps.shift(),
    showWarningMessage: (_, options, confirm) => confirm,
  };
  const commands = [];
  const vscode = {
    window, workspace: { getConfiguration: () => config }, ConfigurationTarget: { Global: 1 },
    commands: { executeCommand: (...args) => commands.push(args) },
  };
  const filename = require.resolve('../out/ai/settings');
  const local = createRequire(filename);
  const exports = {};
  compileFunction(readFileSync(filename, 'utf8'), ['exports', 'require'], { filename })(
    exports, name => name === 'vscode' ? vscode : local(name),
  );
  const models = new exports.Models({ secrets, globalState, extension: { id: `${publisher}.${name}` } });
  const run = (...args) => { steps.push(...args); return models.manage(); };
  const edit = (url = profile.baseUrl) => run(1, 0, profile.name, url, 'second', 'mock-after');
  return { run, edit, window, secrets, store, config, globalState, commands };
}

test('管理模型配置中的设置入口使用 GitLume 的扩展标识', async () => {
  const { run, commands } = fixture();
  await run(4);
  assert.deepEqual(commands, [['workbench.action.openSettings', '@ext:bitlumen.gitlume-scm']]);
});

test('设置写入失败时，更新同端点模型和删除模型均保留原密钥', async () => {
  const { run, edit, config, store } = fixture();
  config.update = () => { throw new Error('settings unavailable'); };
  await assert.rejects(edit(), /保存失败/);
  assert.equal(store.get(id), 'mock-before');
  await assert.rejects(run(3, 0), /保存失败/);
  assert.equal(store.get(id), 'mock-before');
  assert.deepEqual(config.list, [profile]);
});

test('编辑期间新增模型或更换密钥会中止保存，保留并发结果', async () => {
  for (const change of ['list', 'secret']) {
    const { edit, config, store, window } = fixture();
    const input = window.showInputBox;
    window.showInputBox = options => {
      if (options.password) {
        if (change === 'list') config.list = [profile, other];
        else store.set(id, 'concurrent');
      }
      return input();
    };
    await assert.rejects(edit(), /变化/);
    assert.deepEqual(config.list, change === 'list' ? [profile, other] : [profile]);
    assert.equal(store.get(id), change === 'list' ? 'mock-before' : 'concurrent');
  }
});

test('密钥写入失败恢复模型列表，不回滚其他窗口的修改或展示凭据', async () => {
  for (const concurrent of [false, true]) {
    const { edit, config, secrets, store } = fixture();
    secrets.store = () => {
      if (concurrent) config.list = [...config.list, other];
      throw new Error('mock-after');
    };
    await assert.rejects(edit(), error => {
      assert.match(error.message, /保存失败/);
      assert.doesNotMatch(error.message, /mock-/);
      return true;
    });
    if (concurrent) assert.deepEqual(config.list.at(-1), other);
    else assert.deepEqual(config.list, [profile]);
    assert.equal(store.get(id), 'mock-before');
  }
});

test('首次添加模型失败时保留原来未配置的状态', async () => {
  const { run, config, secrets, store } = fixture();
  config.list = undefined;
  store.clear();
  secrets.store = () => { throw new Error('storage unavailable'); };
  await assert.rejects(run(0, profile.name, profile.baseUrl, 'second', 'mock-after'), /保存失败/);
  assert.equal(config.list, undefined);
  assert.equal(store.size, 0);
});

test('切换端点时无法清除旧密钥会移除本次新密钥并恢复旧模型', async () => {
  const { edit, config, secrets, store } = fixture();
  secrets.delete = key => {
    if (key === id) throw new Error('storage unavailable');
    store.delete(key);
  };
  await assert.rejects(edit('https://two.example/v1'), /保存失败/);
  assert.deepEqual(config.list, [profile]);
  assert.deepEqual([...store], [[id, 'mock-before']]);
});

test('改名且留空新密钥时，原密钥清理失败不会丢失目标槽的旧值或覆盖并发写入', async () => {
  for (const concurrent of [false, true]) {
    const { run, config, secrets, store } = fixture();
    const target = secretId(other);
    store.set(target, 'previous');
    secrets.delete = key => {
      if (key === target) return store.delete(key);
      if (concurrent) store.set(target, 'concurrent');
      throw new Error('storage unavailable');
    };
    await assert.rejects(run(1, 0, other.name, other.baseUrl, other.model, ''), /保存失败/);
    assert.deepEqual(config.list, [profile]);
    assert.equal(store.get(target), concurrent ? 'concurrent' : 'previous');
    assert.equal(store.get(id), 'mock-before');
  }
});

test('选择持久化失败时保留已更新的模型和密钥并告知结果', async () => {
  const { edit, config, store, globalState } = fixture();
  globalState.update = () => { throw new Error('state unavailable'); };
  await assert.rejects(edit(), /已保存.*重新选择/);
  assert.equal(config.list[0].model, 'second');
  assert.equal(store.get(id), 'mock-after');
});

test('切换端点后只保留新密钥，删除模型后移除配置和密钥', async () => {
  const { edit, run, config, store, globalState } = fixture();
  await edit('https://two.example/v1');
  assert.equal(config.list[0].model, 'second');
  assert.deepEqual([...store], [[secretId(config.list[0]), 'mock-after']]);
  await run(3, 0);
  assert.deepEqual(config.list, []);
  assert.equal(store.size, 0);
  assert.equal(globalState.active, undefined);
});
