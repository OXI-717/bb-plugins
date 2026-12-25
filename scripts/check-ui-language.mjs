// Every plugin builds and installs on its own, so each one ships its copies of
// the interface files in shared/. Run with --write to refresh the copies.
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const root = new URL('../', import.meta.url);
for (const name of ['ui-language.ts', 'narrow-header.ts']) {
  const source = readFileSync(new URL(`shared/${name}`, root), 'utf8');
  const copies = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--',
    `plugins/**/${name}`], {cwd: root, encoding: 'utf8'}).split('\n').filter(Boolean);
  assert.ok(copies.length > 0, `no plugin ships shared/${name}`);
  for (const copy of copies) {
    if (process.argv.includes('--write')) writeFileSync(new URL(copy, root), source);
    assert.ok(readFileSync(new URL(copy, root), 'utf8') === source,
      `${copy} must match shared/${name}; run node scripts/check-ui-language.mjs --write`);
  }
  console.log(`Copies of shared/${name} match: ${copies.join(', ')}`);
}
