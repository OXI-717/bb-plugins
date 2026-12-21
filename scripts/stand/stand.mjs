import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    process.platform !== 'linux' || !process.env.RUNNER_TEMP || process.env.BB_SERVER_URL) {
  console.error('BLOCKED: requires an isolated GitHub-hosted Linux runner');
  process.exit(2);
}

const version = '0.52.0';
const host = '127.0.0.1';
const dir = mkdtempSync(join(process.env.RUNNER_TEMP, 'stand-'));
const data = join(dir, 'data');
const app = join(dir, 'node_modules/bb-app');
const card = {status: 'BLOCKED', version};
const env = {PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LANG: 'C.UTF-8', CI: 'true',
  BB_DATA_DIR: data, BB_TELEMETRY: 'false', BB_SERVER_BIND_HOST: host};
const ports = [];
let child, origin;

function command(file, args, timeout = 30000) {
  const result = spawnSync(file, args, {cwd: dir, env, timeout, encoding: 'utf8', killSignal: 'SIGKILL'});
  if (result.status !== 0) {
    // The launcher and CLI can print sensitive fields. Never upload their raw output.
    const diagnostic = (result.stderr || result.stdout || '').replace(/\x1b\[[\d;]*m/g, '')
      .split('\n').filter(line => line && !/token|secret|password|key|auth|cookie|https?:|@/i.test(line))
      .map(line => line.replace(/\/\S+/g, '<path>').replace(/[\w-]{25,}/g, '<id>')).slice(-4);
    card.command = {exit: result.status, signal: result.signal, code: result.error?.code, diagnostic};
    throw new Error('command failed');
  }
  return result.stdout;
}

function port(n = 0) {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.on('error', reject);
    socket.listen(n, host, () => {
      const bound = socket.address().port;
      socket.close(() => resolve(bound));
    });
  });
}

async function until(test, ms) {
  const end = performance.now() + ms;
  do {
    if (await test()) return;
    await delay(200);
  } while (performance.now() < end);
  throw new Error('deadline');
}

async function get(path, ms = 10000) {
  const response = await fetch(origin + path, {redirect: 'error', signal: AbortSignal.timeout(ms)});
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

function groupAlive() {
  try { process.kill(-child.pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

function logRows() {
  const logs = join(data, 'logs');
  const files = readdirSync(logs).filter(name => /^server\.\d+\.log$/.test(name));
  return files.flatMap(file => readFileSync(join(logs, file), 'utf8').split('\n').flatMap(line => {
    if (!line.includes('Event loop stalled')) return [];
    try { return [JSON.parse(line)]; } catch { return []; }
  })).filter(row => row.msg === 'Event loop stalled');
}

async function start() {
  const started = performance.now();
  child = spawn(process.execPath, [join(app, 'dist/bb-app.js'), 'start', '--data-dir', data,
    '--server-bind-host', host, '--server-port', String(ports[0]), '--host-daemon-port', String(ports[1]),
    '--no-in-app-updates'], {env, cwd: dir, stdio: 'ignore', detached: true});
  child.on('error', error => {card.spawnError = error.code;});
  await until(async () => {
    if (child.exitCode !== null || child.signalCode || card.spawnError) throw new Error('launcher exited');
    try { return (await get('/health', 600)).ok === true; } catch { return false; }
  }, 89000);
  card.readyMs = Math.round(performance.now() - started);
  card.serverVersion = (await get('/api/v1/system/version', 15000)).currentVersion;
  if (card.serverVersion !== version) throw new Error('wrong server version');
  const listeners = command('ss', ['-H', '-ltn']).trim().split('\n').map(l => l.split(/\s+/)[3])
    .filter(address => ports.some(p => address.endsWith(':' + p)));
  if (!listeners.includes(host + ':' + ports[0]) || !listeners.every(s => s.startsWith(host + ':'))) {
    throw new Error('unexpected bind');
  }
  card.loopbackListeners = listeners.length;
}

async function stop() {
  if (child?.pid && groupAlive()) {
    process.kill(-child.pid, 'SIGTERM');
    try { await until(() => !groupAlive(), 10000); }
    catch {
      if (groupAlive()) process.kill(-child.pid, 'SIGKILL');
      await until(() => !groupAlive(), 5000);
    }
  }
  for (const n of ports) await port(n);
  card.processesGone = true;
  card.portsFree = true;
}

function cli(...args) {
  return command(process.execPath, [join(app, 'dist/bb.js'), 'plugin', ...args], 60000);
}

async function probe() {
  card.stage = 'package';
  command('npm', ['install', '--no-fund', '--no-audit', '--prefix', dir, 'bb-app@' + version], 90000);
  card.packageVersion = JSON.parse(readFileSync(join(app, 'package.json'))).version;
  ports.push(await port());
  do { ports[1] = await port(); } while (ports[0] === ports[1]);
  origin = 'http://' + host + ':' + ports[0];
  env.BB_SERVER_URL = origin;
  card.stage = 'start';
  await start();

  card.stage = 'local install';
  const plugin = join(dir, 'probe');
  mkdirSync(plugin);
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({
    name: 'bb-plugin-loop-probe', version: '0.1.0', type: 'module',
    engines: {bb: '>=0.52.0', bbPluginSdk: '>=0.6.0'},
    bb: {name: 'Loop probe', description: 'Synthetic diagnostics check', branding: {icon: 'Zap'}, server: './server.ts'},
  }));
  writeFileSync(join(plugin, 'server.ts'), `
    export default function plugin(bb) {
      bb.http.route('GET', '/measure', () => {
        const start = Date.now();
        const end = performance.now() + 1000;
        while (performance.now() < end) {}
        return Response.json({start, end: Date.now()});
      });
    }
  `);
  cli('install', plugin, '--yes');
  card.stage = 'plugin list';
  const row = JSON.parse(cli('list', '--json')).plugins.find(p => p.id === 'loop-probe');
  card.pluginStatus = row?.status ?? 'absent';
  if (!row?.enabled || row.status !== 'running') throw new Error('plugin not running');

  card.stage = 'stall';
  const sample = await get('/api/v1/plugins/loop-probe/http/measure');
  card.blockMs = sample.end - sample.start;
  await until(() => {
    const row = logRows().find(r => r.time >= sample.end && r.time <= sample.end + 6500 && r.maxDelayMs >= 900);
    if (row) card.delayMs = row.maxDelayMs;
    return row;
  }, 11000);
  card.versionAfter = (await get('/api/v1/system/version', 15000)).currentVersion;
  if (card.versionAfter !== version || card.packageVersion !== version) throw new Error('version changed');
  card.stage = 'complete';
  card.status = 'PASS';
}

try {
  await probe();
} catch (error) {
  card.failure = /^(command failed|deadline|launcher exited|HTTP \d+|wrong server version|plugin not running|unexpected bind|version changed)$/.test(error.message)
    ? error.message : error.code ?? error.name;
} finally {
  try { await stop(); } catch { card.status = 'BLOCKED'; card.cleanupFailed = true; }
  rmSync(dir, {recursive: true, force: true});
  card.directoryRemoved = !existsSync(dir);
  mkdirSync('stand-results', {recursive: true});
  writeFileSync('stand-results/card.json', JSON.stringify(card, null, 2));
  console.log(JSON.stringify(card));
  process.exitCode = card.status === 'PASS' ? 0 : 2;
}
