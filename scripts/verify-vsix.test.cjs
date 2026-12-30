const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { verifyVsix } = require('./verify-vsix.cjs');

const { createRequire } = require('node:module');
const { ZipFile } = createRequire(path.resolve('package.json'))('yazl');
const manifest = { publisher: 'review', name: 'sample-tool', version: '0.10.0' };

async function archive(metadata = manifest) {
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from(JSON.stringify(metadata)), 'extension/package.json');
  zip.end();
  return Buffer.concat(await Array.fromAsync(zip.outputStream));
}

function temporaryDirectory(t) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'verify-vsix-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), tmp);
    assert.equal(fs.realpathSync(root), root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

async function fixture(t) {
  const root = temporaryDirectory(t);
  const file = name => path.join(root, name);
  fs.writeFileSync(file('package.json'), JSON.stringify(manifest));
  for (const dir of ['out', 'dist', 'node_modules']) fs.mkdirSync(file(dir));
  for (const version of ['0.9.0', '0.10.0-rc.1', '0.10.0']) {
    fs.writeFileSync(file('sample-tool-' + version + '.vsix'), await archive({ ...manifest, version }));
  }
  for (const name of ['sample-tool-extra-0.1.0.vsix', 'sample-tool-backup.vsix', 'sample-tool-win32-x64-0.8.0.vsix',
    'tsconfig.tsbuildinfo', 'node_modules/dep.tsbuildinfo', 'out/test.js', 'dist/extension.js']) {
    fs.writeFileSync(file(name), 'previous');
  }
  const previous = fs.readFileSync(file('sample-tool-0.10.0.vsix'));
  const verified = await archive({ ...manifest, description: 'verified' });
  return { root, file, previous, verified };
}

for (const [plugin, name] of [['editlume', 'editlume-ai'], ['gitlume', 'gitlume-scm']]) {
  const oldFile = plugin + '-0.1.1.vsix';
  const newFile = name + '-0.1.1.vsix';

  async function renamedPlugin(t, directory = plugin, publisher = 'bitlumen') {
    const root = path.join(temporaryDirectory(t), directory);
    fs.mkdirSync(root);
    const file = filename => path.join(root, filename);
    const current = { publisher, name, version: '0.1.1' };
    const legacy = { ...current, name: plugin };
    fs.writeFileSync(file('package.json'), JSON.stringify(current));
    fs.writeFileSync(file(oldFile), await archive(legacy));
    fs.mkdirSync(file('dist'));
    fs.writeFileSync(file('dist/extension.js'), 'compiled');
    const verified = await archive(current);
    return { root, file, current, legacy, verified };
  }

  test(`${name} replaces the same-version legacy package and removes verified older versions`, async t => {
    const { root, file, current, legacy, verified } = await renamedPlugin(t);
    for (const pkg of [current, legacy]) {
      fs.writeFileSync(file(pkg.name + '-0.1.0.vsix'), await archive({ ...pkg, version: '0.1.0' }));
    }
    const keep = [plugin + '-other-0.1.0.vsix', name + '-extra-0.1.0.vsix', plugin + '-backup.vsix'];
    for (const other of keep) fs.writeFileSync(file(other), 'unrelated');
    await verifyVsix(root, candidate => {
      assert.ok(fs.existsSync(file(oldFile)));
      fs.writeFileSync(candidate, verified);
    });
    assert.deepEqual(fs.readFileSync(file(newFile)), verified);
    assert.deepEqual(fs.readdirSync(root).sort(), [...keep, 'package.json', newFile].sort());
  });

  test(`failed ${name} checks retain legacy packages and build output`, async t => {
    const { root, file, legacy, current, verified } = await renamedPlugin(t);
    const previous = fs.readFileSync(file(oldFile));
    await assert.rejects(verifyVsix(root, () => { throw new Error('host failed'); }), /host failed/);
    await assert.rejects(verifyVsix(root, candidate => fs.writeFileSync(candidate, previous)), /identity/);
    for (const [version, bytes, error] of [
      ['0.2.0', await archive({ ...legacy, version: '0.2.0' }), /newer package/],
      ['0.1.0', await archive(legacy), /identity/],
      ['0.1.0', await archive({ ...current, version: '0.1.0' }), /identity/],
      ['0.1.0', await archive({ ...legacy, version: '0.1.0', publisher: 'foreign' }), /identity/],
      ['0.1.0', Buffer.from('not a VSIX'), /identity/],
    ]) {
      const invalid = file(plugin + '-' + version + '.vsix');
      fs.writeFileSync(invalid, bytes);
      await assert.rejects(verifyVsix(root, candidate => fs.writeFileSync(candidate, verified)), error);
      assert.deepEqual(fs.readFileSync(invalid), bytes);
      assert.deepEqual(fs.readFileSync(file(oldFile)), previous);
      assert.ok(!fs.existsSync(file(newFile)));
      assert.ok(fs.existsSync(file('dist/extension.js')));
      fs.unlinkSync(invalid);
    }
  });

  test(`the old ${plugin} name is not an alias for other directories or publishers`, async t => {
    for (const [dir, publisher] of [['unrelated', 'bitlumen'], [plugin, 'other']]) {
      const { root, file, verified } = await renamedPlugin(t, dir, publisher);
      await verifyVsix(root, candidate => fs.writeFileSync(candidate, verified));
      assert.ok(fs.existsSync(file(oldFile)));
    }
  });
}

test('replace the verified VSIX and clean only older versions and local build outputs', async t => {
  const { root, file, previous, verified } = await fixture(t);
  const target = file('sample-tool-0.10.0.vsix');
  await verifyVsix(root, candidate => {
    fs.writeFileSync(candidate, verified);
    assert.deepEqual(fs.readFileSync(target), previous);
    assert.ok(fs.existsSync(file('out/test.js')));
  });
  assert.deepEqual(fs.readFileSync(target), verified);
  assert.deepEqual(fs.readdirSync(root).sort(), [
    'node_modules', 'package.json', 'sample-tool-0.10.0.vsix', 'sample-tool-backup.vsix',
    'sample-tool-extra-0.1.0.vsix', 'sample-tool-win32-x64-0.8.0.vsix'
  ]);
  assert.ok(fs.existsSync(file('node_modules/dep.tsbuildinfo')));
});

test('a new installation cannot overwrite a target that appeared after identity checks', async t => {
  const { root, file, verified } = await fixture(t);
  const target = file('sample-tool-0.10.0.vsix');
  const foreign = await archive({ ...manifest, name: 'foreign' });
  fs.unlinkSync(target);
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (name, options) => {
    const result = stat(name, options);
    if (name === target && !result) fs.writeFileSync(target, foreign);
    return result;
  });
  await assert.rejects(() => verifyVsix(root, candidate => fs.writeFileSync(candidate, verified)), { code: 'EEXIST' });
  assert.deepEqual(fs.readFileSync(target), foreign);
  assert.ok(fs.existsSync(file('out/test.js')));
  assert.ok(fs.existsSync(file('sample-tool-0.9.0.vsix')));
});

test('failed verification leaves existing packages and build outputs intact', async t => {
  const { root, file, previous } = await fixture(t);
  const before = fs.readdirSync(root).sort();
  await assert.rejects(() => verifyVsix(root, candidate => {
    fs.writeFileSync(candidate, 'unverified');
    throw new Error('host failed');
  }), /host failed/);
  await assert.rejects(() => verifyVsix(root, () => {}), { code: 'ENOENT' });
  assert.deepEqual(fs.readdirSync(root).sort(), before);
  assert.deepEqual(fs.readFileSync(file('sample-tool-0.10.0.vsix')), previous);
});

test('do not prune packages when validating an older checkout', async t => {
  const { root, file, verified } = await fixture(t);
  fs.writeFileSync(file('sample-tool-0.11.0.vsix'), await archive({ ...manifest, version: '0.11.0' }));
  const before = fs.readdirSync(root).sort();
  await assert.rejects(() => verifyVsix(root, candidate => fs.writeFileSync(candidate, verified)), /newer package/);
  assert.deepEqual(fs.readdirSync(root).sort(), before);
});

test('keep the previous package if the extension version changes during verification', async t => {
  const { root, file, previous, verified } = await fixture(t);
  await assert.rejects(() => verifyVsix(root, candidate => {
    fs.writeFileSync(candidate, verified);
    fs.writeFileSync(file('package.json'), JSON.stringify({ name: 'sample-tool', version: '0.11.0' }));
  }), /changed during verification/);
  assert.deepEqual(fs.readFileSync(file('sample-tool-0.10.0.vsix')), previous);
  assert.ok(fs.existsSync(file('out/test.js')));
});

test('reject links inside output directories before the build starts', async t => {
  const { root, file } = await fixture(t);
  fs.symlinkSync(file('node_modules'), file('dist/ui'), 'junction');
  await assert.rejects(() => verifyVsix(root, () => assert.fail('build must not start')), /Linked build output/);
});

test('reject linked output directories even if they appear during verification', async t => {
  const { root, file, verified } = await fixture(t);
  await assert.rejects(() => verifyVsix(root, candidate => {
    fs.writeFileSync(candidate, verified);
    fs.unlinkSync(file('out/test.js'));
    fs.rmdirSync(file('out'));
    fs.symlinkSync(file('node_modules'), file('out'), 'junction');
  }), /Unsafe build directory/);
  assert.ok(fs.existsSync(file('node_modules/dep.tsbuildinfo')));
  assert.ok(fs.existsSync(file('sample-tool-0.9.0.vsix')));
});

test('preserve misnamed, foreign or unreadable VSIX files and the build on identity errors', async t => {
  const { root, file, verified } = await fixture(t);
  for (const version of ['0.9.0', manifest.version]) {
    const target = file('sample-tool-' + version + '.vsix');
    const good = fs.readFileSync(target);
    for (const invalid of [
      await archive({ ...manifest, version, name: 'other' }),
      await archive({ ...manifest, version, publisher: 'other' }),
      await archive({ ...manifest, version: '0.1.0' }),
      Buffer.from('not an archive'),
    ]) {
      fs.writeFileSync(target, invalid);
      const before = fs.readdirSync(root).sort();
      await assert.rejects(() => verifyVsix(root, candidate => fs.writeFileSync(candidate, verified)), /identity/);
      assert.deepEqual(fs.readdirSync(root).sort(), before);
      assert.deepEqual(fs.readFileSync(target), invalid);
      assert.ok(fs.existsSync(file('out/test.js')));
    }
    fs.writeFileSync(target, good);
  }
});

test('reject an incorrect candidate before replacing a verified build', async t => {
  const { root, file, previous } = await fixture(t);
  const wrong = await archive({ ...manifest, publisher: 'other' });
  await assert.rejects(() => verifyVsix(root, candidate => fs.writeFileSync(candidate, wrong)), /identity/);
  assert.deepEqual(fs.readFileSync(file('sample-tool-0.10.0.vsix')), previous);
  assert.ok(fs.existsSync(file('sample-tool-0.9.0.vsix')));
});
