const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');

// Each plugin installs its own build dependencies.
const semver = createRequire(path.resolve('package.json'))('semver');

// Build tools may empty nested directories before writing new files.
function checkOutputTree(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Linked build output: ${child}`);
    if (entry.isDirectory()) checkOutputTree(child);
  }
}

function buildOutputs(root) {
  const outputs = [];
  for (const name of ['out', 'dist']) {
    const dir = path.join(root, name);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory() || fs.realpathSync(dir) !== dir) {
      throw new Error(`Unsafe build directory: ${dir}`);
    }
    checkOutputTree(dir);
    outputs.push(dir);
  }
  return outputs;
}

function obsoleteFiles(root, name, version) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = entry.name;
    if (file.endsWith('.tsbuildinfo')) {
      files.push(path.join(root, file));
      continue;
    }
    if (!file.startsWith(name + '-') || !file.endsWith('.vsix')) continue;
    const other = file.slice(name.length + 1, -'.vsix'.length);
    if (semver.valid(other) !== other) continue;
    const order = semver.compare(other, version);
    if (order > 0) {
      throw new Error(`Found a newer package (${file}). Verify the latest version before cleaning.`);
    }
    if (order < 0) files.push(path.join(root, file));
  }
  return files;
}

function verifyVsix(directory, buildAndTest) {
  const root = fs.realpathSync(directory);
  const readManifest = () => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const { name, version, publisher } = readManifest();
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name) ||
      typeof version !== 'string' || semver.valid(version) !== version) {
    throw new Error('Invalid extension name or version');
  }
  const target = path.join(root, `${name}-${version}.vsix`);
  // Stage on the same volume so a failed rebuild cannot replace a working VSIX.
  const candidate = path.join(root, `.${name}-${randomUUID()}.vsix`);
  buildOutputs(root);
  try {
    buildAndTest(candidate);
    const current = readManifest();
    if (current.name !== name || current.version !== version || current.publisher !== publisher) {
      throw new Error('Extension identity or version changed during verification');
    }
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || !stat.size) throw new Error('Invalid VSIX output');
    const outputs = buildOutputs(root);
    const files = obsoleteFiles(root, name, version);
    const previous = fs.lstatSync(target, { throwIfNoEntry: false });
    if (previous && !previous.isFile()) throw new Error(`Unsafe VSIX destination: ${target}`);
    fs.renameSync(candidate, target);
    for (const file of files) fs.unlinkSync(file);
    for (const dir of outputs) fs.rmSync(dir, { recursive: true, maxRetries: 3 });
    console.log(`Verified ${path.basename(target)}. Removed ${files.length} obsolete files and ${outputs.length} build directories.`);
  } finally {
    fs.rmSync(candidate, { force: true });
  }
}

if (require.main === module) {
  const root = fs.realpathSync(process.cwd());
  if (path.dirname(root) !== fs.realpathSync(path.join(__dirname, '..'))) {
    throw new Error('Run the verification script from a plugin directory.');
  }
  verifyVsix(root, candidate => {
    const options = { stdio: 'inherit', windowsHide: true };
    const args = ['run', 'package', '--', '--out', path.basename(candidate)];
    execFileSync(process.execPath, [process.env.npm_execpath, ...args], options);
    execFileSync(process.execPath, ['scripts/test-host.cjs', '--installed', candidate], options);
  });
}

module.exports = { verifyVsix };
