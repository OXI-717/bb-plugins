import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {AGY_COMMAND} from './agy-account-fixture.js';
import {AgyAccountHost} from './agy-account-host.js';
import {agyAccountHostMethods, type AgyConnectResult, type AgyStatus} from './agy-account-wire.js';
import type {HostLoginStart} from './host-login-wire.js';
import {CLIENT, EXECUTOR, startNativeOwnerPool} from './native-owner-test-fixture.js';
import {NativeSessions} from './native-sessions.js';

// The shipped plugin with the machine's command replaced by a script. Synthetic identities only.
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const SECRET = 'code-for-anna';
type Method = keyof typeof agyAccountHostMethods;

async function machine() {
  const root = await mkdtemp(path.join(tmpdir(), 'agy-machine-')), command = path.join(root, 'command');
  await writeFile(command, AGY_COMMAND);
  await chmod(command, 0o700);
  await writeFile(path.join(root, 'state.json'), JSON.stringify({exits: {'exit-a': 'Exit A', 'exit-b': 'Exit B'}, accounts: {}}));
  const host = new AgyAccountHost(() => [command]);
  cleanups.push(() => rm(root, {recursive: true, force: true}), () => host.dispose());
  return {host, accounts: async () => (JSON.parse(await readFile(path.join(root, 'state.json'), 'utf8')) as {accounts: Record<string, {state: string}>}).accounts};
}
async function start(executors: object[] = []) {
  const machines: Record<string, Awaited<ReturnType<typeof machine>>> = {'host-one': await machine(), 'host-two': await machine()};
  const pool = await startNativeOwnerPool(executors, {machine: async (method, input, {hostId}) => {
    const contract = agyAccountHostMethods[method as Method];
    if (!contract) throw Error('No other call of the machine is expected');
    const handler = machines[hostId]!.host.handlers[method as Method] as (input: unknown, context: object) => Promise<unknown>;
    return contract.output.parse(await handler(contract.input.parse(input), {experimental_retainWorker: () => ({dispose: () => {}})}));
  }});
  cleanups.push(() => pool.dispose());
  const call = <T>(method: string, input: unknown = null) => pool.call(method, input, CLIENT) as Promise<T>;
  const cli = (...argv: string[]) => pool.runCli(argv);
  const signIn = async (place: {accountId: string; hostId: string}, code = SECRET) => {
    const login = await call<HostLoginStart>('agyAccounts.loginStart', {...place, again: false});
    if (login.state !== 'started') throw Error('Not started');
    expect(await call('agyAccounts.loginSubmit', {...place, loginId: login.loginId, pasted: code})).toEqual({state: 'complete'});
    expect(await call('agyAccounts.check', place)).toEqual({state: 'done'});
  };
  const connect = async (...hostIds: string[]) => {
    const made = await call<AgyConnectResult>('agyAccounts.connect', {accountId: null, hostIds, exitId: 'exit-a'});
    if (made.state !== 'saved') throw Error(made.code);
    expect(made.failed).toEqual([]);
    return made.accountId;
  };
  return {pool, machines, call, cli, signIn, connect};
}

describe('a new Antigravity account from the page', () => {
  it('works on each machine only after its check, and no switch goes around that', async () => {
    const {pool, machines, call, cli, signIn, connect} = await start();
    expect((await cli('native', 'mode', 'off')).exitCode).toBe(0);
    const accountId = await connect('host-one', 'host-two');
    const registry = async () => JSON.parse((await cli('native', 'status', '--json')).stdout) as {managed: boolean; executors: Array<{enabled: boolean; label: string}>};
    const enabled = async () => (await registry()).executors.map(executor => executor.enabled);
    const before = await registry();
    expect(before.executors).toMatchObject(['host-one', 'host-two'].map(hostId => ({hostId, enabled: false, autopilotAllowed: false,
      callerIds: [hostId], catalogCallerIds: [hostId], projects: {onlySelected: false, rules: []}})));
    // Neither the switch of the card nor the command line.
    await expect(call('account.enable', {id: accountId})).rejects.toThrow('native-machine-unchecked');
    expect((await cli('native', 'configure', JSON.stringify({...before.executors[0], enabled: true}))).exitCode).toBe(1);
    expect(await enabled()).toEqual([false, false]);

    await signIn({accountId, hostId: 'host-one'});
    // The first account of all also turns the handing out of accounts on.
    expect(await registry()).toMatchObject({managed: true, executors: [{enabled: true, label: 'anna@example.com'}, {enabled: false, label: 'anna@example.com'}]});
    // The common switch works for the account by now, but the second machine still waits.
    await call('account.disable', {id: accountId});
    await call('account.enable', {id: accountId});
    expect(await enabled()).toEqual([true, false]);
    await signIn({accountId, hostId: 'host-two'});
    expect(await enabled()).toEqual([true, true]);
    expect((await call<AgyStatus>('agyAccounts.status')).accounts).toMatchObject([{accountId, exit: {id: 'exit-a'}, machines: [{accepted: true}, {accepted: true}]}]);

    // Switched off by the owner, it stays off after a later check.
    await call('account.disable', {id: accountId});
    await call('agyAccounts.check', {accountId, hostId: 'host-one'});
    expect(await enabled()).toEqual([false, false]);

    const journal = JSON.stringify(await call('journal.list', {limit: 200}));
    for (const action of ['native.connect-machine', 'native.login']) expect(journal).toContain(action);
    expect(journal).not.toContain(SECRET);
    expect(JSON.stringify(pool.logs())).not.toContain(SECRET);
    await call('account.remove', {id: accountId});
    // Signed-in profiles stay on their machines with their exit.
    expect((await call<AgyStatus>('agyAccounts.status')).exits.find(({id}) => id === 'exit-a')!.free).toBe(false);
    expect(Object.keys(await machines['host-one']!.accounts())).toEqual([accountId]);
  });

  it('takes the new email as its name after another sign-in, but not over a name of the owner', async () => {
    const {call, signIn, connect} = await start(), accountId = await connect('host-one'), place = {accountId, hostId: 'host-one'};
    type View = {selectionRevision: string; accounts: Array<{label: string; summary: {email: string}}>};
    const view = () => call<View>('native.accounts');
    await signIn(place);
    expect((await view()).accounts).toMatchObject([{label: 'anna@example.com', summary: {email: 'anna@example.com'}}]);
    await signIn(place, 'code-for-boris');
    expect((await view()).accounts).toMatchObject([{label: 'boris@example.com', summary: {email: 'boris@example.com', enabled: true}}]);
    // A former email that was written in as the name is no name of its own.
    await call('native.updateAccount', {accountId, label: 'Boris@example.com', expectedRevision: (await view()).selectionRevision});
    await signIn(place, 'code-for-clara');
    expect((await view()).accounts).toMatchObject([{label: 'clara@example.com', summary: {email: 'clara@example.com'}}]);
    await call('native.updateAccount', {accountId, label: 'My name', expectedRevision: (await view()).selectionRevision});
    await signIn(place);
    expect((await view()).accounts).toMatchObject([{label: 'My name', summary: {email: 'anna@example.com'}}]);
  });

  it('gives the exit back when it is removed before anybody signed in', async () => {
    const {machines, call, connect} = await start(), accountId = await connect('host-one');
    await call('account.remove', {id: accountId});
    expect(await machines['host-one']!.accounts()).toEqual({});
    expect((await call<AgyStatus>('agyAccounts.status')).exits.every(({free}) => free)).toBe(true);
  });

  it('gets its exit from the machines, not from Pooler', async () => {
    const {call, connect} = await start([EXECUTOR]), accountId = await connect('host-one');
    expect(await call('native.setEgress', {accountId, ref: null})).toEqual({state: 'refused', code: 'unsupported-host'});
    expect(await call('native.egress', {accountId})).toMatchObject({supported: false, ref: null});
    // For an older account on the same machine Pooler still chooses it.
    expect(await call('native.egress', {accountId: EXECUTOR.accountId})).toMatchObject({supported: true});
  });

  it('leaves the switched-off mode alone where other accounts exist', async () => {
    const {call, cli, connect, signIn} = await start([EXECUTOR]);
    await cli('native', 'mode', 'off');
    await signIn({accountId: await connect('host-one'), hostId: 'host-one'});
    expect(await call('native.accounts')).toMatchObject({managed: false});
  });
});

it('is closed to everything but the page', async () => {
  const {pool, machines} = await start();
  const place = {accountId: 'native-account-0a1b2c3d', hostId: 'host-one'}, login = {...place, loginId: '11111111-1111-4111-8111-111111111111'};
  const inputs = {status: null, connect: {accountId: null, hostIds: ['host-one'], exitId: 'exit-a'}, check: place, repair: place,
    loginStart: {...place, again: false}, loginProgress: login, loginSubmit: {...login, pasted: 'x'}, loginCancel: login};
  for (const [method, input] of Object.entries(inputs)) {
    await expect(pool.call(`agyAccounts.${method}`, input, {experimental_caller: {kind: 'thread', threadId: 'thread-one'}}), method).rejects.toThrow();
  }
  expect(await machines['host-one']!.accounts()).toEqual({});
});

describe('the registry', () => {
  const base = {callerIds: ['host-one'], projectIds: ['project-one'], autopilotAllowed: false, enabled: false};
  async function registry(executors: object[]) {
    const data = new Map<string, unknown>([['native-agy-sessions-v1', {managed: true, executors, leases: [], events: [], preferredExecutors: {}, accountRouting: {}}]]);
    const sessions = new NativeSessions({get: async <T>(key: string) => structuredClone(data.get(key)) as T, set: async (key, value) => { data.set(key, structuredClone(value)); }}, () => 1000);
    await sessions.initialize();
    return sessions;
  }
  it('adds only the machines that an account lacks and keeps its rules there', async () => {
    const first = {...base, id: 'one', accountId: 'account-one', hostId: 'host-one', label: 'One', enabled: true, projects: {onlySelected: true, rules: [{projectId: 'project-one', role: 'primary'}]}};
    const sessions = await registry([first]);
    expect(await sessions.addMachines('account-one', ['host-one', 'host-two'], 'Another name', 'project-two')).toBe('saved');
    const {executors} = await sessions.snapshot();
    expect(executors).toMatchObject([{id: 'one', enabled: true}, {accountId: 'account-one', hostId: 'host-two', label: 'One', enabled: false,
      callerIds: ['host-two'], projects: first.projects, projectIds: ['project-one']}]);
    expect(await sessions.addMachines('account-one', ['host-one', 'host-two'], 'Another name', 'project-two')).toBe('saved');
    expect((await sessions.snapshot()).executors).toEqual(executors);
  });
  it('adds none when there is no room for all of them', async () => {
    const sessions = await registry(Array.from({length: 31}, (_, index) => ({...base, id: `id-${index}`, accountId: `account-${index}`, hostId: 'host-one'})));
    expect(await sessions.addMachines('account-new', ['host-one', 'host-two'], 'New', 'project-one')).toBe('executor-limit');
    expect((await sessions.snapshot()).executors).toHaveLength(31);
  });
  it('keeps the name that the owner gave while the account was being connected', async () => {
    const sessions = await registry([]);
    await sessions.addMachines('account-new', ['host-one'], 'First name', 'project-one');
    await sessions.updateAccount({accountId: 'account-new', expectedRevision: (await sessions.accounts()).selectionRevision, label: 'My name'});
    await sessions.acceptMachine('account-new', 'host-one', 'First name', 'anna@example.com');
    expect((await sessions.accounts()).accounts).toMatchObject([{label: 'My name', summary: {enabled: true, email: 'anna@example.com'}}]);
  });
});
