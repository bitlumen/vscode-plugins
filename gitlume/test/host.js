const vscode = require('vscode');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const report = text => fs.appendFileSync(process.env.GITLUME_REPORT, text + '\n');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const command = (name, ...args) => vscode.commands.executeCommand('gitlume.' + name, ...args);
const tabs = () => vscode.window.tabGroups.all.flatMap(group=>group.tabs);
async function waitFor(probe,label) {
  for(let n=0;n<100;n++) {
    const result = await probe();
    if(result) return result;
    await delay(100);
  }
  throw new Error('Timeout waiting for ' + label);
}

// Hold each response until the editor or input changes have actually happened.
async function checkDrafts(repo, other) {
  const rootUri = repo.rootUri;
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => requests.push({ req, res, body }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const update = (key, value) => vscode.workspace.getConfiguration('gitlume.ai')
    .update(key, value, vscode.ConfigurationTarget.Global);
  const preview = () => tabs().find(tab => tab.label.includes('发送前预览'));
  async function start(name = 'generateMessage') {
    const index = requests.length;
    const pending = command(name, { rootUri });
    const { req, res, body } = await waitFor(() => requests[index], name + ' request');
    assert.equal(preview(), undefined);
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, undefined);
    const data = JSON.parse(body);
    assert.equal(data.model, 'mock');
    assert.match(data.messages[1].content, /const changed = 2/);
    assert.match(data.messages[1].content, /sample documentation/);
    assert.doesNotMatch(data.messages[1].content, /const pending|const other/);
    return async content => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      await pending;
      assert.equal(other.inputBox.value, 'second draft');
    };
  }
  try {
    const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
    await update('profiles', [{ name:'test', baseUrl, model:'mock' }]);
    await update('previewBeforeGenerate', false);
    const sample = vscode.Uri.joinPath(rootUri, 'sample.md');
    fs.writeFileSync(sample.fsPath, 'sample documentation\n', { flag:'wx' });
    await repo.add([sample.fsPath]);
    await waitFor(() => repo.state.indexChanges.length === 2, 'two staged files');
    repo.inputBox.value = '';
    const show = target => vscode.window.showTextDocument(vscode.Uri.joinPath(target.rootUri, 'src/view.ts'));
    await show(other);
    const first = await start();
    await show(repo);
    await show(other);
    await first('feat: sample draft');
    assert.equal(repo.inputBox.value, 'feat: sample draft');
    assert.equal(vscode.window.activeTextEditor.document.uri.toString(), vscode.Uri.joinPath(other.rootUri, 'src/view.ts').toString());
    const regenerate = await start('regenerateMessage');
    await regenerate('feat: revised draft');
    assert.equal(repo.inputBox.value, 'feat: revised draft');
    report('One-click generation and regeneration update only the original repository across editor changes');

    const edited = await start();
    repo.inputBox.value = 'edited while generating';
    await edited('feat: stale draft');
    assert.equal(repo.inputBox.value, 'edited while generating');
    repo.inputBox.value = '';
    const stale = await start();
    await update('language', 'Deutsch');
    await stale('feat: outdated language');
    assert.equal(repo.inputBox.value, '');
    const restaged = await start();
    fs.appendFileSync(sample.fsPath, 'new staged content\n');
    await repo.add([sample.fsPath]);
    await restaged('feat: outdated snapshot');
    assert.equal(repo.inputBox.value, '');
    assert.equal(requests.length, 5);
    report('Changes to manual input, language or staged content prevent stale responses from being applied');

    await update('exclude', ['**']);
    await command('generateMessage', { rootUri });
    assert.equal(requests.length, 5);
    assert.equal(repo.inputBox.value, '');
    await update('exclude', undefined);
    report('One-click generation sends no request if all changes are excluded');

    for (const key of ['enableAutoCommit', 'enableAutoPush', 'enableSplit']) await update(key, true);
    for (const name of ['aiCommit', 'aiCommitAndPush', 'splitCommit', 'generateMessage']) {
      if (name === 'generateMessage') await update('previewBeforeGenerate', undefined);
      const pending = command(name, { rootUri });
      await vscode.window.tabGroups.close(await waitFor(preview, name + ' preview'));
      await pending;
      // Closing a preview restores the previous editor asynchronously. Start the next
      // command after that focus change, so it isn't a switch during the new review.
      await waitFor(() => !preview() && vscode.window.activeTextEditor?.document.uri.toString() ===
        vscode.Uri.joinPath(other.rootUri, 'src/view.ts').toString(), name + ' editor restored');
      assert.equal(requests.length, 5);
    }
    report('Automation and split always require review, resetting the setting restores draft review');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

exports.run = async function() {
  try {
    const root = vscode.workspace.workspaceFolders[0].uri;
    const secondRoot = vscode.workspace.workspaceFolders[1].uri;
    const extension = vscode.extensions.getExtension('bitlumen.gitlume-scm');
    assert.ok(extension);
    assert.equal(extension.packageJSON.displayName, 'GitLume SCM');
    if (process.env.GITLUME_INSTALLED_TEST) {
      assert.ok(path.dirname(extension.extensionPath).endsWith('extensions'));
      assert.equal(extension.packageJSON.version, require('../package.json').version);
      assert.equal(extension.packageJSON.icon, 'images/icon.png');
      assert.deepEqual(fs.readFileSync(path.join(extension.extensionPath, extension.packageJSON.icon)),
        fs.readFileSync(path.resolve(__dirname, '../../branding/marketplace/gitlume/icon.png')));
      assert.equal(extension.packageJSON.license, 'SEE LICENSE IN dist/LICENSE.txt');
      assert.deepEqual(fs.readFileSync(path.join(extension.extensionPath, 'dist/LICENSE.txt')),
        fs.readFileSync(path.resolve(__dirname, '../../LICENSE')));
      report('Loaded packaged extension');
    }
    await extension.activate();
    for (const key of ['ai.language', 'ai.customLanguage', 'ai.prompt', 'ai.template', 'ai.previewBeforeGenerate']) {
      assert.equal(vscode.workspace.getConfiguration('gitlume').inspect(key).defaultValue,
        extension.packageJSON.contributes.configuration.properties['gitlume.' + key].default);
    }
    const commands = await vscode.commands.getCommands(true);
    for(const entry of extension.packageJSON.contributes.commands) assert.ok(commands.includes(entry.command),entry.command);
    report('VS Code ' + vscode.version + ', registered commands: ' + extension.packageJSON.contributes.commands.length);
    const git = (await vscode.extensions.getExtension('vscode.git').activate()).getAPI(1);
    const repo = await waitFor(()=>git.getRepository(root)?.state.indexChanges.length === 1 && git.getRepository(root),'Git repository');
    const other = await waitFor(()=>git.getRepository(secondRoot)?.state.HEAD?.name === 'second-worktree' && git.getRepository(secondRoot),'second repository');
    await command('showRepository',{rootUri:secondRoot});
    await waitFor(()=>vscode.workspace.textDocuments.some(doc=>doc.uri.scheme==='output' && doc.getText().includes('second-worktree')),'second repo overview');
    await command('showRepository',{rootUri:root});
    await waitFor(()=>vscode.workspace.textDocuments.some(doc=>doc.uri.scheme==='output' && doc.getText().includes('已暂存  1 项')),'overview');
    for (const rootUri of [secondRoot, root, secondRoot]) {
      await command('openGraph', { rootUri });
      const label = 'Git Graph · ' + path.basename(rootUri.fsPath);
      await waitFor(()=>vscode.window.tabGroups.activeTabGroup.activeTab?.label === label, 'graph for selected repository');
    }
    assert.equal(tabs().filter(tab=>tab.label.startsWith('Git Graph · ')).length, 2);
    report('SCM commands target the selected repository in a multi-root workspace');
    const file = vscode.Uri.joinPath(root,'src/view.ts');
    const doc = await vscode.workspace.openTextDocument(file);
    const editor = await vscode.window.showTextDocument(doc, {preview:false});
    const source = { uri: file, lineNumber: 1 };
    await command('showFileBlame', source);
    async function hovers(line, uri = file) {
      const values = await vscode.commands.executeCommand('vscode.executeHoverProvider',uri,new vscode.Position(line,2));
      return values.flatMap(v=>v.contents).map(c=>c.value || c).join(' ').replaceAll('&nbsp;', ' ');
    }
    await waitFor(async()=> (await hovers(0)).includes('feat: add sample file'), 'original attribution');
    assert.match(await hovers(0), /gitlume\.blameLink/);
    editor.selection = new vscode.Selection(0,0,2,3);
    await command('blameDiff', source);
    const active = () => vscode.window.tabGroups.activeTabGroup.activeTab;
    await waitFor(()=>active()?.input instanceof vscode.TabInputTextDiff, 'line number menu diff');
    assert.ok(active().input.modified.path.includes(process.env.GITLUME_ORIGIN.slice(0,8)));
    await vscode.window.tabGroups.close(active());
    const secondFile = vscode.Uri.joinPath(secondRoot,'src/view.ts');
    await vscode.window.showTextDocument(secondFile, {preview:false});
    assert.doesNotMatch(await hovers(0, secondFile), /gitlume\.blameLink/);
    await vscode.window.showTextDocument(doc, {preview:false});
    await waitFor(async()=> (await hovers(0)).includes('gitlume.blameLink'), 'blame after switching files');
    await vscode.window.showTextDocument(doc, {viewColumn:vscode.ViewColumn.Beside,preview:false});
    await waitFor(()=>vscode.window.visibleTextEditors.filter(e=>e.document === doc).length === 2, 'split editor');
    await command('hideFileBlame', source);
    assert.doesNotMatch(await hovers(0), /gitlume\.blameLink/);
    await command('toggleFileBlame');
    await waitFor(async()=> (await hovers(0)).includes('gitlume.blameLink'), 'blame in split editor');
    await vscode.window.tabGroups.close(active());
    await vscode.window.showTextDocument(doc, {preview:false});
    await waitFor(async()=> (await hovers(0)).includes('gitlume.blameLink'), 'remaining editor');
    await vscode.window.tabGroups.close(active());
    await vscode.window.showTextDocument(file, {preview:false});
    await delay(400);
    assert.doesNotMatch(await hovers(0), /gitlume\.blameLink/);
    await command('showFileBlame', source);
    await waitFor(async()=> (await hovers(0)).includes('gitlume.blameLink'), 'blame after reopening');
    report('Line menu uses the clicked line, file toggles survive tab switches and follow split editors');
    async function follow(text) {
      const links = [...(await hovers(0)).matchAll(/\[([^\]]+)\]\((command:gitlume\.blameLink\?[^)]+)\)/g)];
      const link = links.find(([, label]) => label.includes(text));
      assert.ok(link, text);
      // The editor parses the URI, then decodes the command arguments once more.
      const args = JSON.parse(decodeURIComponent(vscode.Uri.parse(link[2]).query));
      await vscode.commands.executeCommand('gitlume.blameLink', ...args);
    }
    const back = async () => {
      await vscode.window.showTextDocument(file, { preview:false });
      await waitFor(async()=> (await hovers(0)).includes('gitlume.blameLink'), 'restored blame');
    };
    await follow('查看提交');
    await waitFor(()=>active()?.label === 'Git Graph · ' + path.basename(root.fsPath), 'hover commit details');
    await back();
    await follow('查看差异');
    await waitFor(()=>active()?.input instanceof vscode.TabInputTextDiff, 'hover file diff');
    const { original, modified } = active().input;
    assert.equal(modified.scheme, 'gitlume-object');
    assert.ok(modified.path.includes(process.env.GITLUME_ORIGIN.slice(0, 8)));
    assert.ok(modified.path.endsWith('/src/旧 [a].ts'));
    assert.equal((await vscode.workspace.openTextDocument(original)).getText(), '');
    await back();
    await follow('文件历史');
    await waitFor(()=>active()?.label === '历史 · view.ts', 'hover history');
    await back();
    await follow(process.env.GITLUME_ORIGIN.slice(0, 7));
    await waitFor(()=>active()?.label === 'Git Graph · ' + path.basename(root.fsPath), 'hover hash');
    await back();
    report('Hover commands open the matching graph, initial diff at the pre-rename path and file history');
    await vscode.window.activeTextEditor.edit(edit=>edit.insert(new vscode.Position(0,0),'// unsaved\n'));
    await waitFor(async()=> (await hovers(0)).includes('尚未提交'), 'new line attribution');
    assert.doesNotMatch(await hovers(0), /gitlume\.blameLink/);
    assert.match(await hovers(1),/gitlume\.blameLink/);
    report('Editor attribution tracks unsaved text and exposes navigation links');
    await command('toggleFileBlame');
    await vscode.commands.executeCommand('undo');
    await command('showHistory',file);
    await waitFor(()=>tabs().some(tab=>tab.label.includes('历史 · view.ts')), 'file history');
    await command('showHistory',vscode.Uri.joinPath(root,'src'));
    await waitFor(()=>tabs().some(tab=>tab.label.includes('历史 · src')), 'directory history');
    await command('locateInGraph',file);
    await waitFor(()=>tabs().some(tab=>tab.label.includes('Git Graph')), 'graph');
    report('File and directory history and graph tabs opened');
    repo.inputBox.value = 'manual draft';
    const request = command('generateMessage',{rootUri:root});
    const preview = await waitFor(()=>tabs().find(tab=>tab.label.includes('发送前预览')), 'AI review panel');
    await vscode.window.tabGroups.close(preview);
    await request;
    assert.equal(repo.inputBox.value,'manual draft');
    report('Cancelled AI preview retained manual input');
    other.inputBox.value='second draft';
    const switched = command('generateMessage',{rootUri:root});
    await waitFor(()=>tabs().some(tab=>tab.label.includes('发送前预览')), 'second AI review');
    await vscode.window.showTextDocument(vscode.Uri.joinPath(secondRoot,'src/view.ts'));
    await waitFor(()=>!tabs().some(tab=>tab.label.includes('发送前预览')), 'cancellation on repository switch');
    await switched;
    assert.equal(repo.inputBox.value,'manual draft');
    assert.equal(other.inputBox.value,'second draft');
    report('Same-name file in another worktree cancels pending review without overwriting either draft');
    await checkDrafts(repo, other);
    report('PASS');
  } catch (e) {
    report(e.stack);
    throw e;
  }
};
