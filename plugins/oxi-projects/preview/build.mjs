// Bundles the real settings sections over synthetic RPC data. Run `npm run build` first:
// the preview uses the plugin's compiled stylesheet.
import {copyFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = `${root}/preview/dist`;
await build({
  root, configFile: false, logLevel: 'error', publicDir: false,
  resolve: {alias: {'@': root}},
  define: {'process.env.NODE_ENV': '"development"'},
  build: {
    outDir: out, emptyOutDir: false, minify: false, target: 'es2022', chunkSizeWarningLimit: 10_000,
    rolldownOptions: {input: `${root}/preview/main.tsx`, output: {entryFileNames: 'main.js', codeSplitting: false}}
  }
});
await copyFile(`${root}/dist/app.css`, `${out}/plugin.css`);
await copyFile(`${root}/preview/theme.css`, `${out}/theme.css`);
await writeFile(`${out}/index.html`, `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OXI Projects settings — synthetic preview</title>
<link rel="stylesheet" href="theme.css"><link rel="stylesheet" href="plugin.css"></head>
<body><div id="root"></div><script type="module" src="main.js"></script></body></html>
`);
