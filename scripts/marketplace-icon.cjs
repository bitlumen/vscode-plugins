const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { crc32, inflateSync } = require('node:zlib');
const { marketplaceName } = require('./plugin-identity.cjs');

const iconPath = 'images/icon.png';

function validatePng(data, source) {
  const invalid = () => { throw new Error(`Expected a valid 256×256 PNG: ${source}`); };
  if (data.length < 33 || data.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
      data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR' ||
      data.readUInt32BE(16) !== 256 || data.readUInt32BE(20) !== 256) invalid();
  const [depth, color, compression, filter, interlace] = data.subarray(24, 29);
  const channels = [1, 0, 3, 1, 2, 0, 4][color];
  if (!channels || compression || filter || interlace > 1 || ![1, 2, 4, 8, 16].includes(depth) ||
      (channels > 1 && depth < 8) || (color === 3 && depth === 16)) invalid();
  // Each scanline adds a filter byte. Adam7 uses seven passes with extra scanlines.
  const rows = interlace ? 32 + 32 + 32 + 64 + 64 + 128 + 128 : 256;
  const expected = (256 * 256 * channels * depth / 8) + rows;

  // Check every chunk, including all parts of the compressed pixel stream.
  const pixels = [];
  for (let offset = 8; offset + 12 <= data.length;) {
    const end = offset + 8 + data.readUInt32BE(offset);
    if (end + 4 > data.length || crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) invalid();
    const type = data.toString('latin1', offset + 4, offset + 8);
    if (type === 'IDAT') pixels.push(data.subarray(offset + 8, end));
    if (type === 'IEND') {
      if (end !== offset + 8 || end + 4 !== data.length || !pixels.length) invalid();
      try {
        const raw = inflateSync(Buffer.concat(pixels), { maxOutputLength: expected });
        if (raw.length !== expected) invalid();
      } catch (cause) {
        throw new Error(`Invalid PNG pixel data: ${source}`, { cause });
      }
      return;
    }
    offset = end + 4;
  }
  invalid();
}

function readMarketplaceIcon(root) {
  const { name, icon, files } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const plugin = path.basename(root);
  if (name !== marketplaceName(plugin) || icon !== iconPath || !Array.isArray(files) || !files.includes(iconPath)) {
    throw new Error(`Check package.json name, icon and files for ${plugin} (expected ${iconPath})`);
  }
  const source = path.resolve(root, '..', 'branding', 'marketplace', plugin, 'icon.png');
  if (!fs.lstatSync(source).isFile() || fs.realpathSync(source) !== source) {
    throw new Error(`Unsafe icon source: ${source}`);
  }
  const data = fs.readFileSync(source);
  validatePng(data, source);
  return data;
}

function syncMarketplaceIcon(root) {
  root = fs.realpathSync(root);
  const data = readMarketplaceIcon(root);
  const target = path.join(root, iconPath);
  const dir = path.dirname(target);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir);
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory() || (existing && !existing.isFile())) {
    throw new Error(`Unsafe icon destination: ${target}`);
  }
  // Replace the generated copy without following links or truncating the old file.
  const temp = path.join(dir, `.icon-${randomUUID()}.tmp`);
  fs.writeFileSync(temp, data, { flag: 'wx' });
  try {
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

module.exports = { readMarketplaceIcon, syncMarketplaceIcon };
