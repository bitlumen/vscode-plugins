const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');

const report = message => fs.appendFileSync(process.env.EDITLUME_REPORT, message + '\n');
const command = name => vscode.commands.executeCommand(name);
const next = name => command('editlume.nextEdit.' + name);
const oldText = 'print(count);';
const newText = 'print(amount);';

async function waitFor(check, label) {
  for (let i = 0; i < 100; i++) {
    const result = await check();
    if (result) return result;
    await delay(60);
  }
  throw new Error('Timeout waiting for ' + label);
}

async function setAuto(role, value) {
  const key = role + '.auto';
  await vscode.workspace.getConfiguration('editlume').update(key, value, vscode.ConfigurationTarget.Global);
  await waitFor(() => vscode.workspace.getConfiguration('editlume').get(key) === value, key + ' settings change');
}

function mockService(calls) {
  return http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ url: req.url, body: JSON.parse(body), auth: !!req.headers.authorization });
    if (req.url === '/v1/chat/completions') {
      res.setHeader('Content-Type', 'text/event-stream');
      const delta = { choices: [{ delta: { content: '42;' }, finish_reason: 'stop' }] };
      res.end('data: ' + JSON.stringify(delta) + '\n\ndata: [DONE]\n\n');
    } else if (req.url === '/other/v1/responses') {
      const text = JSON.stringify({ edit: { candidateId: 'c1', oldText, newText } });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
      }));
    } else {
      res.writeHead(404).end();
    }
  });
}

async function testEditing(root, calls) {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, 'sample.txt'));
  const end = doc.lineAt(2).range.end;
  const editor = await vscode.window.showTextDocument(doc, { preview: false, selection: new vscode.Range(end, end) });
  async function focusForTyping(label) {
    // An active editor group can still be in a background window.
    if (!vscode.window.state.focused && (await vscode.commands.getCommands(true)).includes('workbench.action.focusWindow')) {
      await command('workbench.action.focusWindow');
    }
    await command('workbench.action.focusActiveEditorGroup');
    await waitFor(() => vscode.window.state.focused && vscode.window.activeTextEditor === editor &&
      editor.selection.isEmpty && editor.selection.active.isEqual(doc.lineAt(2).range.end), label);
  }

  await focusForTyping('active sample editor and insertion point');
  // The editor can cancel the first inline invocation while it finishes opening.
  // Retry only before the loopback server sees a request, never after a response.
  await command('editlume.completion.trigger');
  if (!calls.length) await delay(500);
  if (!calls.length) await command('editlume.completion.trigger');
  await waitFor(() => calls.length, 'inline request');
  assert.equal(calls[0].url, '/v1/chat/completions');
  assert.equal(calls[0].body.model, 'mock-inline');
  assert.equal(calls[0].body.stream, true);
  await waitFor(async () => {
    if (!doc.lineAt(2).text.endsWith('42;')) await command('editor.action.inlineSuggest.commit');
    return doc.lineAt(2).text === 'const total = 42;';
  }, 'native inline acceptance');
  report('Native inline suggestion accepted via Chat Completions SSE');

  await setAuto('completion', true);
  await focusForTyping('cursor after inline acceptance');
  const previous = calls.length;
  await vscode.commands.executeCommand('type', { text: ' // ' });
  await waitFor(() => doc.lineAt(2).text === 'const total = 42; // ', 'typed text in sample editor');
  await waitFor(() => calls.slice(previous).some(call => call.url === '/v1/chat/completions' &&
    JSON.parse(call.body.messages[1].content).prefix.endsWith('42; // ')), 'automatic completion on typing');
  await command('editor.action.inlineSuggest.hide');
  await setAuto('completion', 'false');
  const disabledCount = calls.length;
  await focusForTyping('cursor before typing with invalid auto setting');
  await vscode.commands.executeCommand('type', { text: 'disabled' });
  await waitFor(() => doc.lineAt(2).text.endsWith(' // disabled'), 'typed with invalid auto setting');
  await delay(800);
  assert.equal(calls.length, disabledCount, 'a string must not enable automatic requests');
  await setAuto('completion', false);
  report('Automatic completion requires a boolean true');

  assert.ok(await editor.edit(builder => builder.replace(new vscode.Range(0, 6, 0, 11), 'amount')));
  const before = doc.getText();
  await next('trigger');
  const call = calls.at(-1);
  assert.equal(call.url, '/other/v1/responses');
  assert.equal(call.body.model, 'mock-edit');
  const input = JSON.parse(call.body.input);
  assert.deepEqual(input.recentEdits.at(-1), { oldText: 'count', newText: 'amount' });
  assert.ok(input.candidates.some(item => item.id === 'c1' && item.text.includes(oldText)));
  await next('accept');
  assert.equal(doc.getText(), before, 'accept before jump must be a no-op');
  await next('jump');
  await waitFor(() => editor.selection.active.isEqual(new vscode.Position(1, 0)), 'jump to suggested text');
  await next('preview');
  const preview = await waitFor(() => vscode.window.tabGroups.all.flatMap(group => group.tabs).find(tab =>
    tab.input instanceof vscode.TabInputTextDiff && tab.input.original.scheme === 'editlume-preview'), 'read-only diff');
  for (const [uri, text] of [[preview.input.original, oldText], [preview.input.modified, newText]]) {
    assert.equal((await vscode.workspace.openTextDocument(uri)).getText(), text);
  }
  assert.equal(doc.getText(), before);
  assert.equal(vscode.window.activeTextEditor, editor, 'preview must keep focus in the source editor');
  await next('dismiss');
  await next('accept');
  assert.equal(doc.getText(), before, 'dismissed edit must not apply');
  await vscode.window.tabGroups.close(preview);
  report('Separate Responses model, edit history, jump, diff preview and dismissal verified');

  await next('trigger');
  await next('jump');
  assert.ok(await editor.edit(builder => builder.insert(doc.lineAt(2).range.end, ' ')));
  await next('accept');
  assert.equal(doc.getText(), before + ' ', 'outdated edit must not apply');
  await next('trigger');
  await next('jump');
  await next('accept');
  assert.equal(doc.getText(), before.replace(oldText, newText) + ' ');
  await command('undo');
  await waitFor(() => doc.getText() === before + ' ', 'single-step undo');
  report('Stale edit rejected, confirmed edit applied, single undo restored the source');

  assert.ok(await editor.edit(builder => builder.replace(new vscode.Range(0, 6, 0, 12), 'count')));
  await setAuto('nextEdit', true);
  const manualCount = calls.length;
  assert.ok(await editor.edit(builder => builder.replace(new vscode.Range(0, 6, 0, 11), 'am')));
  assert.ok(await editor.edit(builder => builder.insert(new vscode.Position(0, 8), 'ount')));
  await waitFor(() => calls.length > manualCount, 'automatic next edit');
  assert.equal(calls.at(-1).url, '/other/v1/responses');
  assert.deepEqual(JSON.parse(calls.at(-1).body.input).recentEdits.at(-1), { oldText: 'count', newText: 'amount' });
  await next('dismiss');
  report('Debounced next edit triggered automatically');

  const pending = calls.length;
  assert.ok(await editor.edit(builder => builder.delete(new vscode.Range(0, 6, 0, 12))));
  const jump = new vscode.Position(1, 2);
  editor.selection = new vscode.Selection(jump, jump);
  await waitFor(() => editor.selection.active.isEqual(jump), 'jump during next edit debounce');
  await delay(1100);
  assert.equal(calls.length, pending, 'changing the cursor must cancel a pending prediction');
  await setAuto('nextEdit', false);
  await vscode.workspace.getConfiguration('editlume').update('nextEdit.includeHistory', false, vscode.ConfigurationTarget.Global);
  await waitFor(() => vscode.workspace.getConfiguration('editlume').get('nextEdit.includeHistory') === false, 'history opt-out');
  assert.ok(await editor.edit(builder => builder.replace(new vscode.Range(1, 6, 1, 11), 'updated')));
  await next('trigger');
  assert.equal(calls.length, pending + 1);
  const privateInput = JSON.parse(calls.at(-1).body.input);
  assert.deepEqual(privateInput.recentEdits, []);
  assert.ok(privateInput.candidates.some(item => item.text.includes('print(updated)')));
  assert.ok(!JSON.stringify(privateInput).includes('count'));
  report('Moving the cursor canceled prediction and the history opt-out excluded old text');

  const count = calls.length;
  const sensitive = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, '.env'));
  await vscode.window.showTextDocument(sensitive);
  await command('editlume.completion.trigger');
  await next('trigger');
  await delay(300);
  assert.equal(calls.length, count, 'sensitive files must not be sent');
  assert.ok(calls.every(call => !call.auth));
  report('No .env requests or credentials sent');
}

exports.run = async function () {
  const calls = [];
  const server = mockService(calls);
  try {
    const root = vscode.workspace.workspaceFolders[0].uri;
    assert.equal(path.relative(root.fsPath, path.join(path.dirname(process.env.EDITLUME_REPORT), 'workspace')), '');
    const extension = vscode.extensions.getExtension('bitlumen.editlume-ai');
    assert.ok(extension, 'EditLume must be installed or under development');
    assert.equal(extension.packageJSON.displayName, 'EditLume AI');
    if (process.env.EDITLUME_INSTALLED === '1') {
      assert.equal(path.basename(path.dirname(extension.extensionPath)), 'extensions');
      assert.equal(extension.packageJSON.version, require('../package.json').version);
      assert.equal(extension.packageJSON.icon, 'images/icon.png');
      assert.deepEqual(fs.readFileSync(path.join(extension.extensionPath, extension.packageJSON.icon)),
        fs.readFileSync(path.resolve(__dirname, '../../branding/marketplace/editlume/icon.png')));
      assert.equal(extension.packageJSON.license, 'SEE LICENSE IN dist/LICENSE.txt');
      assert.deepEqual(fs.readFileSync(path.join(extension.extensionPath, 'dist/LICENSE.txt')),
        fs.readFileSync(path.resolve(__dirname, '../../LICENSE')));
      report('Loaded installed VSIX');
    }
    await extension.activate();
    report('VS Code ' + vscode.version);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const settings = vscode.workspace.getConfiguration('editlume');
    await settings.update('completion.baseUrl', base + '/v1', vscode.ConfigurationTarget.Global);
    await settings.update('nextEdit.baseUrl', base + '/other/v1', vscode.ConfigurationTarget.Global);
    await waitFor(() => {
      const active = vscode.workspace.getConfiguration('editlume');
      return active.get('completion.baseUrl') === base + '/v1' && active.get('nextEdit.baseUrl') === base + '/other/v1';
    }, 'user API settings');
    assert.equal(vscode.workspace.getConfiguration('editlume').get('completion.model'), 'mock-inline');
    assert.equal(vscode.workspace.getConfiguration('editlume').get('nextEdit.model'), 'mock-edit');
    report('Verified user configuration takes precedence over workspace overrides');
    await testEditing(root, calls);
    const commands = await vscode.commands.getCommands(true);
    for (const entry of extension.packageJSON.contributes.commands) assert.ok(commands.includes(entry.command), entry.command);
    report(`Registered commands: ${extension.packageJSON.contributes.commands.length}`);
    report('PASS');
  } catch (error) {
    report(error.stack);
    throw error;
  } finally {
    server.close();
    server.closeAllConnections();
  }
};
