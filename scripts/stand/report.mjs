import {appendFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {comparison} from './verdict.mjs';

function buildReport() {
  const inputs = [];
  for (const name of ['0.1.20', '0.1.21']) {
    try {
      const file = readFileSync('stand-results/' + name + '/card.json');
      inputs.push(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(file)));
    } catch (error) {
      // Never include paths, raw JSON or exception messages from untrusted artifacts.
      const problem = error.code === 'ENOENT' ? 'missing receipt' :
        error instanceof SyntaxError ? 'invalid JSON' : 'unreadable receipt';
      return {status: 'BLOCKED', reason: name + ': ' + problem};
    }
  }
  return comparison(inputs[0], inputs[1], undefined, process.argv.includes('--require-timeline'));
}

function summary({status, reason, legacy, fixed}) {
  const lines = ['### Journal idle replay: ' + status, ''];
  if (reason) lines.push(reason, '');
  if (legacy && fixed) {
    lines.push(
      '| Version | Rows | CPU ms | Stalls | plugin_kv stalls | Marker | Display | Recent display |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const card of [legacy, fixed]) {
      for (const row of card.cases) {
        const {marker, display, recent} = row.after;
        lines.push('| ' + [card.pluginVersion, row.size, row.cpuMs, row.stalls, row.pluginKvStalls,
          marker, display, recent].join(' | ') + ' |');
      }
    }
    lines.push('', 'CPU ratios (60k / 15k): ' + [legacy, fixed].map(c =>
      c.pluginVersion + ' = ' + c.ratio.toFixed(3)).join('; '));
  }
  return lines.join('\n') + '\n';
}

const result = buildReport();
mkdirSync('stand-results', {recursive: true});
writeFileSync('stand-results/card.json', JSON.stringify(result, null, 2));
process.exitCode = {PASS: 0, FAIL: 1, BLOCKED: 2}[result.status];
const text = summary(result);
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
