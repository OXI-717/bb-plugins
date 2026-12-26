#!/usr/bin/env node
// For ACP clients that only support Bearer or x-api-key. A per-launch key
// authenticates the child to this listener. Only the BB hop uses the pool key.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import path from 'node:path';
import { homedir } from 'node:os';
import { pipeline } from 'node:stream/promises';

const kimi = ['kimi', 'OXI_KIMI_BASE_URL', 'KIMI_API_KEY', ['messages', 'messages/count_tokens']];
const chat = ['chat/completions', 'responses', 'models'];
const routes = new Map([
  ['grok', ['grok', 'GROK_CLI_CHAT_PROXY_BASE_URL', 'XAI_API_KEY', [...chat, 'settings', 'feedback/config', 'user']]],
  ['opencode-go', ['opencode-go', 'OXI_OPENCODE_GO_BASE_URL', 'OPENCODE_API_KEY', [...chat, 'messages']]],
  ['opencode-opendesign', ['opendesign', 'OXI_OPENDESIGN_BASE_URL', 'OPENDESIGN_API_KEY', [...chat, 'messages']]],
  ['opencode-zai', ['zai', 'OXI_ZAI_BASE_URL', 'ZAI_API_KEY', chat]],
  ['opencode-neuraldeep', ['neuraldeep', 'OXI_NEURALDEEP_BASE_URL', 'NEURALDEEP_API_KEY', ['chat/completions', 'models']]],
  ['opencode-kimi', kimi],
  ['opencode-kimi-highspeed', kimi],
]);

function refuse() {
  console.error('Pool transport configuration refused.');
  process.exit(1);
}

const [cli, ...args] = process.argv.slice(2);
if (!cli || !path.isAbsolute(cli) || process.env.NODE_DEBUG) refuse();
const grok = path.basename(cli) === 'grok';
if (grok) {
  if (args[0] !== 'agent' || !args.includes('stdio')) refuse();
} else if (path.basename(cli) !== 'opencode-route' || args[0] !== '--pool-only' || args[1] === 'grok') {
  refuse();
}
const route = routes.get(grok ? 'grok' : args[1]);
if (!route) refuse();
const [mount, urlVar, keyVar, suffixes] = route;
const origin = process.env.BB_SERVER_URL;
const token = process.env[keyVar];
const base = '/api/v1/plugins/account-pool-balanced/http/' + mount;
if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(origin ?? '') ||
    process.env[urlVar] !== origin + base + '/v1' ||
    !/^[A-Za-z0-9_-]{43}$/u.test(token ?? '')) refuse();
const port = Number(origin.split(':').at(-1));
if (port > 65535) refuse();

const localKey = randomBytes(32).toString('base64url');
// Only what belongs to one connection, or to the key of this launcher, stops here. Everything else
// goes on as it came: Pooler applies the list that all providers share (src/forward-headers.ts).
const CONNECTION = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'content-length'];
const passing = (headers, dropped) => {
  const named = String(headers.connection ?? '').toLowerCase().split(',').map(name => name.trim());
  const stopped = new Set([...CONNECTION, ...named, ...dropped]);
  return Object.entries(headers).filter(([name, value]) => !stopped.has(name) && !name.startsWith('x-bb-') && !String(value).includes(localKey));
};
const paths = new Set(suffixes.map(suffix => '/v1/' + suffix));
const server = createServer(async (req, res) => {
  const fail = status => {
    if (res.headersSent) res.destroy();
    else res.writeHead(status, {connection: 'close'}).end();
  };
  const authorization = req.headersDistinct.authorization;
  const apiKey = req.headersDistinct['x-api-key'];
  if (req.headers['x-bb-account-pool-token'] !== undefined ||
      (!authorization && !apiKey) ||
      (authorization && (authorization.length !== 1 || authorization[0] !== 'Bearer ' + localKey)) ||
      (apiKey && (apiKey.length !== 1 || apiKey[0] !== localKey))) return fail(401);

  const [pathname] = req.url.split('?', 1);
  if (!paths.has(pathname) || !['GET', 'POST'].includes(req.method)) return fail(404);
  if (req.url.includes(localKey) || req.url.includes(token)) return fail(400);
  const headers = Object.fromEntries(passing(req.headers, ['host', 'expect', 'authorization', 'x-api-key', 'cookie']));
  headers['x-bb-account-pool-token'] = token;
  // Pin both authority and mount. Never follow redirects, forward the
  // caller's Host or use a process-wide proxy for the loopback connection.
  let upstream;
  try {
    upstream = request({
      hostname: '127.0.0.1', port, agent: false, method: req.method, path: base + req.url, headers,
    });
    res.once('close', () => upstream.destroy());
    const response = once(upstream, 'response');
    const [[incoming]] = await Promise.all([response, pipeline(req, upstream)]);
    if (incoming.statusCode >= 300 && incoming.statusCode < 400) {
      incoming.destroy();
      return fail(502);
    }
    // The bytes go on as they are, so their coding does too. Marks of Pooler are for this machine.
    for (const [name, value] of passing(incoming.headers, ['set-cookie'])) res.setHeader(name, value);
    for (const name of ['x-bb-pool-error', 'x-bb-pool-request-id']) {
      if (incoming.headers[name]) res.setHeader(name, incoming.headers[name]);
    }
    res.writeHead(incoming.statusCode);
    await pipeline(incoming, res);
  } catch {
    upstream?.destroy();
    fail(502);
  }
});

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const localUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  const env = { ...process.env, [keyVar]: localKey, [urlVar]: localUrl };
  // With an API key newer versions of Grok take this address and not the other one.
  if (grok) env.GROK_XAI_API_BASE_URL = localUrl;
  if (mount === 'opencode-go') {
    // OpenCode can prefer a saved connection over the launch key. Keep its
    // session database across launches without importing interactive logins.
    const data = env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share');
    if (!path.isAbsolute(data)) refuse();
    env.XDG_DATA_HOME = path.join(data, 'bb-pool-opencode-go');
    // BB uses the OpenCode v2 API to read and update ACP session permissions.
    // A shared background server still sees the interactive session database.
    if (args[2] === 'api' && !args.includes('--standalone')) args.push('--standalone');
  }
  // Refuse duplicated credentials (for example in inherited inline config).
  if ([cli, ...args, ...Object.values(env)].some(value => value?.includes(token))) refuse();
  const child = spawn(cli, args, { env, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => child.kill(signal));
  }
  const [code] = await once(child, 'exit');
  process.exitCode = code ?? 1;
} catch {
  console.error('Pool transport launch failed.');
  process.exitCode = 1;
} finally {
  server.close();
  server.closeAllConnections();
}
