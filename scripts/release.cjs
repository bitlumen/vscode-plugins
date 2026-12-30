const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { marketplaceName } = require('./plugin-identity.cjs');

function readTarget(repo, plugin) {
  if (!['editlume', 'gitlume'].includes(plugin)) throw new Error('Choose editlume or gitlume.');
  const read = file => JSON.parse(fs.readFileSync(path.join(repo, plugin, file), 'utf8'));
  const { name, publisher, version } = read('package.json');
  if (name !== marketplaceName(plugin) || publisher !== 'bitlumen') {
    throw new Error(`Expected bitlumen.${marketplaceName(plugin)} in ${plugin}/package.json`);
  }
  if (typeof version !== 'string' || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version)) {
    throw new Error('Expected a Marketplace version in major.minor.patch format.');
  }
  const lock = read('package-lock.json');
  if ([lock, lock.packages?.['']].some(pkg => pkg?.name !== name || pkg.version !== version)) {
    throw new Error(`Update ${plugin}/package-lock.json to match package.json`);
  }
  return { plugin, version, file: `${name}-${version}.vsix`, tag: `${plugin}-v${version}` };
}

// Only validated names and versions may become job outputs or filesystem paths.
function selectTarget(repo, { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, INPUT_PLUGIN: input }) {
  if (event === 'workflow_dispatch' && ref?.startsWith('refs/heads/')) {
    return readTarget(repo, input);
  }
  const tag = event === 'push' && /^refs\/tags\/(editlume|gitlume)-v/.exec(ref);
  if (!tag) throw new Error('Expected a plugin tag push or a manual run on a branch.');
  const target = readTarget(repo, tag[1]);
  if (ref !== 'refs/tags/' + target.tag) throw new Error(`Version mismatch. Expected tag ${target.tag}`);
  return target;
}

async function rehearse(root, options = {}) {
  const { verifyPlugin } = require('./verify-vsix.cjs');
  const { file } = readTarget(path.dirname(root), path.basename(root));
  const { target, bytes } = await verifyPlugin(root, { ...options, runTests: true });
  if (target !== path.join(root, file) || !fs.readFileSync(target).equals(bytes)) {
    throw new Error('The final VSIX does not match the tested package.');
  }
  return createHash('sha256').update(bytes).digest('hex');
}

async function main() {
  const args = process.argv.slice(2);
  const output = process.env.GITHUB_OUTPUT;
  if (args.length === 1 && args[0] === '--target' && output) {
    const { plugin, file, tag } = selectTarget(path.resolve(__dirname, '..'), process.env);
    fs.appendFileSync(output, `plugin=${plugin}\nfile=${file}\ntag=${tag}\n`);
    return;
  }
  if (args.length !== 1 || args[0] !== '--dry-run') throw new Error('Use npm run release:dry-run.');
  const { pluginRoot } = require('./verify-vsix.cjs');
  const digest = await rehearse(pluginRoot());
  if (output) fs.appendFileSync(output, `sha256=${digest}\n`);
  console.log(`Dry run complete. SHA-256 ${digest}. Nothing uploaded.`);
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { selectTarget, rehearse };
