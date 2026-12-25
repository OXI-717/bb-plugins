import {build} from 'esbuild';
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {PREVIEW_NOW, fixture} from './fixtures.ts';
import {googleServer} from './google-server.ts';

const spec = JSON.parse(await readFile('preview/smoke.json', 'utf8'));
const responses = Object.fromEntries(spec.scenarios.map(({name}) => [name, fixture(name)]));
// These accounts come from the server classes, not from a written reply.
responses.server['native.accounts'] = await (await googleServer(() => PREVIEW_NOW)).accounts();
const dir = 'preview/dist';
await mkdir(dir, {recursive: true});
await copyFile('dist/app.css', dir + '/plugin.css');
await copyFile('preview/theme.css', dir + '/theme.css');
await build({
  entryPoints: ['preview/settings-smoke.tsx'], bundle: true, format: 'esm',
  outfile: dir + '/main.js', target: 'es2022', tsconfig: 'tsconfig.json',
  define: {
    'process.env.NODE_ENV': '"development"',
    __BB_PLUGIN_ID__: '"account-pool-balanced"',
    __PREVIEW_RESPONSES__: JSON.stringify(responses),
  },
});
await writeFile(dir + '/index.html', `<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Account Pooler — synthetic settings</title>
<link rel="stylesheet" href="theme.css"><link rel="stylesheet" href="plugin.css">
</head><body data-bb-plugin="account-pool-balanced" id="root">
<script type="module" src="main.js"></script>
</body></html>`);
