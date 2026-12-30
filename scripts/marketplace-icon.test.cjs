const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { crc32, deflateSync } = require('node:zlib');
const { readMarketplaceIcon, syncMarketplaceIcon } = require('./marketplace-icon.cjs');

const manifest = { name: 'sample-tool', icon: 'images/icon.png', files: ['images/icon.png'] };

// Keep each plugin's release independent of the other plugin's artwork.
function png(size, shade = 0) {
  const chunk = (type, data) => {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4);
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  const pixels = Buffer.alloc(size * (size + 1), shade);
  for (let i = 0; i < pixels.length; i += size + 1) pixels[i] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

function fixture(t, plugin = manifest.name, name = plugin) {
  const tmp = fs.realpathSync(os.tmpdir());
  const repo = fs.mkdtempSync(path.join(tmp, 'marketplace-icon-'));
  t.after(() => {
    assert.equal(fs.realpathSync(repo), repo);
    assert.equal(path.dirname(repo), tmp);
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const root = path.join(repo, plugin);
  const source = path.join(repo, 'branding', 'marketplace', plugin, 'icon.png');
  const target = path.join(root, manifest.icon);
  fs.mkdirSync(root);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ ...manifest, name }));
  fs.writeFileSync(source, png(256));
  return { root, source, target };
}

test('renamed extensions keep their original artwork directories', t => {
  for (const [plugin, name] of [['editlume', 'editlume-ai'], ['gitlume', 'gitlume-scm']]) {
    const { root, source, target } = fixture(t, plugin, name);
    syncMarketplaceIcon(root);
    assert.deepEqual(fs.readFileSync(target), fs.readFileSync(source));
    assert.throws(() => syncMarketplaceIcon(fixture(t, plugin).root), /package\.json/);
  }
});

test('sync the current branding PNG exactly, including on a rebuild', t => {
  const { root, source, target } = fixture(t);
  for (const expected of [png(256), png(256, 255)]) {
    fs.writeFileSync(source, expected);
    assert.deepEqual(readMarketplaceIcon(root), expected);
    syncMarketplaceIcon(root);
    assert.deepEqual(fs.readFileSync(target), expected);
  }
});

test('reject incorrect plugin identity, icon path and missing package entry before writing', t => {
  const { root, target } = fixture(t);
  for (const invalid of [{ name: '../other' }, { icon: '../other.png' }, { files: [] }]) {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ ...manifest, ...invalid }));
    assert.throws(() => syncMarketplaceIcon(root), /package\.json/);
    assert.ok(!fs.existsSync(target));
  }
});

test('a missing, wrong-sized or corrupted source cannot replace a previous icon', t => {
  const { root, source, target } = fixture(t);
  syncMarketplaceIcon(root);
  const original = fs.readFileSync(target);
  const damaged = Buffer.from(original);
  damaged[50] ^= 1;
  const small = png(128);
  const mismatched = Buffer.concat([original.subarray(0, 33), small.subarray(33)]);
  for (const invalid of [Buffer.from('not a PNG'), original.subarray(0, -1), damaged, small, mismatched]) {
    fs.writeFileSync(source, invalid);
    assert.throws(() => syncMarketplaceIcon(root), /PNG/);
  }
  fs.unlinkSync(source);
  assert.throws(() => syncMarketplaceIcon(root), { code: 'ENOENT' });
  assert.deepEqual(fs.readFileSync(target), original);
});

test('refuse linked branding or output directories', t => {
  const { root, source, target } = fixture(t);
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.dirname(target), 'junction');
  assert.throws(() => syncMarketplaceIcon(root), /Unsafe/);
  assert.deepEqual(fs.readdirSync(other), []);
  fs.renameSync(path.dirname(source), path.join(other, 'source'));
  fs.symlinkSync(path.join(other, 'source'), path.dirname(source), 'junction');
  assert.throws(() => readMarketplaceIcon(root), /Unsafe/);
});
