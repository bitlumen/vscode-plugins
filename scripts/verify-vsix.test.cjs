const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { verifyVsix } = require('./verify-vsix.cjs');

function fixture(t) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'verify-vsix-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), tmp);
    assert.equal(fs.realpathSync(root), root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = name => path.join(root, name);
  fs.writeFileSync(file('package.json'), JSON.stringify({ name: 'sample-tool', version: '0.10.0' }));
  for (const dir of ['out', 'dist', 'node_modules']) fs.mkdirSync(file(dir));
  for (const name of ['sample-tool-0.9.0.vsix', 'sample-tool-0.10.0-rc.1.vsix', 'sample-tool-0.10.0.vsix',
    'sample-tool-extra-0.1.0.vsix', 'sample-tool-backup.vsix', 'sample-tool-win32-x64-0.8.0.vsix',
    'tsconfig.tsbuildinfo', 'node_modules/dep.tsbuildinfo', 'out/test.js', 'dist/extension.js']) {
    fs.writeFileSync(file(name), 'previous');
  }
  return { root, file };
}

test('replace the verified VSIX and clean only older versions and local build outputs', t => {
  const { root, file } = fixture(t);
  const target = file('sample-tool-0.10.0.vsix');
  verifyVsix(root, candidate => {
    fs.writeFileSync(candidate, 'verified');
    assert.equal(fs.readFileSync(target, 'utf8'), 'previous');
    assert.ok(fs.existsSync(file('out/test.js')));
  });
  assert.equal(fs.readFileSync(target, 'utf8'), 'verified');
  assert.deepEqual(fs.readdirSync(root).sort(), [
    'node_modules', 'package.json', 'sample-tool-0.10.0.vsix', 'sample-tool-backup.vsix',
    'sample-tool-extra-0.1.0.vsix', 'sample-tool-win32-x64-0.8.0.vsix'
  ]);
  assert.ok(fs.existsSync(file('node_modules/dep.tsbuildinfo')));
});

test('failed verification leaves existing packages and build outputs intact', t => {
  const { root, file } = fixture(t);
  const before = fs.readdirSync(root).sort();
  assert.throws(() => verifyVsix(root, candidate => {
    fs.writeFileSync(candidate, 'unverified');
    throw new Error('host failed');
  }), /host failed/);
  assert.throws(() => verifyVsix(root, () => {}), { code: 'ENOENT' });
  assert.deepEqual(fs.readdirSync(root).sort(), before);
  assert.equal(fs.readFileSync(file('sample-tool-0.10.0.vsix'), 'utf8'), 'previous');
});

test('do not prune packages when validating an older checkout', t => {
  const { root, file } = fixture(t);
  fs.writeFileSync(file('sample-tool-0.11.0.vsix'), 'newer');
  const before = fs.readdirSync(root).sort();
  assert.throws(() => verifyVsix(root, candidate => fs.writeFileSync(candidate, 'older')), /newer package/);
  assert.deepEqual(fs.readdirSync(root).sort(), before);
});

test('keep the previous package if the extension version changes during verification', t => {
  const { root, file } = fixture(t);
  assert.throws(() => verifyVsix(root, candidate => {
    fs.writeFileSync(candidate, 'verified');
    fs.writeFileSync(file('package.json'), JSON.stringify({ name: 'sample-tool', version: '0.11.0' }));
  }), /changed during verification/);
  assert.equal(fs.readFileSync(file('sample-tool-0.10.0.vsix'), 'utf8'), 'previous');
  assert.ok(fs.existsSync(file('out/test.js')));
});

test('reject links inside output directories before the build starts', t => {
  const { root, file } = fixture(t);
  fs.symlinkSync(file('node_modules'), file('dist/ui'), 'junction');
  assert.throws(() => verifyVsix(root, () => assert.fail('build must not start')), /Linked build output/);
});

test('reject linked output directories even if they appear during verification', t => {
  const { root, file } = fixture(t);
  assert.throws(() => verifyVsix(root, candidate => {
    fs.writeFileSync(candidate, 'verified');
    fs.unlinkSync(file('out/test.js'));
    fs.rmdirSync(file('out'));
    fs.symlinkSync(file('node_modules'), file('out'), 'junction');
  }), /Unsafe build directory/);
  assert.ok(fs.existsSync(file('node_modules/dep.tsbuildinfo')));
  assert.ok(fs.existsSync(file('sample-tool-0.9.0.vsix')));
});
