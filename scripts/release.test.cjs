const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { selectTarget, rehearse } = require('./release.cjs');
const { ZipFile } = createRequire(path.resolve('package.json'))('yazl');
const identities = { editlume: 'editlume-ai', gitlume: 'gitlume-scm' };
const env = { VSCE_PAT: 'test-only', Vsce_Pat: 'test-only', AZURE_CLIENT_SECRET: 'test-only',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-only' };

async function fixture(t, plugin = 'editlume') {
  const tmp = fs.realpathSync(os.tmpdir());
  const repo = fs.mkdtempSync(path.join(tmp, 'release-test-'));
  t.after(() => {
    assert.equal(fs.realpathSync(repo), repo);
    assert.equal(path.dirname(repo), tmp);
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const root = path.join(repo, plugin);
  const name = identities[plugin];
  const manifest = { name, version: '0.1.0', publisher: 'bitlumen' };
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest));
  const lock = { name, version: manifest.version };
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ ...lock, packages: { '': lock } }));
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), 'extension/package.json');
  zip.end();
  const built = Buffer.concat(await Array.fromAsync(zip.outputStream));
  const target = path.join(root, name + '-0.1.0.vsix');
  const steps = [];
  const run = (exe, args, options) => {
    assert.equal(exe, process.execPath);
    assert.equal(options.cwd, root);
    assert.ok(!Object.keys(options.env).some(key => /^(VSCE_PAT|AZURE_CLIENT_SECRET|ACTIONS_ID_TOKEN_REQUEST_TOKEN)$/i.test(key)));
    if (args[1] === 'test') {
      steps.push('test');
    } else if (args[1] === 'run') {
      assert.deepEqual(args.slice(2, -1), ['package', '--', '--out']);
      fs.writeFileSync(path.join(root, args.at(-1)), built);
      steps.push('package');
    } else {
      assert.deepEqual(args.slice(0, 2), ['scripts/test-host.cjs', '--installed']);
      assert.deepEqual(fs.readFileSync(args[2]), built);
      steps.push('install');
    }
  };
  return { repo, root, target, steps, run, built, manifest };
}

const push = ref => ({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: ref });
const manual = plugin => ({
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', INPUT_PLUGIN: plugin
});

test('a tag or manual choice selects only the requested extension and exact VSIX', async t => {
  for (const [plugin, name] of Object.entries(identities)) {
    const file = name + '-0.1.0.vsix';
    const { repo, root, run, built } = await fixture(t, plugin);
    const expected = { plugin, version: '0.1.0', file, tag: plugin + '-v0.1.0' };
    assert.deepEqual(selectTarget(repo, push('refs/tags/' + plugin + '-v0.1.0')), expected);
    assert.deepEqual(selectTarget(repo, manual(plugin)), expected);
    await rehearse(root, { run, env });
    assert.deepEqual(fs.readFileSync(path.join(root, file)), built);
  }
});

test('workflow choices and tag prefixes use directory names, manifests require the new Marketplace names', async t => {
  for (const [plugin, name] of Object.entries(identities)) {
    const { repo, root, manifest } = await fixture(t, plugin);
    assert.throws(() => selectTarget(repo, manual(name)), /Choose/);
    assert.throws(() => selectTarget(repo, push(`refs/tags/${name}-v0.1.0`)), /Expected/);
    assert.throws(() => selectTarget(repo, push(`refs/tags/${plugin}-v0.1.1`)),
      { message: `Version mismatch. Expected tag ${plugin}-v0.1.0` });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ ...manifest, name: plugin }));
    assert.throws(() => selectTarget(repo, manual(plugin)),
      { message: `Expected bitlumen.${name} in ${plugin}/package.json` });
  }
});

test('branch pushes, unrelated events, invalid choices and mismatched tags cannot select a package', async t => {
  const { repo } = await fixture(t);
  for (const event of [
    push('refs/heads/editlume-v0.1.0'), push('refs/tags/other-v0.1.0'), push('refs/tags/v0.1.0'),
    { ...manual('editlume'), GITHUB_EVENT_NAME: 'pull_request' },
    { ...manual('editlume'), GITHUB_REF: 'refs/tags/gitlume-v0.1.0' },
    manual(''), manual('../editlume'), manual('editlume\nfile=other')
  ]) assert.throws(() => selectTarget(repo, event), /Expected|Choose/);
  for (const version of ['0.1.1', '0.1.0-rc', '0.1.0/extra', '01.0.0', '']) {
    assert.throws(() => selectTarget(repo, push('refs/tags/editlume-v' + version)), /Version mismatch/);
  }
});

test('the plugin identity and lockfile must match before running tests or packaging', async t => {
  const { repo, root, manifest, run, steps } = await fixture(t);
  for (const invalid of [{ name: 'gitlume' }, { publisher: 'other' }, { version: '0.1.0-beta' }, { version: '0.2.0' }]) {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ ...manifest, ...invalid }));
    assert.throws(() => selectTarget(repo, manual('editlume')), /bitlumen|version|package-lock/);
    await assert.rejects(rehearse(root, { run, env }), /bitlumen|version|package-lock/);
  }
  assert.deepEqual(steps, []);
});

test('the rehearsal returns the digest of the installed VSIX and never starts an upload', async t => {
  const { root, target, steps, run, built } = await fixture(t);
  const digest = await rehearse(root, { run, env });
  assert.deepEqual(steps, ['test', 'package', 'install']);
  assert.deepEqual(fs.readFileSync(target), built);
  assert.equal(digest, createHash('sha256').update(built).digest('hex'));
});

test('failed tests, packaging, host checks or a changed VSIX fail the rehearsal and keep the previous package', async t => {
  const { root, target, run, built } = await fixture(t);
  fs.writeFileSync(target, built);
  for (const fail of ['test', 'run', '--installed', 'replace']) {
    await assert.rejects(rehearse(root, {
      env,
      run(exe, args, options) {
        if (args[1] === fail) throw new Error('step failed');
        run(exe, args, options);
        if (fail === 'replace' && args[1] === '--installed') fs.appendFileSync(args[2], 'changed');
      }
    }), fail === 'replace' ? /VSIX changed/ : /step failed/);
    assert.deepEqual(fs.readFileSync(target), built);
  }
});
