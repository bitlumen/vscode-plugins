const vscode = require('vscode');
const assert = require('node:assert/strict');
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
    for (const key of ['ai.prompt', 'ai.template']) {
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
    await command('toggleFileBlame');
    async function hovers(line) {
      const values = await vscode.commands.executeCommand('vscode.executeHoverProvider',file,new vscode.Position(line,2));
      return values.flatMap(v=>v.contents).map(c=>c.value || c).join(' ').replaceAll('&nbsp;', ' ');
    }
    await waitFor(async()=> (await hovers(0)).includes('feat: add sample file'), 'original attribution');
    assert.match(await hovers(0), /gitlume\.blameLink/);
    await editor.edit(edit=>edit.insert(new vscode.Position(0,0),'// unsaved\n'));
    await waitFor(async()=> (await hovers(0)).includes('尚未提交'), 'new line attribution');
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
    report('PASS');
  } catch (e) {
    report(e.stack);
    throw e;
  }
};
