import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import {compare} from './verdict.mjs';

const read = name => JSON.parse(readFileSync('stand-results/' + name + '/card.json', 'utf8'));
const legacy = read('0.1.20');
const fixed = read('0.1.21');
const status = compare(legacy, fixed);
const lines = [
  '### Journal idle replay: ' + status, '',
  '| Version | Rows | CPU ms | Stalls | plugin_kv stalls | Marker | Display | Recent display |',
  '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
];
for (const card of [legacy, fixed]) {
  for (const row of card.cases) {
    const after = row.after ?? {};
    lines.push('| ' + [card.pluginVersion, row.size, row.cpuMs, row.stalls, row.pluginKvStalls,
      after.marker, after.display, after.recent].map(v => v ?? '—').join(' | ') + ' |');
  }
}
lines.push('', 'CPU ratios (60k / 15k): ' + [legacy, fixed].map(c =>
  c.pluginVersion + ' = ' + (c.ratio?.toFixed(3) ?? 'unavailable')).join('; '));
const summary = lines.join('\n') + '\n';
console.log(summary);
appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
writeFileSync('stand-results/card.json', JSON.stringify({status, legacy, fixed}, null, 2));
process.exitCode = {PASS: 0, FAIL: 1, BLOCKED: 2}[status];
