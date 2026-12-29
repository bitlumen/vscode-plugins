const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { fixture } = require('./repository.cjs');
const { staged } = require('../out/commit/state');
const { Cancelled } = require('../out/git/client');

// Use real Git repositories, replacing only the VS Code dialogs and repository API.
function workflow(t, settings = {}) {
  const window = { showInformationMessage: (_, options, action) => action };
  const vscode = {
    window,
    workspace: { getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }) },
    Disposable: { from: () => ({ dispose() {} }) }
  };
  function load(name) {
    const filename = require.resolve('../out/' + name);
    const local = createRequire(filename);
    const result = {};
    const run = compileFunction(readFileSync(filename, 'utf8'), ['exports', 'require'], { filename });
    run(result, id => id === 'vscode' ? vscode : id === '../git/repositories' ? repositories : local(id));
    return result;
  }
  const repositories = load('git/repositories');
  const { CommitWorkflow } = load('commit/workflow');
  const commands = new CommitWorkflow();
  t.after(() => commands.dispose());
  const files = fixture(t);
  const repo = {
    rootUri: files.root,
    inputBox: { value: '' },
    onDidCommit() {},
    status: t.mock.fn(),
    commit: message => files.git.raw(['-c', 'user.useConfigOnly=true', 'commit', '-m', message], { write: true }),
    state: { workingTreeChanges: [], untrackedChanges: [] },
    add: paths => files.run('--literal-pathspecs', 'add', '-A', '--', ...paths),
    push: t.mock.fn((remote, refspec, track) => files.run('push', ...(track ? ['-u'] : []), remote, refspec))
  };
  const ctx = { git: files.git, repo, api: { repositories: [repo], onDidCloseRepository() {} } };
  return { ...files, repo, window, ctx, commands, stage: () => commands.stage(ctx, false), push: () => commands.push(ctx) };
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

test('首推建立上游，之后即使在最后复核后推进本地分支也只推送确认的提交', async t => {
  const { run, write, commit, repo, window, push } = workflow(t);
  const target = fixture(t);
  write('a', 'first');
  const first = commit('first');
  run('remote', 'add', 'origin', target.root);
  window.showQuickPick = items => items[0];
  window.showInputBox = () => 'topic';
  window.showWarningMessage = (_, options, action) => {
    run('config', 'push.recurseSubmodules', 'check');
    return action;
  };
  await assert.rejects(push(), /等待确认期间/);
  assert.equal(repo.push.mock.callCount(), 0);
  window.showWarningMessage = (_, options, action) => action;
  await push();
  assert.equal(target.run('rev-parse', 'topic'), first);
  assert.equal(run('rev-parse', '--abbrev-ref', '@{u}'), 'origin/topic');
  write('a', 'approved');
  const approved = commit('approved');
  repo.push.mock.mockImplementation((remote, refspec) => {
    write('a', 'later');
    const later = commit('later');
    run('branch', approved, later);
    run('push', remote, refspec);
  });
  await push();
  assert.equal(target.run('rev-parse', 'topic'), approved);
  assert.equal(run('rev-list', '--count', '@{u}..HEAD'), '1');
});

test('使用实际跟踪引用复核推送，执行时切换为 only 不误报成功', async t => {
  const { run, write, commit, repo, window, push } = workflow(t);
  const target = fixture(t);
  write('a', 'base');
  commit('base');
  run('remote', 'add', 'origin', target.root);
  run('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/custom/*');
  run('push', '-u', 'origin', 'main:topic');
  window.showWarningMessage = (_, options, action) => action;
  window.showInformationMessage = t.mock.fn();
  write('a', 'sent');
  const sent = commit('sent');
  await push();
  assert.equal(run('rev-parse', 'refs/remotes/custom/topic'), sent);
  write('a', 'skipped');
  commit('skipped');
  repo.push.mock.mockImplementation((remote, refspec) => {
    run('-c', 'push.recurseSubmodules=only', 'push', remote, refspec);
  });
  await assert.rejects(push(), /无法确认/);
  assert.equal(target.run('rev-parse', 'topic'), sent);
  assert.equal(window.showInformationMessage.mock.callCount(), 1);
});

test('拒绝递归推送和 only，保留 check 检查及显式 no 对 submodule.recurse 的覆盖', async t => {
  const { run, write, commit, repo, window, push } = workflow(t);
  const target = fixture(t);
  const child = fixture(t);
  child.write('a', 'first');
  const first = child.commit('first');
  child.run('config', 'receive.denyCurrentBranch', 'updateInstead');
  target.run('config', 'receive.denyCurrentBranch', 'updateInstead');
  run('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', child.root, 'mod');
  const base = commit('initial');
  run('remote', 'add', 'origin', target.root);
  run('push', '-u', 'origin', 'main');
  write('mod/a', 'changed');
  run('-C', 'mod', '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qam', 'changed');
  const next = commit('next');
  window.showWarningMessage = (_, options, action) => action;
  run('config', 'submodule.recurse', 'true');
  await assert.rejects(push(), /子模块/);
  for (const mode of ['only', 'on-demand']) {
    run('config', 'push.recurseSubmodules', mode);
    await assert.rejects(push(), /子模块/);
  }
  assert.equal(repo.push.mock.callCount(), 0);
  run('config', 'push.recurseSubmodules', 'check');
  await assert.rejects(push(), /推送失败/);
  assert.equal(repo.push.mock.callCount(), 1);
  assert.equal(target.run('rev-parse', 'main'), base);
  run('config', 'push.recurseSubmodules', 'no');
  await push();
  assert.equal(target.run('rev-parse', 'main'), next);
  assert.equal(child.run('rev-parse', 'main'), first);
  run('config', '--unset', 'submodule.recurse');
  run('config', 'submodule.recurse', 'true');
  await assert.rejects(push(), /子模块/);
  assert.equal(repo.push.mock.callCount(), 2);
});

test('确认后新增暂存项和未暂存编辑不进入提交，期间新输入的草稿保留', async t => {
  const { run, write, commit, git, repo, ctx, commands } = workflow(t);
  write('a', 'base');
  commit('base');
  write('a', 'approved');
  run('add', 'a');
  write('a', 'unstaged');
  repo.inputBox.value = 'approved';
  const raw = git.raw.bind(git);
  git.raw = (args, options) => {
    if (args.includes('commit')) {
      assert.ok(args.includes('user.useConfigOnly=true'));
      write('extra', 'concurrent');
      run('add', 'extra');
      repo.inputBox.value = 'new draft';
    }
    return raw(args, options);
  };
  await commands.submit(ctx, false);
  assert.equal(run('show', 'HEAD:a'), 'approved');
  assert.equal(run('diff', '--cached', '--name-only'), 'extra');
  assert.match(run('diff', '--', 'a'), /unstaged/);
  assert.equal(repo.inputBox.value, 'new draft');
  assert.equal(repo.status.mock.callCount(), 1);
  git.raw = raw;
  await commands.commit(ctx, await staged(git), 'auto', false, () => {});
  assert.equal(run('show', 'HEAD:extra'), 'concurrent');
  assert.equal(run('log', '-1', '--format=%s'), 'auto');
  assert.equal(repo.inputBox.value, '');
});

test('提交后钩子切换分支时报告本地状态异常并停止推送', async t => {
  const { run, write, commit, repo, ctx, commands } = workflow(t);
  write('a', 'base');
  commit('base');
  run('branch', 'other');
  write('a', 'approved');
  run('add', 'a');
  repo.inputBox.value = 'draft';
  chmodSync(write('.git/hooks/post-commit', '#!/bin/sh\ngit symbolic-ref HEAD refs/heads/other\n'), 0o755);
  await assert.rejects(commands.submit(ctx, true), /提交后的分支状态异常/);
  assert.equal(run('show', 'main:a'), 'approved');
  assert.equal(run('show', 'other:a'), 'base');
  assert.equal(repo.inputBox.value, 'draft');
  assert.equal(repo.push.mock.callCount(), 0);
});

test('签名失败时保留草稿和暂存项，不继续推送', async t => {
  const { run, write, git, repo, ctx, commands } = workflow(t, { enableCommitSigning: true });
  write('a', 'content');
  run('add', 'a');
  repo.inputBox.value = 'draft';
  const raw = git.raw.bind(git);
  let sign;
  git.raw = (args, options) => {
    if (!args.includes('commit')) return raw(args, options);
    sign = args.includes('--gpg-sign');
    throw new Error('simulated signing failure');
  };
  await assert.rejects(commands.submit(ctx, true), /签名/);
  assert.equal(sign, true);
  assert.equal(repo.inputBox.value, 'draft');
  assert.equal(run('show', ':a'), 'content');
  assert.equal(await git.head(), '');
  assert.equal(repo.push.mock.callCount(), 0);
});

for (const second of ['跳过此组', undefined, '提交此组']) {
  test(`拆分后保留草稿过期检查（第二组${second ?? '取消'}）`, async t => {
    const { run, write, git, repo, ctx, commands, window } = workflow(t);
    write('a', 'a');
    write('b', 'b');
    run('add', '-A');
    const snapshot = await staged(git);
    commands.apply(ctx, snapshot, 'a + b');
    window.showInformationMessage = (title, _, action) => title.includes('第 2/') ? second : action;
    const split = commands.split(ctx, snapshot, [{ message: 'a', files: [0] }, { message: 'b', files: [1] }], () => {});
    if (second) await split;
    else await assert.rejects(split, Cancelled);
    if (second === '提交此组') {
      write('c', 'next');
      run('add', 'c');
    }
    const head = run('rev-parse', 'HEAD');
    window.showWarningMessage = t.mock.fn();
    await commands.submit(ctx, false);
    assert.match(window.showWarningMessage.mock.calls[0].arguments[0], /生成草稿后/);
    assert.equal(repo.inputBox.value, 'a + b');
    assert.equal(run('rev-parse', 'HEAD'), head);
  });
}
