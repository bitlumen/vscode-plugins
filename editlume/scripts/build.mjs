import { build, context } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { syncMarketplaceIcon } from '../../scripts/marketplace-icon.cjs';

const watch = process.argv.includes('--watch');
const options = {
  entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js',
  platform: 'node', format: 'cjs', target: 'node20', bundle: true,
  external: ['vscode'], sourcemap: 'linked', logLevel: 'info',
};
syncMarketplaceIcon(process.cwd());
await mkdir('dist', { recursive: true });
await copyFile(new URL('../../LICENSE', import.meta.url), 'dist/LICENSE.txt');
await copyFile('node_modules/picomatch/LICENSE', 'dist/THIRD_PARTY_NOTICES.txt');
if (watch) await (await context(options)).watch();
else await build(options);
