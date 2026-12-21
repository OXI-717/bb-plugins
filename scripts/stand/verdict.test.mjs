import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {compare, evaluate} from './verdict.mjs';

const version = '0.52.0';
const old = '0.1.20';
const fixed = '0.1.21';
const commits = {
  [old]: '8bb0c1b9b9dc16de46b03cf4833bf0efc1e81182',
  [fixed]: 'e60b9d8f70d05dab8844c488fddf1e1ac214d336',
};

function receipt(pluginVersion) {
  const legacy = pluginVersion === old;
  const cases = [15000, 60000].map((size, index) => {
    const start = 1800000000000 + index * 300000;
    const before = {total: size, actions: size * 19 / 20, display: size / 20, recent: 0, marker: 0};
    const actions = index === 0 ? 11082 : 44332;
    const after = legacy ? {...before} : {total: actions + 63, actions, display: 0, recent: 31, marker: 1};
    return {size, before, after, windowMs: 180000, start, end: start + 180001,
      cpuMs: (legacy ? [10000, 20000] : [1000, 1500])[index], stalls: 2, pluginKvStalls: legacy ? 2 : 0};
  });
  const runs = Array.from({length: 4}, () => ({readyMs: 1100, serverVersion: version,
    versionAfter: version, processesGone: true, portsFree: true, pluginRunning: true, sourceVerified: true}));
  return {version, packageVersion: version, pluginVersion, commit: commits[pluginVersion],
    releaseHttp: 200, immutable: true, directoryRemoved: true, stage: 'complete', cases, runs, status: 'PASS',
    ...legacy ? {ratio: 2, preserved: true, regressionReproduced: true} :
      {ratio: 1.5, migrated: true, noKvStalls: true}};
}

// Two starts per size: installation, then the warmed measurement process.
function timedReceipt(pluginVersion) {
  const card = receipt(pluginVersion);
  for (const [i, row] of card.cases.entries()) {
    const install = card.runs[2 * i];
    const measure = card.runs[2 * i + 1];
    Object.assign(install, {start: row.start - 75000, readyAt: row.start - 73900, end: row.start - 65000});
    Object.assign(measure, {start: row.start - 64000, readyAt: row.start - 62900, end: row.end + 1000});
    row.warmupStart = row.start - 60000;
  }
  return {...card, start: card.runs[0].start - 1000, end: card.runs[3].end + 1000};
}

function gap(card, ms) {
  const [first, second] = card.cases;
  const delta = first.end + ms - second.start;
  second.start += delta;
  second.end += delta;
}

const clockMutations = {
  '80s restart in a 75s gap': c => { gap(c, 75144); c.runs[3].readyMs = 80000; },
  '80s install in a 75s gap': c => { gap(c, 75116); c.runs[2].readyMs = 80000; },
  'one millisecond gap': c => gap(c, 1),
  'overlapping windows': c => gap(c, -1),
  'insufficient time for both starts': c => gap(c, 62199),
  'insufficient time before first sample': c => {
    c.cases[0].start = 62199;
    c.cases[0].end = 62199 + 180000;
  },
};

for (const [label, mutate] of Object.entries(clockMutations)) {
  test('legacy timing: ' + label, () => {
    for (const release of [old, fixed]) {
      const card = receipt(release);
      mutate(card);
      assert.equal(evaluate(card).status, 'BLOCKED');
    }
  });
}

test('complete timeline accepts sequential starts with millisecond rounding', () => {
  const card = timedReceipt(fixed);
  card.runs[1].readyAt++;
  report(card, 'PASS', timedReceipt(old), ['--require-timeline']);
});

test('historical cards cannot replace current CI evidence or be mixed with it', () => {
  report(receipt(fixed), 'BLOCKED', receipt(old), ['--require-timeline']);
  report(timedReceipt(fixed), 'BLOCKED', receipt(old));
  report(receipt(fixed), 'BLOCKED', timedReceipt(old));
});

test('the legacy gap must accommodate exactly two launches and one warmup, not just the longer launch', () => {
  const card = receipt(fixed);
  gap(card, 62200);
  assert.equal(evaluate(card).status, 'PASS');
  card.runs[2].readyMs++;
  assert.equal(evaluate(card).status, 'BLOCKED');
});

for (const [label, mutate] of Object.entries({
  'missing launch start': c => { delete c.runs[0].start; },
  'missing readiness timestamp': c => { delete c.runs[2].readyAt; },
  'missing launch end': c => { delete c.runs[3].end; },
  'missing replay start': c => { delete c.start; },
  'missing replay end': c => { delete c.end; },
  'missing warmup': c => { delete c.cases[0].warmupStart; },
  'invalid warmup': c => { c.cases[1].warmupStart = String(c.cases[1].warmupStart); },
  'partial timeline': c => { delete c.start; delete c.end; },
  'launch before replay': c => { c.start = c.runs[0].start + 1; },
  'replay ends before cleanup': c => { c.end = c.runs[3].end - 1; },
  'overlapping install and restart': c => { c.runs[0].end = c.runs[1].start + 1; },
  'overlapping sizes': c => { c.runs[1].end = c.runs[2].start + 1; },
  'overlapping second install and restart': c => { c.runs[2].end = c.runs[3].start + 1; },
  'readiness outside install': c => { c.runs[2].end = c.runs[2].readyAt - 1; },
  'inconsistent readiness': c => { c.runs[1].readyMs += 100; },
  'warmup before readiness': c => { c.cases[0].warmupStart = c.runs[1].readyAt - 1; },
  'plugin readiness past its deadline': c => {
    c.start -= 90000;
    for (const run of c.runs.slice(0, 2)) {
      run.start -= 90000;
      run.readyAt -= 90000;
    }
    c.runs[0].end -= 90000;
  },
  'short warmup': c => { c.cases[1].warmupStart++; },
  'short first warmup': c => { c.cases[0].warmupStart++; },
  'incomplete sample': c => { c.cases[0].end = c.cases[0].start + 179999; },
  'measurement outlives run': c => { c.runs[3].end = c.cases[1].end - 1; },
})) {
  test('blocks ' + label, () => {
    const card = timedReceipt(fixed);
    mutate(card);
    const verdict = evaluate(card);
    assert.equal(verdict.status, 'BLOCKED');
    assert.ok(verdict.reason);
  });
}

test('each launch must accommodate its own ready time', () => {
  for (const index of [0, 1, 2, 3]) {
    const card = timedReceipt(old);
    card.runs[index].readyMs = 80000;
    assert.equal(evaluate(card).status, 'BLOCKED');
  }
});

test('report blocks infeasible legacy gaps and short warmups', () => {
  for (const key of ['80s restart in a 75s gap', 'one millisecond gap']) {
    const card = receipt(fixed);
    clockMutations[key](card);
    report(card, 'BLOCKED');
  }
  const card = timedReceipt(fixed);
  card.cases[0].warmupStart++;
  report(card, 'BLOCKED', timedReceipt(old), ['--require-timeline']);
});

test('an accurately reported regression still fails with a complete timeline', () => {
  const card = timedReceipt(fixed);
  card.cases[1].cpuMs = 1510;
  card.ratio = 1.51;
  card.status = 'FAIL';
  report(card, 'FAIL', timedReceipt(old), ['--require-timeline']);
});

const mutations = {
  'missing release': c => { c.releaseHttp = 404; },
  'absent HTTP status': c => { delete c.releaseHttp; },
  'string HTTP status': c => { c.releaseHttp = '200'; },
  'wrong commit': c => { c.commit = 'a'.repeat(40); },
  'absent commit': c => { delete c.commit; },
  'wrong release': c => { c.pluginVersion = old; },
  'missing version': c => { delete c.version; },
  'wrong package': c => { c.packageVersion = '0.1.0'; },
  'unrequested runtime': c => {
    c.packageVersion = c.version = '0.52.1';
    for (const run of c.runs) run.serverVersion = run.versionAfter = c.version;
  },
  'version drift': c => { c.runs[3].versionAfter = '0.52.1'; },
  'invalid ready time': c => { c.runs[1].readyMs = -1; },
  'late readiness': c => { c.runs[1].readyMs = 90001; },
  'absent startup evidence': c => { delete c.runs[2].readyMs; },
  'incomplete runs': c => { c.runs.pop(); },
  'null run': c => { c.runs[0] = null; },
  'invalid cases': c => { c.cases = {}; },
  'absent start': c => { delete c.cases[0].start; },
  'absent end': c => { delete c.cases[1].end; },
  'empty interval': c => { c.cases[1].end = c.cases[1].start; },
  'negative interval': c => { c.cases[1].end = c.cases[1].start - 1; },
  'short interval': c => { c.cases[1].end = c.cases[1].start + 179999; },
  'inconsistent clocks': c => { c.cases[0].windowMs = 180800; },
  'overlapping samples': c => { Object.assign(c.cases[1], {start: c.cases[0].start, end: c.cases[0].end}); },
  'non-numeric sample': c => { c.cases[0].cpuMs = '1000'; },
  'inconsistent stalls': c => { c.cases[1].pluginKvStalls = 3; },
  'absent seed': c => { delete c.cases[0].before; },
  'absent after': c => { delete c.cases[0].after; },
  'missing action count': c => { delete c.cases[0].after.actions; },
  'impossible totals': c => { c.cases[0].after.total = 1; },
  'unaccounted keys': c => { c.cases[1].after.total += 1; },
  'unexpected metadata': c => { c.runs[1].extra = 'unexpected'; },
  'string recent count': c => { c.cases[0].after.recent = '31'; },
  'invalid cleanup flag': c => { c.directoryRemoved = 'false'; },
  'invalid release flag': c => { c.immutable = 'false'; },
  'contradictory failure': c => { c.failure = 'test'; },
  'missing verdict': c => { delete c.status; },
  'inconsistent verdict': c => { c.status = 'FAIL'; },
  'wrong ratio': c => { c.ratio = 1; },
  'missing derived evidence': c => { delete c.noKvStalls; },
  'invalid migration flag': c => { c.migrated = 'false'; },
  'reported migration contradicts counts': c => { c.cases[0].after.marker = 0; c.cases[0].after.total--; },
  'reported absence of stalls contradicts counts': c => { c.cases[1].pluginKvStalls = 1; },
};
for (const key of ['sourceVerified', 'pluginRunning', 'processesGone', 'portsFree']) {
  mutations['invalid ' + key] = c => { c.runs[2][key] = 'false'; };
}

for (const [label, mutate] of Object.entries(mutations)) {
  test('blocks ' + label, () => {
    const card = receipt(fixed);
    mutate(card);
    const verdict = evaluate(card);
    assert.equal(verdict.status, 'BLOCKED');
    assert.ok(verdict.reason);
    assert.equal(compare(receipt(old), card), 'BLOCKED');
  });
}

test('bad structures, non-finite numbers and swapped releases never pass', () => {
  for (const card of [null, [], {}, false, {stage: 'complete', runs: null}]) {
    assert.equal(evaluate(card).status, 'BLOCKED');
  }
  for (const field of ['cpuMs', 'start', 'end', 'windowMs', 'stalls', 'pluginKvStalls']) {
    const card = receipt(old);
    card.cases[0][field] = Infinity;
    assert.equal(evaluate(card).status, 'BLOCKED');
  }
  const legacy = receipt(old);
  legacy.preserved = 'true';
  assert.equal(evaluate(legacy).status, 'BLOCKED');
  assert.equal(compare(receipt(fixed), receipt(old)), 'BLOCKED');
});

function report(candidate, expected, legacy = receipt(old), args = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'journal-report-'));
  const root = join(cwd, 'stand-results');
  try {
    for (const [name, card] of [[old, legacy], [fixed, candidate]]) {
      if (card === undefined) continue;
      mkdirSync(join(root, name), {recursive: true});
      writeFileSync(join(root, name, 'card.json'), typeof card === 'string' ? card : JSON.stringify(card));
    }
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'report.mjs'), ...args], {
      cwd, env: {GITHUB_STEP_SUMMARY: join(cwd, 'summary')}, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, {BLOCKED: 2, FAIL: 1, PASS: 0}[expected]);
    assert.equal(result.stderr, '');
    const output = JSON.parse(readFileSync(join(root, 'card.json'), 'utf8'));
    assert.equal(output.status, expected);
    if (expected === 'BLOCKED') assert.ok(output.reason);
    assert.ok(readFileSync(join(cwd, 'summary'), 'utf8').includes(expected));
  } finally {
    rmSync(cwd, {recursive: true, force: true});
  }
}

test('accepts inclusive CPU limits and a one millisecond clock rounding difference', () => {
  report(receipt(fixed), 'PASS');
});

test('a measured regression with consistent evidence is FAIL, not BLOCKED', () => {
  const card = receipt(fixed);
  card.cases[1].cpuMs = 1510;
  card.ratio = 1.51;
  card.status = 'FAIL';
  report(card, 'FAIL');
});

test('real migration and stall failures stay FAIL when accurately reported', () => {
  const card = receipt(fixed);
  card.status = 'FAIL';
  card.cases[1].after = {...card.cases[1].before};
  card.migrated = false;
  assert.equal(compare(receipt(old), card), 'FAIL');
  const stalls = receipt(fixed);
  stalls.status = 'FAIL';
  stalls.cases[1].pluginKvStalls = 1;
  stalls.noKvStalls = false;
  assert.equal(compare(receipt(old), stalls), 'FAIL');
});

test('an indistinguishable control blocks the comparison', () => {
  const control = receipt(old);
  control.cases[0].cpuMs = 500;
  control.cases[1].cpuMs = 1000;
  report(receipt(fixed), 'BLOCKED', control);
});

for (const [name, input] of Object.entries({
  'missing file': undefined, 'invalid JSON': '{', 'unexpected shape': [], 'null': null,
})) {
  test('report writes a BLOCKED receipt for ' + name, () => report(input, 'BLOCKED'));
}
for (const name of ['missing release', 'wrong commit', 'absent start', 'absent end',
  'empty interval', 'invalid portsFree', 'absent after', 'wrong ratio']) {
  test('report blocks ' + name, () => {
    const card = receipt(fixed);
    mutations[name](card);
    report(card, 'BLOCKED');
  });
}
