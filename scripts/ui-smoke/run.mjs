import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {extname, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {attempt} from './browser.mjs';

const started = performance.now();
const {values, positionals} = parseArgs({
  allowPositionals: true,
  options: {engine: {type: 'string', default: 'chromium'}, theme: {type: 'string', default: 'all'},
    receipts: {type: 'string'}},
});
const [plugin] = positionals;
const {engine, theme: part} = values;
if (positionals.length !== 1 || !/^[a-z0-9][a-z0-9-]*$/.test(plugin) ||
    !['chromium', 'webkit'].includes(engine) || !['all', 'light', 'dark'].includes(part)) {
  console.error('run.mjs <plugin> [--engine chromium|webkit] [--theme all|light|dark] [--receipts DIR]');
  process.exit(2);
}

const root = resolve(import.meta.dirname, '../..');
const cwd = resolve(root, 'plugins', plugin);
const receipts = resolve(values.receipts ?? resolve(root, '.task-runner/ui-smoke', plugin, engine, ...(part === 'all' ? [] : [part])));
const card = {plugin, engine, theme: part, status: 'BLOCKED', scenarios: []};
const types = {'.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript'};
let browser, server, stage = 'setup';

async function serve(spec) {
  // Serve exactly the bytes covered by the receipt, never arbitrary checkout paths.
  const assets = new Map();
  const hash = createHash('sha256');
  for (const name of [...spec.assets].sort()) {
    if (!/^[\w.-]+\.(js|html|css)$/.test(name)) throw new Error('Invalid asset');
    const data = await readFile(resolve(cwd, spec.directory, name));
    hash.update(name + ':' + data.length + ':').update(data);
    assets.set('/' + name, data);
  }
  card.sha256 = hash.digest('hex');
  if (!assets.has('/index.html')) throw new Error('No index');
  server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    const name = path === '/' ? '/index.html' : path;
    if (path === '/favicon.ico') return res.writeHead(204).end();
    if (req.method !== 'GET' || !assets.has(name)) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Type': types[extname(name)] + '; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
      'X-DNS-Prefetch-Control': 'off',
    });
    res.end(assets.get(name));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function run() {
  card.commit = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();
  stage = 'manifest';
  const spec = JSON.parse(await readFile(resolve(cwd, 'preview/smoke.json'), 'utf8'));
  const {checks} = await import(pathToFileURL(resolve(cwd, 'preview/checks.mjs')));
  // CI can run the two themes apart, so a third one would run nowhere.
  if (!spec.scenarios.length || !spec.screens.length || [...spec.themes].sort().join() !== 'dark,light' ||
      spec.canaries.map(c => c.failure).sort().join() !== 'overflow,pageerror' ||
      spec.scenarios.some(s => s.failure || !s.expect)) throw new Error('Incomplete manifest');
  const themes = spec.themes.filter(theme => part === 'all' || theme === part);
  stage = 'build';
  const [command, ...args] = spec.build;
  execFileSync(command, args, {cwd, timeout: 30000, stdio: 'pipe'});
  stage = 'server';
  const origin = await serve(spec);
  stage = 'browser';
  const pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
  browser = await pw[engine].launch({timeout: 15000});
  card.version = browser.version();

  async function record(scenario, screen, theme) {
    const row = {name: scenario.name, screen, theme, status: 'BLOCKED', assertions: 0, errors: []};
    card.scenarios.push(row);
    const tryOnce = async suffix => {
      const screenshot = card.scenarios.length + suffix + '.png';
      const result = await attempt(browser, origin, spec, scenario, screen, theme, checks,
        resolve(receipts, screenshot));
      return {...result, screenshot};
    };
    Object.assign(row, await tryOnce(''));
    if (row.status === 'BLOCKED') throw new Error('Browser unavailable');
    if (!scenario.failure && row.status === 'FAIL') {
      row.retry = await tryOnce('-retry');
      if (row.retry.status === 'BLOCKED') throw new Error('Browser unavailable');
      row.unstable = row.retry.status === 'PASS';
    }
    console.log(row.name, screen.width, theme, row.status, row.errors.join('; '),
      row.unstable ? 'unstable' : '');
    return row;
  }

  stage = 'canaries';
  for (const scenario of spec.canaries) {
    const row = await record(scenario, spec.screens[0], themes[0]);
    row.expectedFailure = scenario.failure;
    if (row.status !== 'FAIL' || !row.errors.some(e => e.startsWith(scenario.failure))) {
      console.error('Blind runner: missing expected ' + scenario.failure);
      return 3;
    }
  }
  stage = 'scenarios';
  for (const screen of spec.screens) {
    for (const theme of themes) {
      for (const scenario of spec.scenarios) {
        const row = await record(scenario, screen, theme);
        if (row.status !== 'PASS' || !row.assertions) return 1;
      }
    }
  }
  return 0;
}

try {
  await mkdir(receipts, {recursive: true});
  process.exitCode = await run();
  card.status = process.exitCode ? 'FAIL' : 'PASS';
} catch {
  process.exitCode = 2;
  card.blockedAt = stage;
  console.error('BLOCKED:', stage);
} finally {
  await browser?.close();
  if (server?.listening) await new Promise(done => server.close(done));
  card.elapsedMs = Math.round(performance.now() - started);
  await writeFile(resolve(receipts, 'card.json'), JSON.stringify(card, null, 2) + '\n');
  const canaries = card.scenarios.filter(row => row.expectedFailure).length;
  console.log(plugin, engine, part, card.status, card.scenarios.length - canaries + ' scenarios,',
    canaries + ' canaries,', card.elapsedMs + ' ms');
}
