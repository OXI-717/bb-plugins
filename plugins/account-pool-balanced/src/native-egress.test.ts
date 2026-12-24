import net from 'node:net';
import {once} from 'node:events';
import {afterEach, expect, it, vi} from 'vitest';
import {NativeEgress, type NativeEgressDeps} from './native-egress.js';
import type {NativeAccounts} from './native-accounts.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const REF = {id: 'exit-one', version: 1}, OTHER = {id: 'exit-two', version: 1};

/** A CONNECT proxy that names itself in the tunnel and then echoes. */
async function proxy(name: string, status = '200 OK') {
  const requests: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {}).once('data', head => {
      requests.push(head.toString());
      socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
      if (status.startsWith('200')) { socket.write(name + ':'); socket.on('data', data => socket.write(data)); } else socket.end();
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return {requests, url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`};
}
async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address() as net.AddressInfo;
  server.close(); await once(server, 'close');
  return port;
}
async function pool(overrides: Partial<NativeEgressDeps> = {}, stored = new Map<string, unknown>(), port?: number) {
  const account = {accountId: 'account-one', active: 0, queued: 0, uncertain: 0, executors: [{id: 'executor-one', hostId: 'host-one'}]};
  const first = port ?? await freePort();
  const accounts = overrides.accounts ?? (async () => ({accounts: [account]}) as unknown as NativeAccounts);
  const egress = new NativeEgress({get: async key => stored.get(key) as never, set: async (key, value) => { stored.set(key, structuredClone(value)); }}, {
    hostId: async () => 'host-one', accounts, holdAdmission: async run => run(await accounts()),
    assignable: () => true, target: async () => { throw Error('no target'); }, ...overrides,
  }, Date.now, {first, count: 1});
  cleanups.push(() => egress.close());
  await egress.initialize();
  return {egress, account, stored, port: first};
}
const listening = (egress: NativeEgress) => vi.waitFor(async () => expect((await egress.view('account-one'))?.listening).toBe(true));
async function connect(port: number, host: string) {
  const socket = net.connect(port, '127.0.0.1');
  cleanups.push(() => socket.destroy());
  let text = '';
  socket.on('error', () => {}).on('data', data => { text += data; });
  socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
  await vi.waitFor(() => expect(text).toContain('\r\n\r\n'));
  return {socket, text: () => text};
}

it('sends account hosts through the chosen exit with its credentials', async () => {
  const exit = await proxy('exit');
  const url = new URL(exit.url); url.username = 'user'; url.password = 'synthetic';
  const {egress, port} = await pool({target: async () => url});
  expect(await egress.set({accountId: 'account-one', ref: REF})).toMatchObject({state: 'saved', egress: {ref: REF, port, supported: true}});
  await listening(egress);
  const tunnel = await connect(port, 'oauth2.googleapis.com');
  tunnel.socket.write('hello');
  await vi.waitFor(() => expect(tunnel.text()).toBe('HTTP/1.1 200 Connection Established\r\n\r\nexit:hello'));
  expect(exit.requests[0]).toContain('CONNECT oauth2.googleapis.com:443');
  expect(exit.requests[0]).toContain('Proxy-Authorization: Basic ' + Buffer.from('user:synthetic').toString('base64'));
  expect((await egress.view('account-one'))?.lastConnectedAt).not.toBeNull();
});

it('refuses instead of going around a broken exit or sending account traffic to the work gateway', async () => {
  const exit = await proxy('exit', '407 Proxy Authentication Required'), work = await proxy('work');
  const errors = vi.fn();
  const {egress, port} = await pool({target: async () => new URL(exit.url), onError: errors});
  await egress.setWorkGateway(work.url);
  await egress.set({accountId: 'account-one', ref: REF});
  await listening(egress);
  expect((await connect(port, 'oauth2.googleapis.com')).text()).toMatch(/^HTTP\/1\.1 403 /);
  expect(errors).toHaveBeenCalledWith({accountId: 'account-one', stage: 'exit', code: 'status_407'});
  // An unlisted Google host may carry the account too, so it takes neither route.
  expect((await connect(port, 'new-service.googleapis.com')).text()).toMatch(/^HTTP\/1\.1 403 /);
  expect(work.requests).toEqual([]);
  expect((await connect(port, 'example.com')).text()).toMatch(/^HTTP\/1\.1 200 /);
  expect(work.requests).toHaveLength(1);
  expect(exit.requests).toHaveLength(1);
});

it('refuses addresses, other ports and ordinary sites without a work gateway', async () => {
  const {egress, port} = await pool();
  await egress.set({accountId: 'account-one', ref: REF});
  await listening(egress);
  for (const host of ['127.0.0.1', '0x7f.1', 'localhost', 'example.com', 'example.com:80 HTTP/1.1\r\nX: y'])
    expect((await connect(port, host)).text()).toMatch(/^HTTP\/1\.1 403 /);
});

it('keeps the exit while the account has sessions and closes its tunnels when the exit changes', async () => {
  const exit = await proxy('exit');
  const {egress, account, port} = await pool({target: async () => new URL(exit.url)});
  await egress.set({accountId: 'account-one', ref: REF});
  await listening(egress);
  const tunnel = await connect(port, 'oauth2.googleapis.com');
  account.uncertain = 1;
  expect(await egress.set({accountId: 'account-one', ref: OTHER})).toEqual({state: 'refused', code: 'account-busy'});
  expect(tunnel.socket.destroyed).toBe(false);
  account.uncertain = 0;
  const closed = once(tunnel.socket, 'close');
  expect(await egress.set({accountId: 'account-one', ref: OTHER})).toMatchObject({state: 'saved', egress: {ref: OTHER, port}});
  await closed;
});

it.each([
  ['account-not-found', {accounts: async () => ({accounts: []}) as unknown as NativeAccounts}],
  ['unsupported-host', {hostId: async () => 'host-two'}],
  ['profile-unavailable', {assignable: () => false}],
] as const)('refuses with %s and stores nothing', async (code, overrides) => {
  const {egress, stored} = await pool(overrides);
  expect(await egress.set({accountId: 'account-one', ref: REF})).toEqual({state: 'refused', code});
  expect(stored.size).toBe(0);
});

it('hands the port to the next plugin version and lets an open tunnel finish', async () => {
  const exit = await proxy('exit');
  const target = async () => new URL(exit.url);
  const old = await pool({target});
  await old.egress.set({accountId: 'account-one', ref: REF});
  await listening(old.egress);
  const tunnel = await connect(old.port, 'oauth2.googleapis.com');
  old.egress.close();
  const next = await pool({target}, old.stored, old.port);
  await listening(next.egress);
  tunnel.socket.write('still here');
  await vi.waitFor(() => expect(tunnel.text()).toContain('still here'));
  expect((await connect(old.port, 'oauth2.googleapis.com')).text()).toMatch(/^HTTP\/1\.1 200 /);
});

it('gives the port of a removed account to the next one', async () => {
  const listed = (accountId: string) => ({accounts: [{accountId, active: 0, queued: 0, uncertain: 0, executors: [{id: 'executor-one', hostId: 'host-one'}]}]}) as unknown as NativeAccounts;
  let current = listed('account-one');
  const {egress, port} = await pool({accounts: async () => current});
  await egress.set({accountId: 'account-one', ref: REF});
  await listening(egress);
  current = listed('account-two');
  expect(await egress.set({accountId: 'account-two', ref: REF})).toMatchObject({state: 'saved', egress: {port}});
  expect(Object.keys(egress.snapshot().routes)).toEqual(['account-two']);
  await vi.waitFor(async () => expect((await egress.view('account-two'))?.listening).toBe(true));
});

it('closes the address of a removed account at once, even when the record cannot be written', async () => {
  const exit = await proxy('exit'), stored = new Map<string, unknown>();
  let present = true, failing = false;
  const account = {accountId: 'account-one', active: 0, queued: 0, uncertain: 0, executors: [{id: 'executor-one', hostId: 'host-one'}]};
  const {egress, port} = await pool({target: async () => new URL(exit.url),
    accounts: async () => ({accounts: present ? [account] : []}) as unknown as NativeAccounts}, {
    get: (key: string) => stored.get(key), set: (key: string, value: unknown) => { if (failing) throw Error('disk full'); return stored.set(key, value); },
  } as Map<string, unknown>);
  await egress.set({accountId: 'account-one', ref: REF});
  await listening(egress);
  const tunnel = await connect(port, 'oauth2.googleapis.com'), closed = once(tunnel.socket, 'close');
  await egress.dropRemoved();
  expect((await egress.view('account-one'))?.listening).toBe(true);
  present = false; failing = true;
  await expect(egress.dropRemoved()).rejects.toThrow('disk full');
  await closed;
  const refused = net.connect(port, '127.0.0.1');
  expect(await once(refused, 'error')).toMatchObject([{code: 'ECONNREFUSED'}]);
  failing = false;
  await egress.dropRemoved();
  expect(egress.snapshot().routes).toEqual({});
  expect(stored.get('native-egress-v1')).toMatchObject({routes: {}});
});

it('accepts only a local work gateway', async () => {
  const {egress} = await pool();
  for (const value of ['http://example.com:8080', 'https://127.0.0.1:8080', 'http://user:x@127.0.0.1:8080', 'http://127.0.0.1'])
    await expect(egress.setWorkGateway(value)).rejects.toThrow();
  expect(await egress.setWorkGateway('http://127.0.0.1:18080')).toEqual({workGateway: 'http://127.0.0.1:18080'});
  expect(await egress.setWorkGateway(null)).toEqual({workGateway: null});
});
