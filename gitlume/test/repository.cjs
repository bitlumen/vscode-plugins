const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Git } = require('../out/git/client');

function fixture(t) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'gitlume-test-'));
  t.after(() => {
    if (path.dirname(fs.realpathSync(root)) !== tmp || !path.basename(root).startsWith('gitlume-test-')) {
      throw new Error('Unexpected fixture location');
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  function run(...args) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trimEnd();
  }
  run('init', '--quiet', '--initial-branch=main');
  run('config', 'user.email', 'tester@example.invalid');
  run('config', 'user.name', '测试用户');
  run('config', 'commit.gpgsign', 'false');
  run('config', 'tag.gpgsign', 'false');
  run('config', 'core.autocrlf', 'false');
  run('config', 'core.hooksPath', '.git/hooks');
  function write(name, contents) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  }
  function commit(message) {
    run('add', '-A');
    run('commit', '-q', '-m', message);
    return run('rev-parse', 'HEAD');
  }
  return { root, git: new Git(root), run, write, commit };
}

module.exports = { fixture };
