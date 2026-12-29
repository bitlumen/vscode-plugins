// Launch VS Code with a disposable profile, extensions directory and fixture workspace.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const pkg = require('../package.json');

function findCode() {
  const defaults = process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA, 'Programs/Microsoft VS Code/Code.exe'),
       path.join(process.env.ProgramFiles, 'Microsoft VS Code/Code.exe')]
    : ['/usr/share/code/code', '/Applications/Visual Studio Code.app/Contents/MacOS/Electron'];
  const code = [process.env.EDITLUME_CODE, ...defaults].find(p => p && fs.existsSync(p));
  if (!code) throw new Error('Set EDITLUME_CODE to the desktop VS Code executable.');
  return path.resolve(code);
}

function findCli(exe) {
  const base = path.dirname(exe);
  const dirs = [base, path.resolve(base, '../Resources'), ...fs.readdirSync(base).map(dir => path.join(base, dir))];
  const cli = dirs.flatMap(dir => ['resources/app/out/cli.js', 'app/out/cli.js'].map(p => path.join(dir, p)))
    .find(p => fs.existsSync(p));
  if (!cli) throw new Error('Cannot locate the VS Code CLI.');
  return cli;
}

const code = findCode();
const installed = process.argv.includes('--installed');
const root = path.resolve(__dirname, '..');
const tmp = fs.realpathSync(os.tmpdir());
const folder = fs.mkdtempSync(path.join(tmp, 'editlume-host-'));
const data = path.join(folder, 'data');
const workspace = path.join(folder, 'workspace');
const report = path.join(folder, 'report.txt');
const env = { ...process.env, EDITLUME_REPORT: report, EDITLUME_INSTALLED: installed ? '1' : '0' };
delete env.ELECTRON_RUN_AS_NODE;
delete env.VSCODE_IPC_HOOK_CLI;
delete env.VSCODE_DEV;
const common = ['--user-data-dir=' + data, '--extensions-dir=' + path.join(folder, 'extensions'),
  '--disable-telemetry', '--disable-updates'];

function run(args, cli = false) {
  const result = spawnSync(code, args, {
    windowsHide: true, encoding: 'utf8', timeout: 90_000,
    env: cli ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error([result.stdout, result.stderr].join('\n').split(/\r?\n/)
      .filter(line => /editlume|extension test|AssertionError|Timeout waiting/i.test(line)).slice(-15).join('\n'));
    throw new Error('VS Code exited with ' + result.status);
  }
}

try {
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.join(workspace, '.vscode'));
  fs.writeFileSync(path.join(workspace, '.vscode/settings.json'), JSON.stringify({
    'editlume.completion.model': 'workspace-override', 'editlume.nextEdit.model': 'workspace-override',
    'editlume.completion.baseUrl': 'http://127.0.0.1:9/other'
  }));
  fs.writeFileSync(path.join(workspace, 'sample.txt'), 'const count = 1;\nprint(count);\nconst total = ');
  fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=fixture');
  fs.mkdirSync(path.join(data, 'User'), { recursive: true });
  fs.writeFileSync(path.join(data, 'User/settings.json'), JSON.stringify({
    'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false,
    'git.enabled': false, 'workbench.startupEditor': 'none', 'window.restoreWindows': 'none',
    'editor.inlineSuggest.enabled': true, 'editor.quickSuggestions': false,
    'editlume.completion.auto': false, 'editlume.nextEdit.auto': false, 'editlume.nextEdit.stream': false,
    'editlume.completion.model': 'mock-inline', 'editlume.completion.protocol': 'chat',
    'editlume.nextEdit.model': 'mock-edit', 'editlume.nextEdit.protocol': 'responses'
  }));
  let development = root;
  if (installed) {
    const vsix = process.argv[3] ?? path.join(root, `${pkg.name}-${pkg.version}.vsix`);
    run([findCli(code), ...common, '--install-extension', vsix], true);
    // Extension tests require a development path. Keep it distinct from the installed code.
    development = path.join(folder, 'runner');
    fs.mkdirSync(development);
    fs.writeFileSync(path.join(development, 'package.json'), JSON.stringify({
      name: 'runner', publisher: 'local', version: '0.0.1', engines: pkg.engines
    }));
  }
  run([...common, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window',
    '--disable-extension=github.copilot', '--disable-extension=github.copilot-chat',
    '--extensionDevelopmentPath=' + development, '--extensionTestsPath=' + path.join(root, 'test/host.js'), workspace]);
  if (!fs.existsSync(report) || !fs.readFileSync(report, 'utf8').endsWith('PASS\n')) {
    throw new Error('Extension host did not finish the tests.');
  }
} finally {
  if (fs.existsSync(report)) console.log(fs.readFileSync(report, 'utf8'));
  if (fs.realpathSync(folder) === folder && path.dirname(folder) === tmp && path.basename(folder).startsWith('editlume-host-')) {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  }
}
