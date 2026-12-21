import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {inspect, seed} from './journal.mjs';
import {defaultVersion, idleMs, readinessLimitMs, releases, score, warmupMs} from './verdict.mjs';

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    process.platform !== 'linux' || !process.env.RUNNER_TEMP || process.env.BB_SERVER_URL) {
  console.error('BLOCKED: requires an isolated GitHub-hosted Linux runner');
  process.exit(2);
}

const [pluginVersion, version = defaultVersion] = process.argv.slice(2);
const host = '127.0.0.1';
const dir = mkdtempSync(join(process.env.RUNNER_TEMP, 'stand-'));
const app = join(dir, 'node_modules/bb-app');
const repository = 'OXI-717/bb-plugins';
const tag = 'oxi-op/v' + pluginVersion;
const card = {status: 'BLOCKED', version, pluginVersion, start: Date.now(), cases: [], runs: []};
const env = {PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LANG: 'C.UTF-8', CI: 'true',
  BB_TELEMETRY: 'false', BB_SERVER_BIND_HOST: host};
const events = [];
const record = (stage, fields = {}) => {
  card.stage = stage;
  const event = {stage, at: Date.now(), ...fields};
  events.push(event);
  console.log(JSON.stringify(event));
  return event.at;
};

function command(file, args, {cwd = dir, timeout = 30000} = {}) {
  const result = spawnSync(file, args, {cwd, env, timeout, encoding: 'utf8', killSignal: 'SIGKILL'});
  if (result.status !== 0) {
    // No command output, raw logs or database contents in public artifacts.
    card.command = {tool: file === process.execPath ? 'cli' : file,
      exit: result.status, signal: result.signal, code: result.error?.code};
    throw new Error('command failed');
  }
  return result.stdout.trim();
}

async function until(test, ms) {
  const end = performance.now() + ms;
  do {
    if (await test()) return;
    await delay(200);
  } while (performance.now() < end);
  throw new Error('deadline');
}

function port(n = 0) {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('port timeout'));
    }, 3000);
    socket.once('close', () => clearTimeout(timer));
    socket.once('error', () => clearTimeout(timer));
    socket.on('error', reject);
    socket.listen(n, host, () => {
      const bound = socket.address().port;
      socket.close(() => resolve(bound));
    });
  });
}

function member(pid) {
  const line = readFileSync('/proc/' + pid + '/stat', 'utf8');
  // Field 2 is parenthesized and can contain whitespace.
  const fields = line.slice(line.lastIndexOf(')') + 2).split(' ');
  return {group: Number(fields[2]), start: fields[19], ticks: Number(fields[11]) + Number(fields[12])};
}

function cpuSample(server) {
  const sample = member(server.pid);
  if (sample.group !== server.group || sample.start !== server.start || !Number.isSafeInteger(sample.ticks)) {
    throw new Error('server identity changed');
  }
  return {ticks: sample.ticks, time: Date.now(), clock: performance.now()};
}

function stalls(data, start, end) {
  const logs = join(data, 'logs');
  const files = readdirSync(logs).filter(name => /^server\.\d+\.log$/.test(name));
  if (!files.length) throw new Error('missing server logs');
  const rows = [];
  for (const file of files) {
    for (const line of readFileSync(join(logs, file), 'utf8').split('\n')) {
      if (!line.includes('Event loop stalled')) continue;
      const row = JSON.parse(line);
      if (row.msg !== 'Event loop stalled' || row.time < start || row.time >= end) continue;
      const pluginKv = String(row.longestSynchronousWork ?? '').includes('plugin_kv');
      rows.push({time: row.time, delayMs: row.maxDelayMs, pluginKv});
    }
  }
  events.push(...rows.map(row => ({stage: 'stall', ...row})));
  return {stalls: rows.length, pluginKvStalls: rows.filter(r => r.pluginKv).length};
}

function groupAlive(pid) {
  try { process.kill(-pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function stop(child, ports, run) {
  if (child.pid && groupAlive(child.pid)) {
    process.kill(-child.pid, 'SIGTERM');
    try { await until(() => !groupAlive(child.pid), 10000); }
    catch {
      if (groupAlive(child.pid)) process.kill(-child.pid, 'SIGKILL');
      await until(() => !groupAlive(child.pid), 5000);
    }
  }
  run.processesGone = true;
  for (const n of ports) await port(n);
  run.portsFree = true;
}

async function request(path, ms) {
  const response = await fetch(env.BB_SERVER_URL + path, {redirect: 'error', signal: AbortSignal.timeout(ms)});
  if (!response.ok) throw new Error('request failed');
  return response.json();
}

function checkPlugin(starting = false, timeout = 30000) {
  const output = command(process.execPath, [join(app, 'dist/bb.js'), 'plugin', 'list', '--json'], {timeout});
  const row = JSON.parse(output).plugins.find(p => p.id === 'oxi-op');
  if (starting && row?.status === 'starting') return false;
  if (row?.version !== pluginVersion || !row.enabled || row.status !== 'running') {
    card.pluginStatus = row?.status ?? 'absent';
    throw new Error('wrong plugin version or status');
  }
  const required = ['completion-delivery'];
  if (pluginVersion === '0.1.21') required.push('journal-maintenance');
  if (!required.every(name => row.services.some(s => s.name === name && s.state === 'running'))) {
    card.serviceStates = required.map(name => row.services.find(s => s.name === name)?.state ?? 'absent');
    throw new Error('background service unavailable');
  }
  return true;
}

async function withServer(data, work) {
  const ports = [await port()];
  await until(async () => (ports[1] = await port()) !== ports[0], 3000);
  env.BB_DATA_DIR = data;
  env.BB_SERVER_URL = 'http://' + host + ':' + ports[0];
  const run = {};
  card.runs.push(run);
  run.start = Date.now();
  const started = performance.now();
  const child = spawn(process.execPath, [join(app, 'dist/bb-app.js'), 'start', '--data-dir', data,
    '--server-bind-host', host, '--server-port', String(ports[0]), '--host-daemon-port', String(ports[1]),
    '--no-in-app-updates'], {env, cwd: dir, stdio: 'ignore', detached: true});
  child.on('error', () => { run.spawnFailed = true; });
  try {
    await until(async () => {
      if (child.exitCode !== null || child.signalCode || run.spawnFailed) throw new Error('launcher exited');
      try { return (await request('/health', 600)).ok === true; } catch { return false; }
    }, 89000);
    run.readyMs = Math.round(performance.now() - started);
    run.readyAt = Date.now();
    run.serverVersion = (await request('/api/v1/system/version', 15000)).currentVersion;
    if (run.serverVersion !== version) throw new Error('wrong server version');

    const listeners = command('ss', ['-H', '-ltnp']).split('\n')
      .map(line => ({address: line.trim().split(/\s+/)[3], pid: Number(/pid=(\d+)/.exec(line)?.[1])}))
      .filter(({address}) => ports.some(p => address.endsWith(':' + p)));
    const listener = listeners.find(s => s.address === host + ':' + ports[0]);
    if (!listener?.pid || listeners.some(s => !s.address.startsWith(host + ':'))) throw new Error('unexpected bind');
    const server = {pid: listener.pid, group: child.pid, start: member(listener.pid).start};
    cpuSample(server);
    await work(server, started + readinessLimitMs);
    checkPlugin();
    const source = JSON.parse(command(process.execPath, [join(app, 'dist/bb.js'),
      'plugin', 'source', 'oxi-op', '--json']));
    if (source.resolvedTag !== tag || source.subdirectory !== 'plugins/oxi-op' ||
        source.history[0]?.version !== card.commit) throw new Error('installed source mismatch');
    run.sourceVerified = true;
    run.pluginRunning = true;
    run.versionAfter = (await request('/api/v1/system/version', 15000)).currentVersion;
    if (run.versionAfter !== version) throw new Error('version changed');
  } finally {
    await stop(child, ports, run);
    run.end = Date.now();
  }
}

async function measure(size, hz) {
  const data = join(dir, 'data-' + size);
  const result = {size};
  card.cases.push(result);
  record('install', {size});
  await withServer(data, async () => {
    const source = 'git:https://github.com/' + repository + '.git@semver:oxi-op/:' + pluginVersion;
    command(process.execPath, [join(app, 'dist/bb.js'), 'plugin', 'install', source,
      '--subdirectory', 'plugins/oxi-op', '--yes'], {timeout: 90000});
  });

  record('seed', {size});
  result.before = seed(data, size);
  const {total, actions, display, marker, recent} = result.before;
  if (total !== size || display !== size / 20 || actions !== size - display || marker || recent) {
    throw new Error('incomplete seed');
  }

  record('restart', {size});
  await withServer(data, async (server, deadline) => {
    // The health endpoint can answer while BB is still loading plugins.
    // Only the transient starting state may wait; never retry a failed service.
    await until(() => checkPlugin(true, Math.max(1, Math.min(30000, Math.floor(deadline - performance.now())))),
      deadline - performance.now());
    if (performance.now() >= deadline) throw new Error('plugin readiness timeout');
    result.warmupStart = record('warmup', {size});
    await delay(warmupMs);
    record('idle', {size});
    const from = cpuSample(server);
    await delay(idleMs);
    const to = cpuSample(server);
    result.windowMs = Math.round(to.clock - from.clock);
    result.cpuMs = (to.ticks - from.ticks) * 1000 / hz;
    result.start = from.time;
    result.end = to.time;
    record('sample', {size, windowMs: result.windowMs, cpuMs: result.cpuMs});
  });
  // Read only after shutdown so buffered log records are included.
  Object.assign(result, stalls(data, result.start, result.end));
  result.after = inspect(data);
  record('journal', {size, ...result.after});
}

async function replay() {
  record('release');
  if (![pluginVersion, version].every(v => /^\d+\.\d+\.\d+$/.test(v))) throw new Error('invalid version');
  const repo = {cwd: process.cwd()};
  // Anonymous REST requests share a rate limit on hosted runners. Require the
  // public release header, not just a Git ref or text in the release notes.
  const url = 'https://github.com/' + repository + '/releases/tag/' + tag;
  const response = await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: {'Accept-Language': 'en'}});
  card.releaseHttp = response.status;
  if (response.status === 404) {
    record('missing-release');
    return;
  }
  if (!response.ok) throw new Error('release lookup failed');
  const page = (await response.text()).replace(/\s+/g, ' ');
  const [title, details] = page.split(' released this ', 2);
  const header = details?.split('<code ', 1)[0] ?? '';
  card.commit = command('git', ['rev-parse', '--verify', 'refs/tags/' + tag + '^{commit}'], repo);
  if (!header.startsWith('<relative-time') || !header.includes('octicon-lock') ||
      !/Immutable\s+<span class="sr-only">release\./.test(header) ||
      !header.includes('href="/' + repository + '/tree/' + tag + '"') ||
      !header.includes('href="/' + repository + '/commit/' + card.commit + '"') ||
      /pre-release/i.test(title) || card.commit !== releases.get(pluginVersion)) {
    throw new Error('unexpected release');
  }
  card.immutable = true;

  record('package');
  command('npm', ['install', '--no-fund', '--no-audit', '--prefix', dir, 'bb-app@' + version], {timeout: 90000});
  card.packageVersion = JSON.parse(readFileSync(join(app, 'package.json'))).version;
  if (card.packageVersion !== version) throw new Error('package version mismatch');
  const hz = Number(command('getconf', ['CLK_TCK']));
  if (!Number.isSafeInteger(hz) || hz <= 0) throw new Error('unknown clock frequency');
  for (const size of [15000, 60000]) await measure(size, hz);
  record('complete');
}

try {
  await replay();
} catch (error) {
  card.failure = error.code ?? (error.message.length < 50 && /^[a-z_ ]+$/.test(error.message)
    ? error.message : error.name);
} finally {
  try {
    rmSync(dir, {recursive: true, force: true, maxRetries: 2});
  } catch {
    card.status = 'BLOCKED';
  }
  card.directoryRemoved = !existsSync(dir);
  card.end = Date.now();
  Object.assign(card, score(card, version));
  mkdirSync('stand-results', {recursive: true});
  writeFileSync('stand-results/events.jsonl', events.map(row => JSON.stringify(row)).join('\n') + '\n');
  writeFileSync('stand-results/card.json', JSON.stringify(card, null, 2));
  console.log(JSON.stringify(card));
  process.exitCode = {PASS: 0, FAIL: 1, BLOCKED: 2}[card.status];
}
