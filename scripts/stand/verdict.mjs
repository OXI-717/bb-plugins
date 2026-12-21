export const defaultVersion = '0.52.0';
export const releases = new Map([
  ['0.1.20', '8bb0c1b9b9dc16de46b03cf4833bf0efc1e81182'],
  ['0.1.21', 'e60b9d8f70d05dab8844c488fddf1e1ac214d336'],
]);

const blocked = reason => ({status: 'BLOCKED', reason});
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));
const count = value => Number.isSafeInteger(value) && value >= 0;
export const warmupMs = 60000;
export const idleMs = 180000;
export const readinessLimitMs = 90000;
const clockTolerance = 2; // independent Date.now() and rounded performance.now() readings
const validWindow = ms => Number.isSafeInteger(ms) && ms >= idleMs && ms <= idleMs + 1000;
const timestamp = value => count(value) && value > 0;

function validCounts(stats) {
  const keys = ['total', 'actions', 'display', 'recent', 'marker'];
  return only(stats, keys) && keys.every(key => count(stats[key])) &&
    stats.marker <= 1 && stats.total >= stats.actions + stats.display + stats.recent + stats.marker;
}

function checkCase(row, size) {
  if (!only(row, ['size', 'warmupStart', 'start', 'end', 'windowMs', 'cpuMs', 'stalls', 'pluginKvStalls', 'before', 'after']) ||
      row.size !== size) return 'invalid sample structure or size';
  const {start, end, windowMs, cpuMs, stalls, pluginKvStalls, before, after} = row;
  // Wall clock endpoints and the rounded monotonic duration are sampled independently.
  if (!timestamp(start) || !timestamp(end) || !validWindow(end - start) ||
      !validWindow(windowMs) || Math.abs(end - start - windowMs) > clockTolerance) return 'invalid sample interval';
  if (!Number.isFinite(cpuMs) || cpuMs <= 0 || cpuMs > Number.MAX_SAFE_INTEGER) return 'invalid CPU sample';
  if (!count(stalls) || !count(pluginKvStalls) || pluginKvStalls > stalls) return 'invalid stall counts';
  if (!validCounts(before) || before.total !== size || before.marker !== 0 || before.recent !== 0 ||
      before.display !== size / 20 || before.actions !== size - before.display) return 'invalid seed counts';
  // The fixture uses 31 sessions. In addition to the counted key families,
  // migration can add at most one recent-action index per session.
  if (!validCounts(after) || after.actions > before.actions || after.display > before.display ||
      after.recent > 31 || after.total > after.actions + after.display + after.recent + after.marker + 31) {
    return 'invalid post-run counts';
  }
}

function checkTimeline(card) {
  const {cases, runs} = card;
  // Original receipts only bounded the two idle samples. Even on that format,
  // both starts for a size and its warmup must fit before its sample.
  const timed = 'start' in card || 'end' in card || cases.some(row => 'warmupStart' in row) ||
    runs.some(run => 'start' in run || 'readyAt' in run || 'end' in run);
  if (timed && (!timestamp(card.start) || !timestamp(card.end))) return 'missing replay bounds';
  let previousEnd = timed ? card.start : 0;
  let minimum = 0;
  for (const [i, row] of cases.entries()) {
    const install = runs[2 * i];
    const measure = runs[2 * i + 1];
    const setup = install.readyMs + measure.readyMs + warmupMs;
    if (row.start - previousEnd < setup) return row.size + ': insufficient time for both starts and warmup';
    minimum += setup + row.windowMs;
    if (!timed) {
      previousEnd = row.end;
      continue;
    }

    for (const run of [install, measure]) {
      if (![run.start, run.readyAt, run.end].every(timestamp) || run.start < previousEnd ||
          run.readyAt <= run.start || run.readyAt > run.end || run.end - run.start < run.readyMs ||
          Math.abs(run.readyAt - run.start - run.readyMs) > clockTolerance) {
        return row.size + ': inconsistent launch order or readiness';
      }
      previousEnd = run.end;
    }
    if (!timestamp(row.warmupStart) || row.warmupStart < measure.readyAt ||
        row.warmupStart - measure.start > readinessLimitMs + clockTolerance ||
        row.start - row.warmupStart < warmupMs || row.end > measure.end ||
        measure.end - measure.start < measure.readyMs + warmupMs + row.windowMs) {
      return row.size + ': warmup or idle window outside measurement run';
    }
  }
  if (timed && (card.end < previousEnd || card.end - card.start < minimum)) {
    return 'insufficient replay duration';
  }
}

// The producer scores raw measurements before the derived fields exist.
export function score(card, expectedVersion = defaultVersion) {
  if (!record(card) || card.stage !== 'complete' || 'failure' in card || 'command' in card ||
      'pluginStatus' in card || 'serviceStates' in card) return blocked('incomplete replay');
  const {pluginVersion, cases, runs, version} = card;
  if (!releases.has(pluginVersion) || card.commit !== releases.get(pluginVersion) ||
      card.releaseHttp !== 200 || card.immutable !== true) return blocked('unverified release or commit');
  if (typeof version !== 'string' || version !== expectedVersion || card.packageVersion !== version ||
      !/^\d+\.\d+\.\d+$/.test(version)) return blocked('unexpected BB package version');
  if (card.directoryRemoved !== true) return blocked('directory cleanup not confirmed');
  if (!Array.isArray(runs) || runs.length !== 4) return blocked('expected four server runs');
  for (const run of runs) {
    if (!only(run, ['start', 'readyAt', 'end', 'readyMs', 'serverVersion', 'versionAfter', 'pluginRunning', 'sourceVerified',
      'portsFree', 'processesGone']) || !count(run.readyMs) || run.readyMs < 1 ||
        run.readyMs > readinessLimitMs) return blocked('invalid server readiness');
    if (run.serverVersion !== version || run.versionAfter !== version ||
        run.pluginRunning !== true || run.sourceVerified !== true) return blocked('unverified server or plugin');
    if (run.portsFree !== true || run.processesGone !== true) return blocked('server cleanup not confirmed');
  }
  if (!Array.isArray(cases) || cases.length !== 2) return blocked('expected two samples');
  for (const [index, size] of [15000, 60000].entries()) {
    const invalid = checkCase(cases[index], size);
    if (invalid) return blocked(size + ': ' + invalid);
  }
  const timingError = checkTimeline(card);
  if (timingError) return blocked(timingError);
  const ratio = cases[1].cpuMs / cases[0].cpuMs;
  if (!Number.isFinite(ratio) || ratio <= 0) return blocked('invalid CPU ratio');
  if (pluginVersion === '0.1.20') {
    // This is a negative control: success means we caught the regression.
    const preserved = cases.every(({before, after}) => after.total === before.total &&
      after.actions === before.actions && after.display === before.display && after.marker === 0 && after.recent === 0);
    if (!preserved) return blocked('legacy journal changed');
    return {status: ratio >= 2 ? 'PASS' : 'FAIL', ratio, preserved, regressionReproduced: ratio >= 2};
  }
  const migrated = cases.every(row => row.after.marker === 1 && row.after.display === 0 && row.after.recent > 0);
  const noKvStalls = cases.every(row => row.pluginKvStalls === 0);
  return {status: ratio <= 1.5 && migrated && noKvStalls ? 'PASS' : 'FAIL', ratio, migrated, noKvStalls};
}

// A stored receipt must also agree with its independently recomputed verdict.
export function evaluate(card, expectedVersion = defaultVersion) {
  const result = score(card, expectedVersion);
  if (result.status === 'BLOCKED') return result;
  // Only fully checked fields may be copied into the published report.
  if (!only(card, ['start', 'end', 'version', 'packageVersion', 'pluginVersion', 'stage', 'commit', 'releaseHttp',
    'immutable', 'directoryRemoved', 'runs', 'cases', ...Object.keys(result)])) {
    return blocked('unexpected receipt fields');
  }
  for (const [field, value] of Object.entries(result)) {
    if (card[field] !== value) return blocked('missing or inconsistent ' + field);
  }
  return result;
}

export function comparison(legacy, fixed, expectedVersion = defaultVersion, requireTimeline = false) {
  for (const [card, expected] of [[legacy, '0.1.20'], [fixed, '0.1.21']]) {
    const result = evaluate(card, expectedVersion);
    if (result.status === 'BLOCKED') return blocked(expected + ': ' + result.reason);
    if (card.pluginVersion !== expected) return blocked('wrong release in ' + expected + ' slot');
  }
  // Never downgrade the current CI run to the historical, sample-only format.
  if (('start' in legacy) !== ('start' in fixed) || (requireTimeline && !('start' in legacy))) {
    return blocked('missing or mixed replay timelines');
  }
  if (legacy.cases.every((row, i) => row.cpuMs <= fixed.cases[i].cpuMs)) {
    return {...blocked('negative control indistinguishable'), legacy, fixed};
  }
  return {status: legacy.status === 'PASS' && fixed.status === 'PASS' ? 'PASS' : 'FAIL', legacy, fixed};
}

export function compare(legacy, fixed) {
  return comparison(legacy, fixed).status;
}
