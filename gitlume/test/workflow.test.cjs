const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { fixture } = require('./repository.cjs');

// Use real Git repositories, replacing only the VS Code dialogs and repository API.
function workflow(t) {
  const window = {};
  function load(name) {
    const filename = require.resolve('../out/' + name);
    const local = createRequire(filename);
    const result = {};
    const run = compileFunction(readFileSync(filename, 'utf8'), ['exports', 'require'], { filename });
    run(result, id => id === 'vscode' ? { window } : id === '../git/repositories' ? repositories : local(id));
    return result;
  }
  const repositories = load('git/repositories');
  const { CommitWorkflow } = load('commit/workflow');
  const commands = new CommitWorkflow();
  t.after(() => commands.dispose());
  const files = fixture(t);
  const repo = {
    rootUri: files.root,
    state: { workingTreeChanges: [], untrackedChanges: [] },
    add: paths => files.run('--literal-pathspecs', 'add', '-A', '--', ...paths),
    push: t.mock.fn()
  };
  const ctx = { git: files.git, repo, api: { repositories: [repo] } };
  return { ...files, repo, window, stage: () => commands.stage(ctx, false), push: () => commands.push(ctx) };
}

test('选择暂存文件期间切换同一提交上的分支或重新暂存，不能覆盖现有索引', async t => {
  const { run, write, commit, repo, window, stage } = workflow(t);
  write('file', 'base');
  commit('base');
  const fsPath = write('file', 'worktree');
  repo.state.workingTreeChanges = [{ uri: { fsPath } }];
  window.showQuickPick = items => {
    run('checkout', '-q', '-b', 'topic');
    return items;
  };
  await assert.rejects(stage(), /分支或暂存内容已变化/);
  assert.equal(run('show', ':file'), 'base');
  window.showQuickPick = items => {
    write('file', 'partial');
    run('add', 'file');
    write('file', 'worktree');
    return items;
  };
  await assert.rejects(stage(), /分支或暂存内容已变化/);
  assert.equal(run('show', ':file'), 'partial');
  assert.equal(readFileSync(fsPath, 'utf8'), 'worktree');
});

test('解决冲突时仍可暂存所选文件', async t => {
  const { run, write, commit, repo, window, stage } = workflow(t);
  write('file', 'base');
  commit('base');
  run('checkout', '-q', '-b', 'topic');
  write('file', 'topic');
  commit('topic');
  run('checkout', '-q', 'main');
  write('file', 'main');
  commit('main');
  assert.throws(() => run('merge', '--no-edit', 'topic'));
  assert.match(run('ls-files', '-u'), /file/);
  const fsPath = write('file', 'resolved');
  repo.state.workingTreeChanges = [{ uri: { fsPath } }];
  window.showQuickPick = items => items;
  await stage();
  assert.equal(run('show', ':file'), 'resolved');
  assert.equal(run('ls-files', '-u'), '');
});

test('确认推送时提示附带标签的设置，等待期间设置改变则停止推送', async t => {
  const { run, write, commit, repo, window, push } = workflow(t);
  write('file', 'base');
  commit('base');
  run('remote', 'add', 'origin', fixture(t).root);
  run('config', 'push.followTags', 'true');
  window.showQuickPick = items => items[0];
  window.showInputBox = () => 'topic';
  window.showWarningMessage = (_, options, action) => {
    assert.match(options.detail, /push\.followTags/);
    run('config', 'push.followTags', 'false');
    return action;
  };
  await assert.rejects(push(), /等待确认期间/);
  assert.equal(repo.push.mock.callCount(), 0);
});
