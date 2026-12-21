export function evaluate(card) {
  const {pluginVersion, cases, runs, version} = card;
  if (card.stage !== 'complete' || !card.directoryRemoved || card.packageVersion !== version ||
      !card.immutable || !['0.1.20', '0.1.21'].includes(pluginVersion) ||
      runs.length !== 4 || runs.some(run => !run.portsFree || !run.processesGone ||
        !run.pluginRunning || !run.sourceVerified || run.serverVersion !== version || run.versionAfter !== version) ||
      cases.length !== 2 || cases.some((row, i) => row.size !== [15000, 60000][i] ||
        !Number.isFinite(row.cpuMs) || row.cpuMs <= 0 ||
        !Number.isInteger(row.windowMs) || Math.abs(row.windowMs - 180000) > 1000 ||
        !Number.isInteger(row.stalls) || row.stalls < 0 ||
        !Number.isInteger(row.pluginKvStalls) || row.pluginKvStalls < 0 || row.pluginKvStalls > row.stalls ||
        row.before.total !== row.size || row.before.marker !== 0 || row.before.recent !== 0 ||
        row.before.display !== row.size / 20 || row.before.actions !== row.size - row.before.display)) {
    return {status: 'BLOCKED', reason: 'incomplete measurement'};
  }
  const ratio = cases[1].cpuMs / cases[0].cpuMs;
  if (pluginVersion === '0.1.20') {
    // This is a negative control: success means we caught the regression.
    const preserved = cases.every(row => row.after.actions === row.before.actions &&
      row.after.display === row.before.display && !row.after.marker && !row.after.recent);
    return {status: !preserved ? 'BLOCKED' : ratio >= 2 ? 'PASS' : 'FAIL',
      ratio, preserved, regressionReproduced: ratio >= 2};
  }
  const migrated = cases.every(row => row.after.marker === 1 && row.after.display === 0 && row.after.recent > 0);
  const noKvStalls = cases.every(row => row.pluginKvStalls === 0);
  return {status: ratio <= 1.5 && migrated && noKvStalls ? 'PASS' : 'FAIL', ratio, migrated, noKvStalls};
}

export function compare(legacy, fixed) {
  const control = evaluate(legacy);
  const candidate = evaluate(fixed);
  if (legacy.pluginVersion !== '0.1.20' || fixed.pluginVersion !== '0.1.21' ||
      legacy.version !== fixed.version || [control, candidate].some(r => r.status === 'BLOCKED') ||
      legacy.cases.every((row, i) => row.cpuMs <= fixed.cases[i].cpuMs)) {
    return 'BLOCKED';
  }
  return [legacy, fixed, control, candidate].every(r => r.status === 'PASS') ? 'PASS' : 'FAIL';
}
