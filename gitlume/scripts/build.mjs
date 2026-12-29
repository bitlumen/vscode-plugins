import { build, context } from 'esbuild';
import { build as vite } from 'vite';
import vue from '@vitejs/plugin-vue';
import { copyFile, readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { syncMarketplaceIcon } from '../../scripts/marketplace-icon.cjs';

const watch = process.argv.includes('--watch');
const host = {
  entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js',
  platform: 'node', target: 'node20', format: 'cjs', bundle: true,
  external: ['vscode'], sourcemap: 'external', legalComments: 'inline', logLevel: 'info',
};
syncMarketplaceIcon(process.cwd());
await mkdir('dist', { recursive: true });
await copyFile(new URL('../../LICENSE', import.meta.url), 'dist/LICENSE.txt');
if (watch) await (await context(host)).watch();
else await build(host);
await vite({
  configFile: false, root: resolve('webview'), base: './', plugins: [vue()],
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    target: 'chrome122', outDir: resolve('dist/ui'), emptyOutDir: true,
    lib: { entry: resolve('webview/main.ts'), formats: ['iife'], name: 'GitLumeUI',
      fileName: () => 'main.js', cssFileName: 'main' },
    watch: watch ? {} : null,
  },
});
const notices = await Promise.all(['vue', 'picomatch'].map(async pkg =>
  pkg + '\n\n' + await readFile('node_modules/' + pkg + '/LICENSE', 'utf8')));
await writeFile('dist/THIRD_PARTY_NOTICES.txt', notices.join('\n\n'));
