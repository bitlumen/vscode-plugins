// Run the same smoke checks in a development host or from a locally installed VSIX.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { fixture } = require('../test/repository.cjs');
const pkg = require('../package.json');

function codePath() {
  const candidates = [process.env.GITLUME_CODE];
  if (process.platform === 'win32') {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
      path.join(process.env.ProgramFiles, 'Microsoft VS Code', 'Code.exe'));
  } else candidates.push('/usr/share/code/code', '/Applications/Visual Studio Code.app/Contents/MacOS/Electron');
  const result = candidates.find(name => name && fs.existsSync(name));
  if (!result) throw new Error('Set GITLUME_CODE to the desktop VS Code executable.');
  return result;
}
const code = codePath();
const root = fs.realpathSync(os.tmpdir());
const folder = fs.mkdtempSync(path.join(root, 'gitlume-host-'));
const clean = [];
const installed = process.argv.includes('--installed');
const env = { ...process.env, GIT_CONFIG_COUNT: '0' };
delete env.ELECTRON_RUN_AS_NODE;
delete env.VSCODE_IPC_HOOK_CLI;
delete env.VSCODE_DEV;
const data = path.join(folder, 'data');
const common = ['--user-data-dir=' + data, '--extensions-dir=' + path.join(folder, 'extensions'),
  '--disable-telemetry', '--disable-updates'];
const exe = (args, cli) => {
  const run = spawnSync(code, args, {
    windowsHide: true, env: cli ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
    encoding: 'utf8', timeout: 90000,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) {
    console.error([run.stdout, run.stderr].join('\n').split(/\r?\n/).filter(line =>
      /gitlume|extension test|AssertionError|Timeout waiting/i.test(line)).slice(-15).join('\n'));
    throw new Error('VS Code exited with ' + run.status);
  }
};

try {
  const template = { after: fn => clean.push(fn) };
  const repo = fixture(template);
  const second = fixture(template);
  second.write('src/view.ts', 'const other = true;\n');
  second.commit('test: second repository');
  second.run('checkout','-q','-b','second-worktree');
  const workspace = path.join(folder, 'multi.code-workspace');
  fs.writeFileSync(workspace, JSON.stringify({ folders: [{ path:repo.root }, { path:second.root }] }));
  repo.write('src/旧 [a].ts', 'const item = 1;\n');
  repo.commit('feat: add sample file');
  env.GITLUME_ORIGIN = repo.run('rev-parse', 'HEAD');
  repo.run('mv', 'src/旧 [a].ts', 'src/view.ts');
  repo.commit('refactor: rename sample');
  repo.write('src/view.ts', 'const item = 1;\nconst changed = 2;\n');
  repo.run('add', 'src/view.ts');
  repo.write('src/view.ts', 'const item = 1;\nconst changed = 2;\nconst pending = 3;\n');
  fs.mkdirSync(path.join(data, 'User'), {recursive:true});
  fs.writeFileSync(path.join(data, 'User/settings.json'), JSON.stringify({
    'git.autofetch':false, 'extensions.autoCheckUpdates':false, 'extensions.autoUpdate':false,
    'workbench.startupEditor':'none', 'window.restoreWindows':'none', 'editor.hover.enabled':true,
    'gitlume.ai.localOnly':true,
    'gitlume.ai.profiles':[{name:'test',baseUrl:'http://127.0.0.1:9/v1',model:'mock'}],
  }));
  let development = path.resolve('.');
  if(installed) {
    const base = path.dirname(code);
    const candidates = [base, path.resolve(base,'../Resources'), ...fs.readdirSync(base).map(child=>path.join(base,child))];
    const cli = candidates.flatMap(dir => ['resources/app/out/cli.js','app/out/cli.js'].map(script=>path.join(dir,script))).find(f=>fs.existsSync(f));
    if (!cli) throw new Error('Cannot locate the VS Code CLI.');
    const vsix = process.argv[3] ?? path.resolve(pkg.name + '-' + pkg.version + '.vsix');
    exe([cli, ...common, '--install-extension', vsix], true);
    development = path.join(folder, 'runner');
    fs.mkdirSync(development);
    fs.writeFileSync(path.join(development,'package.json'),JSON.stringify({
      name:'runner', publisher:'local', version:'0.0.1', engines:{vscode:'^1.95.0'},
    }));
    env.GITLUME_INSTALLED_TEST = '1';
  }
  env.GITLUME_REPORT = path.join(folder, 'report.txt');
  exe([...common, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window',
    '--extensionDevelopmentPath=' + development, '--extensionTestsPath=' + path.resolve('test/host.js'), workspace]);
  if(!fs.readFileSync(env.GITLUME_REPORT,'utf8').includes('PASS')) throw new Error('Host did not finish.');
  if(repo.run('rev-list','--count','HEAD')!=='2')throw new Error('Unexpected commit in review-only smoke test');
  if(second.run('status','--porcelain') || second.run('rev-list','--count','HEAD')!=='1') throw new Error('Unexpected change in second repository');
} finally {
  if (fs.existsSync(env.GITLUME_REPORT ?? '')) console.log(fs.readFileSync(env.GITLUME_REPORT,'utf8'));
  for (const fn of clean) fn();
  if (path.dirname(fs.realpathSync(folder)) === root && path.basename(folder).startsWith('gitlume-host-')) {
    fs.rmSync(folder, {recursive:true, force:true, maxRetries:6, retryDelay:200});
  }
}
