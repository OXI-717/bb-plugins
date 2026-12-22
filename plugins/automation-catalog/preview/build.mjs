// Builds the preview: the real panel components over an in-memory host.
import { build } from "esbuild";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { compile } from "tailwindcss";

const require = createRequire(import.meta.url);
const out = "preview/dist";

const candidates = new Set();
for (const dir of [".", "components/ui", "lib", "preview"]) {
  for (const name of await readdir(dir)) {
    if (!/\.tsx?$/.test(name) || name.includes(".test.")) continue;
    for (const token of (await readFile(join(dir, name), "utf8")).split(/[\s"'`]+/)) candidates.add(token);
  }
}
const styles = await compile(await readFile("preview/theme.css", "utf8"), {
  base: process.cwd(),
  async loadStylesheet(id) {
    if (id !== "tailwindcss") throw new Error(`Unexpected stylesheet import: ${id}`);
    const path = require.resolve("tailwindcss/index.css");
    return { path, base: dirname(path), content: await readFile(path, "utf8") };
  },
});
await mkdir(out, { recursive: true });
await writeFile(`${out}/app.css`, styles.build([...candidates]));
await build({
  entryPoints: ["preview/main.tsx"], bundle: true, format: "esm", target: "es2022", jsx: "automatic",
  outfile: `${out}/main.js`, tsconfig: "tsconfig.json",
  alias: { "@get-bb/plugin-sdk/app": "./preview/sdk.tsx" },
  define: { "process.env.NODE_ENV": '"development"' },
});
await writeFile(`${out}/index.html`, `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Automation Catalog — synthetic preview</title><link rel="stylesheet" href="app.css"></head>
<body><div id="root"></div><script type="module" src="main.js"></script></body></html>
`);
