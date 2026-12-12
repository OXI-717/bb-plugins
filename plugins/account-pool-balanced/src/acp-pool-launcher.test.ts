import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

const launcher = path.resolve('scripts/acp-pool.mjs');
const token = 'P'.repeat(43);
const routes = [
  ['grok', 'grok', 'GROK_CLI_CHAT_PROXY_BASE_URL', 'XAI_API_KEY', 'responses'],
  ['opencode-go', 'opencode-go', 'OXI_OPENCODE_GO_BASE_URL', 'OPENCODE_API_KEY', 'chat/completions'],
  ['opencode-zai', 'zai', 'OXI_ZAI_BASE_URL', 'ZAI_API_KEY', 'chat/completions'],
  ['opencode-neuraldeep', 'neuraldeep', 'OXI_NEURALDEEP_BASE_URL', 'NEURALDEEP_API_KEY', 'chat/completions'],
  ['opencode-kimi', 'kimi', 'OXI_KIMI_BASE_URL', 'KIMI_API_KEY', 'messages'],
  ['opencode-kimi-highspeed', 'kimi', 'OXI_KIMI_BASE_URL', 'KIMI_API_KEY', 'messages'],
] as const;

it.each(routes)('isolates %s credentials across the machine proxy', async (route, mount, urlVar, keyVar, suffix) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'acp-test-'));
  const cli = path.join(dir, route === 'grok' ? 'grok' : 'opencode-route');
  const args = route === 'grok' ? ['agent', 'stdio'] : ['--pool-only', route, 'acp'];
  const captured: unknown[] = [];
  const server = createServer((req, res) => {
    const headers: typeof req.headers = { ...req.headers, authorization: 'Bearer machine' };
    captured.push([req.url, headers['x-bb-account-pool-token'] === token,
      req.headers.authorization, req.headers['x-api-key'], req.headers.cookie]);
    req.resume();
    if (captured.length === 2) {
      res.writeHead(307, {location: '/forbidden'}).end();
      return;
    }
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.write('data: ok\n\n');
    setTimeout(() => res.end('data: end\n\n'), 20);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const base = '/api/v1/plugins/account-pool-balanced/http/' + mount + '/v1';
  try {
    await writeFile(cli, `#!${process.execPath}
const assert = require('node:assert/strict');
(async () => {
  assert.deepEqual(process.argv.slice(2), ${JSON.stringify(args)});
  const url = process.env.${urlVar};
  const key = process.env.${keyVar};
  assert(!JSON.stringify([process.env,process.argv]).includes('P'.repeat(43)));
  const headers = ${suffix === 'messages' ? '{"x-api-key":key}' : '{authorization:"Bearer "+key}'};
  const send = (path, h) => fetch(url + path, {method:'POST',headers:h,body:'{}',redirect:'manual'});
  assert.equal((await send('/${suffix}', {})).status,401);
  assert.equal((await send('/${suffix}', {authorization:'Bearer forged'})).status,401);
  assert.equal((await send('/${suffix}', {...headers,'x-bb-account-pool-token':'forged'})).status,401);
  assert.equal((await send('/${suffix}?key='+key,headers)).status,400);
  assert.equal((await send('/not-permitted',headers)).status,404);
  const result = await send('/${suffix}', {...headers,cookie:'private'});
  assert.equal(result.status,200);
  assert.equal(await result.text(),'data: ok\\n\\ndata: end\\n\\n');
  assert.equal((await send('/${suffix}',headers)).status,502);
})().catch(() => process.exit(9));
`, { mode: 0o700 });
    const child = spawn(process.execPath, [launcher, cli, ...args], {
      env: { PATH: process.env.PATH, BB_SERVER_URL: origin, [keyVar]: token, [urlVar]: origin + base },
      timeout: 8000,
    });
    let logs = '';
    for (const stream of [child.stderr, child.stdout]) stream.on('data', data => { logs += String(data); });
    const [exit] = await once(child, 'close');
    expect(logs.includes(token)).toBe(false);
    expect(exit).toBe(0);
    const expected = [base + '/' + suffix, true, undefined, undefined, undefined];
    expect(captured).toEqual([expected, expected]);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(dir, {recursive:true, force:true});
  }
}, 12000);

it('refuses missing credentials and a mismatched bridge before launching the CLI', async () => {
  for (const [url, key] of [
    ['http://127.0.0.1:1234/api/v1/plugins/account-pool-balanced/http/grok/v1', ''],
    ['http://127.0.0.1:5678/api/v1/plugins/account-pool-balanced/http/grok/v1', token],
    ['http://127.0.0.1:1234/api/v1/plugins/account-pool-balanced/http/kimi/v1', token],
  ] as const) {
    const child = spawn(process.execPath, [launcher, path.resolve('missing/grok'), 'agent', 'stdio'], {
      env: {BB_SERVER_URL:'http://127.0.0.1:1234', GROK_CLI_CHAT_PROXY_BASE_URL:url, XAI_API_KEY:key},
    });
    let logs = '';
    child.stderr.on('data', data => { logs += String(data); });
    expect((await once(child,'close'))[0]).toBe(1);
    expect(logs).toBe('Pool transport configuration refused.\n');
  }
});
