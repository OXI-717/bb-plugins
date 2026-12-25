// Every plugin builds and installs on its own, so each one ships a copy of
// shared/ui-language.ts. Run with --write to refresh the copies.
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const root = new URL('../', import.meta.url);
const source = readFileSync(new URL('shared/ui-language.ts', root), 'utf8');
const copies = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--',
  'plugins/**/ui-language.ts'], {cwd: root, encoding: 'utf8'}).split('\n').filter(Boolean);
assert.ok(copies.length > 0, 'no plugin ships shared/ui-language.ts');
for (const copy of copies) {
  if (process.argv.includes('--write')) writeFileSync(new URL(copy, root), source);
  assert.ok(readFileSync(new URL(copy, root), 'utf8') === source,
    `${copy} must match shared/ui-language.ts; run node scripts/check-ui-language.mjs --write`);
}
console.log(`Interface language copies match: ${copies.join(', ')}`);
