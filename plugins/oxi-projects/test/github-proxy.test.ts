import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const child = `
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    const source = specifier.startsWith('.') ? new URL(specifier.replace(/\\.js$/, '') + '.ts', context.parentURL) : null;
    return source && existsSync(source) ? { shortCircuit: true, url: source.href } : next(specifier, context);
  }
});
const { githubHttpRunner } = await import(process.argv[1]);
const run = githubHttpRunner(async () => { throw Error('started gh'); }, new AbortController().signal);
await run(['api', 'repos/example/project/issues'], { GH_TOKEN: 'sample' }, 10_000, { retryRead: false })
  .catch(error => console.log(error.kind ?? error.message));
`;

test('GitHub reads go through the proxy BB was started with', async () => {
  const tunnels: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (request, socket) => {
    tunnels.push(request.url!);
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--use-env-proxy', '--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', child,
      new URL('../github/http.ts', import.meta.url).href
    ], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { PATH: process.env.PATH, HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` }
    });
    assert.deepEqual(tunnels, ['api.github.com:443']);
    assert.equal(stdout.trim(), 'network');
  } finally {
    proxy.close();
  }
});
