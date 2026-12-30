const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { buffer } = require('node:stream/consumers');
const { crc32 } = require('node:zlib');
const { marketplaceName } = require('./plugin-identity.cjs');

// Each plugin installs its own build dependencies.
const pluginRequire = createRequire(path.resolve('package.json'));
const semver = pluginRequire('semver');
const { openPromise } = pluginRequire('yauzl');

// A matching filename alone does not establish ownership. Read only the manifest,
// never extract the archive, and fail before replacing or pruning anything.
async function checkIdentity(file, publisher, name, version) {
  try {
    const zip = await openPromise(file);
    let found = false;
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName.toLowerCase() !== 'extension/package.json') continue;
      if (found || entry.uncompressedSize > 1024 * 1024) throw new Error('Invalid manifest');
      const data = await buffer(await zip.openReadStreamPromise(entry));
      if (crc32(data) !== entry.crc32) throw new Error('Damaged manifest');
      const manifest = JSON.parse(data.toString('utf8'));
      if (manifest.publisher !== publisher || manifest.name !== name || manifest.version !== version) {
        throw new Error('Manifest does not match filename or publisher');
      }
      found = true;
    }
    if (!found) throw new Error('Missing manifest');
  } catch (cause) {
    throw new Error(`Cannot verify VSIX identity: ${path.basename(file)}`, { cause });
  }
}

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

async function obsoleteFiles(root, { publisher, name, version }, checkPackage) {
  const files = [];
  // The original GitLume packages used the directory name. Try the longer
  // current name first because both filenames start with "gitlume-".
  const names = [name];
  const plugin = path.basename(root);
  if (publisher === 'bitlumen' && plugin !== name && marketplaceName(plugin) === name) names.push(plugin);
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = entry.name;
    if (file.endsWith('.tsbuildinfo')) {
      files.push(path.join(root, file));
      continue;
    }
    if (!file.endsWith('.vsix')) continue;
    const packageName = names.find(id => file.startsWith(id + '-'));
    if (!packageName) continue;
    const other = file.slice(packageName.length + 1, -'.vsix'.length);
    if (semver.valid(other) !== other) continue;
    const order = semver.compare(other, version);
    if (order > 0) {
      throw new Error(`Found a newer package (${file}). Verify the latest version before cleaning.`);
    }
    if (order < 0 || packageName !== name) {
      const candidate = path.join(root, file);
      await checkPackage(candidate, packageName, other);
      files.push(candidate);
    }
  }
  return files;
}

async function verifyVsix(directory, buildAndTest) {
  const root = fs.realpathSync(directory);
  const readManifest = () => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const { name, version, publisher } = readManifest();
  if (typeof publisher !== 'string' || !publisher.trim() ||
      typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name) ||
      typeof version !== 'string' || semver.valid(version) !== version) {
    throw new Error('Invalid extension publisher, name or version');
  }
  const target = path.join(root, `${name}-${version}.vsix`);
  // Stage on the same volume so a failed rebuild cannot replace a working VSIX.
  const candidate = path.join(root, `.${name}-${randomUUID()}.vsix`);
  buildOutputs(root);
  try {
    await buildAndTest(candidate);
    const checked = new Map();
    const checkPackage = async (file, expectedName, expectedVersion) => {
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile()) throw new Error(`Unsafe VSIX path: ${file}`);
      await checkIdentity(file, publisher, expectedName, expectedVersion);
      checked.set(file, stat);
    };
    await checkPackage(candidate, name, version);
    const files = await obsoleteFiles(root, { publisher, name, version }, checkPackage);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) await checkPackage(target, name, version);
    const current = readManifest();
    if (current.name !== name || current.version !== version || current.publisher !== publisher) {
      throw new Error('Extension identity or version changed during verification');
    }
    const outputs = buildOutputs(root);
    // Reject replacements made while other archives were being read asynchronously.
    for (const [file, before] of checked) {
      const now = fs.lstatSync(file, { bigint: true });
      if (!now.isFile() || now.ino !== before.ino || now.ctimeNs !== before.ctimeNs ||
          now.mtimeNs !== before.mtimeNs || now.size !== before.size) {
        throw new Error(`Package changed during verification: ${file}`);
      }
    }
    if (checked.has(target)) fs.renameSync(candidate, target);
    else fs.copyFileSync(candidate, target, fs.constants.COPYFILE_EXCL);
    for (const file of files) fs.unlinkSync(file);
    for (const dir of outputs) fs.rmSync(dir, { recursive: true, maxRetries: 3 });
    console.log(`Verified ${path.basename(target)}. Removed ${files.length} obsolete files and ${outputs.length} build directories.`);
    return target;
  } finally {
    fs.rmSync(candidate, { force: true });
  }
}

function pluginRoot() {
  const root = fs.realpathSync(process.cwd());
  if (path.dirname(root) !== fs.realpathSync(path.join(__dirname, '..'))) {
    throw new Error('Run the verification script from a plugin directory.');
  }
  return root;
}

async function verifyPlugin(root, { runTests = false, run = execFileSync, env = process.env } = {}) {
  // Windows environment names are case-insensitive, unlike plain object keys.
  const buildEnv = { ...env };
  for (const key of Object.keys(buildEnv)) {
    if (/^(VSCE_PAT|ACTIONS_ID_TOKEN_REQUEST_TOKEN|AZURE_CLIENT_SECRET|AZURE_CLIENT_CERTIFICATE_PASSWORD)$/i.test(key)) {
      delete buildEnv[key];
    }
  }
  const options = { cwd: root, env: buildEnv, stdio: 'inherit', windowsHide: true };
  let built;
  const target = await verifyVsix(root, candidate => {
    if (runTests) run(process.execPath, [process.env.npm_execpath, 'test'], options);
    const args = ['run', 'package', '--', '--out', path.basename(candidate)];
    run(process.execPath, [process.env.npm_execpath, ...args], options);
    if (!fs.lstatSync(candidate).isFile()) throw new Error(`Unsafe VSIX path: ${candidate}`);
    built = fs.readFileSync(candidate);
    run(process.execPath, ['scripts/test-host.cjs', '--installed', candidate], options);
    if (!built.equals(fs.readFileSync(candidate))) throw new Error('VSIX changed during installation tests');
  });
  return { target, bytes: built };
}

if (require.main === module) {
  verifyPlugin(pluginRoot()).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { pluginRoot, verifyPlugin, verifyVsix };
