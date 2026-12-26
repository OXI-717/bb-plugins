import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  ['opencode-opendesign', 'opendesign', 'OXI_OPENDESIGN_BASE_URL', 'OPENDESIGN_API_KEY', 'chat/completions'],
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
      req.headers.authorization, req.headers['x-api-key'], req.headers.cookie, req.headers['x-future-provider-header'], req.headers['x-copy'],
      Object.keys(req.headers).some(name => name.startsWith('x-bb-') && name !== 'x-bb-account-pool-token')]);
    req.resume();
    if (captured.length === 2) {
      res.writeHead(307, {location: '/forbidden'}).end();
      return;
    }
    res.writeHead(200, {'content-type': 'text/event-stream', 'x-future-provider-header': 'back', 'set-cookie': 'private', 'x-bb-pool-request-id': 'fixture'});
    res.write('data: ok\n\n');
    setTimeout(() => res.end('data: end\n\n'), 20);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const base = '/api/v1/plugins/account-pool-balanced/http/' + mount + '/v1';
  try {
    const data = path.join(dir,'data');
    await mkdir(path.join(data,'opencode'),{recursive:true});
    await writeFile(path.join(data,'opencode','auth.json'),JSON.stringify({'opencode-go':{type:'api',key:'stale'}}));
    await writeFile(cli, `#!${process.execPath}
const assert = require('node:assert/strict');
(async () => {
  assert.deepEqual(process.argv.slice(2), ${JSON.stringify(args)});
  const url = process.env.${urlVar};
  const key = process.env.${keyVar};
  assert.equal(process.env.GROK_XAI_API_BASE_URL, '${route}' === 'grok' ? url : undefined);
  const data = process.env.XDG_DATA_HOME;
  const stored = require('node:path').join(data,'opencode','auth.json');
  if ('${route}' === 'opencode-go') {
    assert(!require('node:fs').existsSync(stored));
    assert(require('node:path').isAbsolute(data));
  } else assert(require('node:fs').existsSync(stored));
  assert(!JSON.stringify([process.env,process.argv]).includes('P'.repeat(43)));
  const headers = ${suffix === 'messages' ? '{"x-api-key":key}' : '{authorization:"Bearer "+key}'};
  const send = (path, h) => fetch(url + path, {method:'POST',headers:{...h,'x-future-provider-header':'there','x-copy':key,'x-bb-other':'forged'},body:'{}',redirect:'manual'});
  assert.equal((await send('/${suffix}', {})).status,401);
  assert.equal((await send('/${suffix}', {authorization:'Bearer forged'})).status,401);
  assert.equal((await send('/${suffix}', {authorization:'Bearer '+key,'x-api-key':'stale'})).status,401);
  assert.equal((await send('/${suffix}', {...headers,'x-bb-account-pool-token':'forged'})).status,401);
  assert.equal((await send('/${suffix}?key='+key,headers)).status,400);
  assert.equal((await send('/not-permitted',headers)).status,404);
  const result = await send('/${suffix}', {...headers,cookie:'private'});
  assert.equal(result.status,200);
  assert.deepEqual(['x-future-provider-header','set-cookie','x-bb-pool-request-id'].map(name => result.headers.get(name)),['back',null,'fixture']);
  assert.equal(await result.text(),'data: ok\\n\\ndata: end\\n\\n');
  assert.equal((await send('/${suffix}',headers)).status,502);
})().catch(() => process.exit(9));
`, { mode: 0o700 });
    const child = spawn(process.execPath, [launcher, cli, ...args], {
      env: { PATH: process.env.PATH, XDG_DATA_HOME:data, BB_SERVER_URL: origin, [keyVar]: token, [urlVar]: origin + base },
      timeout: 8000,
    });
    let logs = '';
    for (const stream of [child.stderr, child.stdout]) stream.on('data', data => { logs += String(data); });
    const [exit] = await once(child, 'close');
    expect(logs.includes(token)).toBe(false);
    expect(exit).toBe(0);
    const expected = [base + '/' + suffix, true, undefined, undefined, undefined, 'there', undefined, false];
    expect(captured).toEqual([expected, expected]);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(dir, {recursive:true, force:true});
  }
}, 12000);

it('runs Go session permission reads and writes against the ACP data directory', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'acp-session-'));
  const cli = path.join(dir, 'opencode-route');
  const origin = 'http://127.0.0.1:1234';
  const session = '/api/session/ses_example';
  const patch = JSON.stringify({permissions:[{action:'edit',resource:'*',effect:'ask'}]});
  try {
    await writeFile(cli, `#!${process.execPath}
process.stdout.write(JSON.stringify([process.env.XDG_DATA_HOME, process.argv.slice(2)]));
`, {mode:0o700});
    for (const request of [['GET', session], ['PATCH', session, '-d', patch]]) {
      const prefix = ['--pool-only', 'opencode-go', 'api'];
      const child = spawn(process.execPath, [launcher, cli, ...prefix, ...request], {
        env: {PATH:process.env.PATH, XDG_DATA_HOME:dir, BB_SERVER_URL:origin, OPENCODE_API_KEY:token,
          OXI_OPENCODE_GO_BASE_URL:origin+'/api/v1/plugins/account-pool-balanced/http/opencode-go/v1'},
        timeout:5000,
      });
      let output = '';
      child.stdout.on('data', data => { output += String(data); });
      expect((await once(child,'close'))[0]).toBe(0);
      expect(JSON.parse(output)).toEqual([
        path.join(dir,'bb-pool-opencode-go'), [...prefix, ...request, '--standalone'],
      ]);
    }
  } finally {
    await rm(dir, {recursive:true, force:true});
  }
});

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

it('refuses to pass a duplicated pool credential in inherited inline config', async()=>{
  const origin='http://127.0.0.1:1234';
  const child=spawn(process.execPath,[launcher,path.resolve('missing/opencode-route'),'--pool-only','opencode-go','acp'],{
    env:{BB_SERVER_URL:origin,OPENCODE_API_KEY:token,OPENCODE_CONFIG_CONTENT:JSON.stringify({key:token}),
      OXI_OPENCODE_GO_BASE_URL:origin+'/api/v1/plugins/account-pool-balanced/http/opencode-go/v1'},
  });
  let logs='';
  child.stderr.on('data',data=>{logs+=String(data);});
  expect((await once(child,'close'))[0]).toBe(1);
  expect(logs).toBe('Pool transport configuration refused.\n');
});
