import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, readFile, rm, unlink, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate, setTimeout as delay} from 'node:timers/promises';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import {experimental_createHostEntryHarness} from '@get-bb/plugin-sdk/testing/host';
import plugin from './dist/test/server.js';

const minute = 60_000, day = 86_400_000;
const project = 'example-project';
const secretText = /synthetic-(?:secret|token)/;
const context = {projectId: project, threadId: 'example-thread'};
const other = {projectId: 'other-project', threadId: 'other-thread'};
const agentRoute = (binary, changes = {}) => ({
  projectId: project, profile: 'routine', hostId: 'machine-a', vaultId: 'vault-a', opBinary: binary, authentication: 'service-account',
  tokenSetting: 'projectServiceAccounts', requireApproval: false, allowAgentCommands: true,
  sessionHosts: {'machine-a': binary, 'machine-b': binary}, operations: [], ...changes,
});
const desktopRoute = (binary, changes = {}) => agentRoute(binary, {
  authentication: 'desktop', accountId: 'example-account', tokenSetting: undefined, requireApproval: true,
  allowAgentCommands: false, sessionHosts: undefined, ...changes,
});
const tokens = {[project]: {routine: 'synthetic-token-a', second: 'synthetic-token-a', intake: 'synthetic-token-w'}, 'other-project': {routine: 'synthetic-token-a'}};
const exec = (changes = {}) => ({argv: ['/bin/sh', '-c', 'true'], keys: {API_KEY: {item: 'Example', field: 'credential'}}, ...changes});
const digest = text => createHash('sha256').update(text).digest('hex');
const hostPolicy = {instance: '00000000-0000-4000-8000-000000000001', epoch: 1, ttlSeconds: 600, maxEntries: 50, refreshCooldownSeconds: 60};

// Every machine loads its own copy of the host entry, so each one has its own memory, as in BB.
let copies = 0;
async function machine(t) {
  const {default: entry} = await import('./dist/test/host.js?machine=' + ++copies);
  const harness = experimental_createHostEntryHarness(entry);
  t.after(() => harness.experimental_dispose());
  return harness;
}

// The stand-in op logs each launch as "token|arguments" and answers from files.
async function stand(t, {routes = binary => [agentRoute(binary)], settings = {}, kv, reply} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'oxi-op-cache-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  await mkdir(join(dir, 'items'));
  const binary = join(dir, 'stand-in-op');
  await writeFile(binary, `#!/bin/sh
dir=$(dirname "$0")
[ "$1" = --account ] && shift 2
printf '%s|%s\\n' "$OP_SERVICE_ACCOUNT_TOKEN" "$*" >> "$dir/calls"
while [ -e "$dir/hold" ]; do sleep 0.02; done
if [ -e "$dir/fail" ]; then cat "$dir/fail" >&2; exit 1; fi
if [ "$1 $2" = "item get" ]; then cat "$dir/items/$3"; else cat "$dir/$2"; fi
`, {mode: 0o700});
  const machines = new Map(), offline = new Set(), dropped = new Set();
  const state = {session: 'machine-a'};
  const at = async id => {
    if (!machines.has(id)) machines.set(id, machine(t));
    return machines.get(id);
  };
  const host = createFakePluginHost({
    pluginId: 'oxi-op',
    settings: {routes: JSON.stringify(routes(binary)), projectServiceAccounts: JSON.stringify(tokens), ...settings},
    sdk: {
      projects: {get: async ({projectId}) => ({id: projectId, name: 'Example'})},
      threads: {
        get: async ({threadId}) => ({id: threadId, projectId: threadId === other.threadId ? other.projectId : project, title: 'Example', environmentId: 'example-env', originPluginId: state.origin ?? null}),
        send: async () => ({delivery: 'sent'}),
      },
      environments: {get: async ({environmentId}) => ({id: environmentId, hostId: state.session, path: dir})},
      hosts: {get: async ({hostId, signal}) => {
        signal?.throwIfAborted();
        state.lookup?.();
        return {id: hostId, name: 'Example ' + hostId, status: offline.has(hostId) ? 'disconnected' : 'connected'};
      }},
      plugins: {callRpc: async () => {throw new Error('push-notifications is not installed');}},
    },
    experimental_callHostRpc: async call => {
      const answer = await reply?.(call);
      if (answer) return answer;
      if (dropped.has(call.method)) throw new Error('Host connection lost');
      // As in BB, only the message of an error crosses the boundary, and a cancelled call loses its result.
      const work = (await at(call.hostId)).experimental_call(call.method, call.input, {signal: call.signal})
        .catch(error => {throw new Error('Host call failed: ' + error.message);});
      if (!call.signal) return work;
      return Promise.race([work, new Promise((_, reject) => {
        const stop = () => {work.catch(() => {}); reject(new Error('Host call cancelled'));};
        if (call.signal.aborted) stop(); else call.signal.addEventListener('abort', stop, {once: true});
      })]);
    },
  });
  if (kv) for (const [key, value] of Object.entries(kv)) await host.bb.storage.kv.set(key, value);
  plugin(host.bb);
  t.after(() => host.harness.lifecycle.dispose());
  const h = host.harness;
  const calls = async () => existsSync(join(dir, 'calls')) ? (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n') : [];
  const run = async (input = {}, who = context) => JSON.parse(await h.behavior.callAgentTool('oxi_op_exec', exec(input), who));
  const cli = async (argv, who = context) => {
    const result = await h.behavior.runCli(argv, who);
    assert.equal(result.exitCode, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return {
    h, dir, binary, bb: host.bb, state, machines, offline, dropped, calls, run, cli,
    count: async () => (await calls()).length,
    item: (title, fields) => writeFile(join(dir, 'items', title), JSON.stringify({fields: Object.entries(fields).map(([label, value]) => ({label, value}))})),
    file: (name, text) => writeFile(join(dir, name), text),
    remove: name => unlink(join(dir, name)),
    // The digest of the value the command received: the plugin conceals the value itself.
    seen: async (input = {}, who) => (await run({argv: ['/bin/sh', '-c', 'printf %s "$API_KEY" | sha256sum'], ...input}, who)).output.slice(0, 64),
    history: async (who = context) => JSON.parse((await h.behavior.runCli(['history'], who)).stdout),
  };
}
const agentTool = (s, name, input = {}) => s.h.behavior.callAgentTool(name, input, context).then(JSON.parse);
async function approve(s, work) {
  const pending = work();
  let settled = false;
  pending.then(() => {settled = true;}, () => {settled = true;});
  while (!s.h.inspection.pendingInteractions.length && !settled) await setImmediate();
  assert(!settled, 'ended without a card');
  const form = s.h.inspection.pendingInteractions[0];
  s.h.behavior.submitInteraction(form.id, form.payload.mode === 'store' ? {password: 'synthetic-secret-form'} : {approved: true});
  return pending;
}

test('ten unattended commands with one key read 1Password once', async t => {
  const s = await stand(t);
  await s.item('Example', {credential: 'synthetic-secret-1'});
  for (let index = 0; index < 10; index++) assert.equal(await s.seen(), digest('synthetic-secret-1'));
  assert.equal(await s.count(), 1);
  assert.match((await s.calls())[0], /item get Example --vault vault-a --reveal --format=json --cache=false$/);
  const result = await s.run();
  assert.deepEqual(result.cache, {hits: 1, misses: 0, refreshThrottled: false});
  assert.equal(result.upstreamCalls, 0);
});

test('several fields of one item cost one read and every value stays separate', async t => {
  const s = await stand(t);
  await s.item('Example', {user: 'synthetic-secret-u', credential: 'synthetic-secret-c'});
  const argv = ['/bin/sh', '-c', 'printf %s "$A/$B" | sha256sum'];
  const keys = {A: {item: 'Example', field: 'user'}, B: {item: 'Example', field: 'credential'}};
  for (let index = 0; index < 3; index++) assert.equal((await s.run({argv, keys})).output.slice(0, 64), digest('synthetic-secret-u/synthetic-secret-c'));
  assert.equal(await s.count(), 1);
});

test('a cached key is never shared across project, profile, machine, vault, token, item or field', async t => {
  const s = await stand(t, {routes: binary => [
    agentRoute(binary), agentRoute(binary, {profile: 'second'}), agentRoute(binary, {projectId: 'other-project'}),
  ]});
  await s.item('Example', {credential: 'synthetic-secret-1', another: 'synthetic-secret-2'});
  await s.item('Second', {credential: 'synthetic-secret-3'});
  const reads = async (name, input, who, change) => {
    await change?.();
    const before = await s.count();
    assert.equal((await s.run(input, who)).exitCode, 0);
    assert.equal(await s.count(), before + 1, name);
    assert.equal((await s.run(input, who)).upstreamCalls, 0, name);
  };
  await reads('first');
  await reads('profile', {profile: 'second'});
  await reads('project', {}, other);
  await reads('item', {keys: {API_KEY: {item: 'Second', field: 'credential'}}});
  await reads('field', {keys: {API_KEY: {item: 'Example', field: 'another'}}});
  await reads('machine', {}, context, () => {s.state.session = 'machine-b';});
  assert.equal(await s.seen({keys: {API_KEY: {item: 'Example', field: 'another'}}}), digest('synthetic-secret-2'));
  const replaced = {...tokens, [project]: {...tokens[project], routine: 'synthetic-token-b'}};
  await reads('token', {}, context, () => s.h.behavior.setSettings({projectServiceAccounts: JSON.stringify(replaced)}));
  assert.match((await s.calls()).at(-1), /^synthetic-token-b\|/);
  await reads('vault', {}, context, () => s.h.behavior.setSettings({routes: JSON.stringify([agentRoute(s.binary, {vaultId: 'vault-b'})])}));
  assert.match((await s.calls()).at(-1), /--vault vault-b /);
});

test('the machine itself keeps entries apart when only one part of the scope differs', async t => {
  const s = await stand(t);
  const host = await machine(t);
  await s.item('Example', {credential: 'synthetic-secret-1'});
  const call = async (route = {}, input = {}) => (await host.experimental_call('exec', {
    route: agentRoute(s.binary, route), serviceAccountToken: 'synthetic-token-a', ...exec(), timeoutSeconds: 10, cache: hostPolicy, ...input,
  })).upstreamCalls;
  assert.equal(await call(), 1);
  assert.equal(await call(), 0);
  for (const route of [{projectId: 'p2'}, {profile: 'q2'}, {hostId: 'machine-c'}, {vaultId: 'vault-c'}]) assert.equal(await call(route), 1, JSON.stringify(route));
  assert.equal(await call({}, {serviceAccountToken: 'synthetic-token-b'}), 1, 'token');
  assert.equal(await call(), 0, 'the first entry is untouched');
  assert.equal(await call({}, {cache: {...hostPolicy, epoch: 2}}), 1, 'a new epoch');
  assert.equal(await call(), 1, 'a late call with an old epoch does not read newer entries');
  assert.equal(await call({}, {cache: {...hostPolicy, epoch: 2}}), 0, 'nor replaces them');
  assert.equal(await call({}, {cache: {...hostPolicy, epoch: 2, instance: '00000000-0000-4000-8000-000000000002'}}), 1, 'a restarted server');
});

test('profiles that need approval never read or fill the cache', async t => {
  const s = await stand(t, {routes: binary => [desktopRoute(binary, {profile: 'default'}), agentRoute(binary)]});
  await s.item('Example', {credential: 'synthetic-secret-1'});
  await s.run();
  const before = await s.count();
  for (let index = 1; index <= 2; index++) {
    const result = JSON.parse(await approve(s, () => s.h.behavior.callAgentTool('oxi_op_exec', exec({profile: 'default'}), context)));
    assert.equal(result.exitCode, 0);
    assert.equal(result.cache, undefined);
    assert.equal(await s.count(), before + index, 'every approved command reads the password itself');
  }
  assert.equal((await s.cli(['diagnose', '--profile', 'default'])).cache.enabled, false);
  assert.equal((await s.cli(['diagnose', '--profile', 'routine'])).cache.entriesCount, 1);
  const host = await machine(t);
  for (const route of [desktopRoute(s.binary), agentRoute(s.binary, {requireApproval: true, allowAgentCommands: false}), agentRoute(s.binary, {allowAgentCommands: false})])
    await assert.rejects(host.experimental_call('exec', {route, serviceAccountToken: 'synthetic-token-a', ...exec(), timeoutSeconds: 10, cache: hostPolicy}));
  assert.equal(await s.count(), before + 2);
});

test('a warm cache never outlives revoked access, a disallowed machine or a refused key', async t => {
  const s = await stand(t);
  await s.item('Example', {credential: 'synthetic-secret-1'});
  await s.run();
  const hostCalls = () => s.h.inspection.experimental_hostRpcCalls.filter(call => call.method === 'exec').length;
  const refused = async (code, input, who) => {
    const before = hostCalls();
    const result = await s.run(input, who);
    assert.equal(result.completed, false);
    assert.equal(result.code, code);
    assert.equal(hostCalls(), before, 'the machine is not contacted');
  };
  s.state.session = 'machine-x';
  await refused('session_host_not_allowed');
  s.state.session = 'machine-a';
  s.offline.add('machine-a');
  await refused('execution_host_offline');
  s.offline.clear();
  await refused('project_not_connected', {}, other);
  const before = hostCalls();
  await assert.rejects(s.run({keys: {OP_X: {item: 'Example', field: 'credential'}}}));
  assert.equal(hostCalls(), before);
  await s.h.behavior.setSettings({routes: JSON.stringify([agentRoute(s.binary, {allowAgentCommands: false})])});
  await refused(undefined);
  await s.h.behavior.setSettings({routes: JSON.stringify([agentRoute(s.binary)]), projectServiceAccounts: '{}'});
  await refused(undefined);
  assert.equal(await s.count(), 1);
});

test('entries expire after the TTL, a zero TTL disables reuse, and settings are bounded', async t => {
  const s = await stand(t);
  await s.item('Example', {credential: 'synthetic-secret-1'});
  const start = Date.now();
  t.mock.timers.enable({apis: ['Date'], now: start});
  await s.run();
  await s.item('Example', {credential: 'synthetic-secret-2'});
  t.mock.timers.setTime(start + 1_000_000);
  assert.equal(await s.seen(), digest('synthetic-secret-1'));
  t.mock.timers.setTime(start + 1_799_000);
  assert.equal(await s.seen(), digest('synthetic-secret-1'));
  t.mock.timers.setTime(start + 1_800_000);
  assert.equal(await s.seen(), digest('synthetic-secret-2'), 'use does not extend the TTL');
  assert.equal(await s.count(), 2);
  await s.h.behavior.setSettings({cacheTtlSeconds: 0});
  for (let index = 0; index < 3; index++) await s.run();
  assert.equal(await s.count(), 5);
  const {cache} = await s.cli(['diagnose', '--profile', 'routine']);
  assert.deepEqual([cache.enabled, cache.entriesCount], [false, 0]);
  for (const [name, values] of Object.entries({
    cacheTtlSeconds: [-1, 1.5, 7201], cacheMaxEntries: [0, 2049], cacheRefreshCooldownSeconds: [-1, 3601],
    projectDailyUpstreamSoftLimit: [-1, 100_001], projectDailyUpstreamHardLimit: [-1, 0.5], totalDailyUpstreamWarningLimit: [-1],
    projectDailyUpstreamLimits: ['[]', '{"p":{"hard":-1}}', '{"p":{"other":1}}', 'x'],
  })) for (const value of values) await assert.rejects(s.h.behavior.setSettings({[name]: value}), undefined, name + '=' + value);
});

const scope = {projectId: 'p', profile: 'routine', hostId: 'h', vaultId: 'v', token: 'synthetic-token-a'};
const policy = {instance: 'i', epoch: 1, ttlSeconds: 60, maxEntries: 2, refreshCooldownSeconds: 30};
const never = new AbortController().signal;
async function memory(t, emptied) {
  const {createKeyCache} = await import('./dist/test/cache.js');
  // Every buffer that ever held a value, to prove that it was overwritten and not only dropped.
  const buffers = [], alloc = Buffer.alloc;
  t.mock.method(Buffer, 'alloc', (...args) => {const made = alloc(...args); buffers.push(made); return made;});
  const cache = createKeyCache(emptied);
  t.after(() => cache.clear());
  let reads = 0;
  const get = (item, options = {}) => cache.open({
    scope, policy, keys: [{item, field: 'f'}], signal: never,
    fetch: async () => {reads++; return {fields: [{label: 'f', value: 'synthetic-secret-' + item}]};}, ...options,
  }).read({item, field: 'f'});
  const held = () => buffers.map(buffer => buffer.every(byte => byte === 0) ? '' : buffer.toString());
  return {cache, get, held, reads: () => reads};
}

test('the least recently used entry is evicted and overwritten with zeros', async t => {
  const m = await memory(t);
  await m.get('a'); await m.get('b');
  assert.equal(await m.get('a'), 'synthetic-secret-a');
  await m.get('c');
  assert.deepEqual(m.held(), ['synthetic-secret-a', '', 'synthetic-secret-c']);
  assert.deepEqual(m.cache.status('p'), {hits: 1, misses: 3, evictions: 1, entriesCount: 2});
  assert.deepEqual(m.cache.status('q'), {hits: 0, misses: 0, evictions: 0, entriesCount: 0});
  await m.get('a');
  assert.equal(m.reads(), 3);
  await m.get('b');
  assert.equal(m.reads(), 4);
});

test('expiry, clearing and a new epoch overwrite the values with zeros', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1_000_000});
  let emptied = 0;
  const m = await memory(t, () => {emptied++;});
  await m.get('a');
  t.mock.timers.tick(30_000);
  await m.get('b');
  t.mock.timers.tick(30_000);
  assert.deepEqual(m.held(), ['', 'synthetic-secret-b'], 'expiry needs no further call');
  assert.equal(emptied, 0);
  t.mock.timers.tick(30_000);
  assert.deepEqual(m.held(), ['', '']);
  assert.equal(emptied, 1);
  await m.get('a');
  assert.equal(m.cache.clear({projectId: 'other'}), 0);
  assert.equal(m.cache.clear({projectId: 'p'}), 1);
  await m.get('a');
  assert.equal(m.cache.clear({vaultId: 'other'}), 0);
  assert.equal(m.cache.clear({vaultId: 'v'}), 1);
  await m.get('a');
  assert.equal(m.held().filter(Boolean).length, 1);
  assert.equal(m.cache.clear(), 1);
  assert.equal(m.held().filter(Boolean).length, 0);
  await m.get('a');
  await m.get('b', {policy: {...policy, epoch: 2}});
  assert.deepEqual(m.held().filter(Boolean), ['synthetic-secret-b'], 'an entry of an older epoch is gone before the read');
  await m.get('a', {policy: {...policy, instance: 'j', epoch: 1}});
  assert.deepEqual(m.held().filter(Boolean), ['synthetic-secret-a']);
});

test('a zero TTL keeps nothing, not even for a moment, and shares no reads', async t => {
  const m = await memory(t);
  const off = {policy: {...policy, ttlSeconds: 0}};
  await Promise.all([m.get('a', off), m.get('a', off)]);
  assert.equal(m.reads(), 2);
  assert.deepEqual(m.held(), []);
});

test('a read is stopped when its last reader leaves, not before', async t => {
  const m = await memory(t);
  const first = new AbortController(), second = new AbortController();
  let stopped = 0;
  const fetch = (_, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => {stopped++; reject(new Error('stopped'));}));
  const works = [first, second].map(({signal}) => assert.rejects(m.get('a', {signal, fetch})));
  first.abort();
  await works[0];
  assert.equal(stopped, 0);
  second.abort();
  await works[1];
  assert.equal(stopped, 1);
});

test('the call count in a machine error is taken out of its text', async () => {
  const {takeUpstreamCalls, withUpstreamCalls} = await import('./dist/test/errors.js');
  const error = new Error('Host call failed: ' + withUpstreamCalls(new Error('synthetic failure'), 3).message);
  assert.equal(takeUpstreamCalls(error), 3);
  assert.equal(error.message, 'Host call failed: synthetic failure');
  assert.equal(takeUpstreamCalls(error), undefined);
});

test('a clock that moved back cannot extend an entry', async t => {
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000});
  const m = await memory(t);
  await m.get('a');
  t.mock.timers.setTime(900_000);
  await m.get('a');
  assert.equal(m.reads(), 2);
});

test('a read that was running when the cache was cleared is not kept', async t => {
  const m = await memory(t);
  let finish;
  const pending = m.get('a', {fetch: () => new Promise(resolve => {finish = () => resolve({fields: [{label: 'f', value: 'synthetic-secret-old'}]});})});
  await setImmediate();
  m.cache.clear({vaultId: 'v'});
  const next = m.get('a');
  finish();
  assert.equal(await pending, 'synthetic-secret-old');
  assert.equal(await next, 'synthetic-secret-a');
  assert.equal(await m.get('a'), 'synthetic-secret-a');
});

test('a repeated read updates every cached field of the item, and a removed field is dropped', async t => {
  const m = await memory(t);
  const answers = fields => ({fetch: async () => ({fields: Object.entries(fields).map(([label, value]) => ({label, value}))})});
  const field = (name, options) => m.cache.open({
    scope, signal: never, keys: [{item: 'a', field: name}], policy: {...policy, refreshCooldownSeconds: 0, maxEntries: 9},
    fetch: async () => {throw new Error('unexpected read');}, ...options,
  }).read({item: 'a', field: name});
  const first = {user: 'u1', f: 'p1', old: 'o1'};
  await field('user', answers(first));
  await field('old', answers(first));
  await field('f', {...answers({user: 'u2', f: 'p2'}), refresh: true});
  assert.equal(await field('user'), 'u2');
  assert.equal(await field('f'), 'p2');
  assert.deepEqual(m.held().filter(Boolean).sort(), ['p2', 'u2'], 'the replaced values are overwritten');
  await assert.rejects(field('old'), /unexpected read/);
});

test('parallel commands share one read, and a failed read is not remembered', async t => {
  const s = await stand(t);
  await s.item('Example', {credential: 'synthetic-secret-1', another: 'synthetic-secret-2'});
  const another = {keys: {API_KEY: {item: 'Example', field: 'another'}}};
  await s.file('hold', '');
  const running = [s.run(), s.run(), s.run(another)];
  while (await s.count() < 1) await delay(5);
  await delay(60);
  await s.remove('hold');
  const results = await Promise.all(running);
  assert(results.every(result => result.exitCode === 0));
  assert.equal(results.reduce((sum, result) => sum + result.upstreamCalls, 0), 1);
  assert.equal(await s.count(), 1);
  assert.equal((await s.run(another)).upstreamCalls, 0);
  await s.cli(['cache-clear']);
  await s.file('fail', '[ERROR] synthetic-secret-1');
  const failed = await Promise.all([s.run(), s.run()]);
  assert(failed.every(result => result.code === 'op-exit'));
  await s.remove('fail');
  assert.equal((await s.run()).exitCode, 0);
});

test('a cancelled caller neither stops a shared read nor leaves an abandoned one behind', async t => {
  const s = await stand(t);
  await s.item('Example', {credential: 'synthetic-secret-1'});
  const cancellable = () => {
    const controller = new AbortController();
    return {controller, work: s.run({}, {...context, signal: controller.signal})};
  };
  await s.file('hold', '');
  const first = cancellable();
  while (await s.count() < 1) await delay(5);
  const follower = s.run();
  await delay(30);
  first.controller.abort();
  assert.equal((await first.work).completed, false);
  await delay(30);
  await s.remove('hold');
  assert.equal((await follower).exitCode, 0);
  assert.equal(await s.count(), 1);
  await s.cli(['cache-clear']);
  await s.file('hold', '');
  const alone = cancellable();
  while (await s.count() < 2) await delay(5);
  alone.controller.abort();
  await alone.work;
  await s.remove('hold');
  assert.equal((await s.run()).upstreamCalls, 1);
});

test('every write through the plugin retires cached entries at once, even when the machine misses the reset', async t => {
  const vault = 'a'.repeat(26), spare = 'b'.repeat(26);
  let failing = false;
  const s = await stand(t, {
    routes: binary => [agentRoute(binary, {vaultId: vault}), agentRoute(binary, {profile: 'second', vaultId: spare}),
      desktopRoute(binary, {profile: 'setup', hostId: 'owner-mac', vaultId: vault}),
      agentRoute(binary, {profile: 'intake', vaultId: vault, requireApproval: true, allowAgentCommands: false})],
    settings: {projectDailyUpstreamHardLimit: 0},
    reply: ({method, input}) => {
      const answers = {
        store: {itemId: 'example-item', verified: true},
        tidy: {results: (input.steps ?? []).map(step => ({kind: step.kind, ok: true}))},
        importFiles: {results: [{file: '/example/file', state: 'imported'}]},
        importMigrationPayload: {file: '/example/file', state: 'imported'},
        verify: {verified: true, cleaned: true},
      };
      if (failing && answers[method]) throw new Error('synthetic failure');
      return answers[method] ?? {prepareMigrationVault: {items: []}, readMigrationFile: {bytesBase64: '', sha256: '0'.repeat(64)}}[method];
    },
  });
  await s.item('Example', {credential: 'synthetic-secret-1'});
  const plan = JSON.stringify([{file: '/example/file', title: 'Example', kind: 'env', vaultId: vault, vaultLabel: 'Example'}]);
  const step = steps => () => s.h.behavior.runCli(['tidy', '--profile', 'setup', '--plan', JSON.stringify(steps)], context);
  const writes = {
    store: () => s.h.behavior.callAgentTool('oxi_op_store', {title: 'Example', profile: 'intake'}, context),
    verify: () => s.h.behavior.runCli(['verify', '--profile', 'intake'], context),
    archive: step([{kind: 'archive', vaultId: vault, item: 'Example'}]),
    move: step([{kind: 'move', vaultId: spare, item: 'Example', toVaultId: vault}]),
    'import on one machine': () => s.h.behavior.runCli(['migrate', '--profile', 'setup', '--mode', 'import', '--plan', plan, '--source-host', 'credential'], context),
    'import between machines': () => s.h.behavior.runCli(['migrate', '--profile', 'setup', '--mode', 'import', '--plan', plan], context),
  };
  for (const missed of [false, true]) {
    if (missed) s.dropped.add('clearCache');
    for (const [name, write] of Object.entries(writes)) for (failing of [false, true]) {
      await s.run();
      assert.equal((await s.run()).upstreamCalls, 0);
      await approve(s, write);
      assert.equal((await s.run()).upstreamCalls, 1, name + (failing ? ' with an unknown outcome' : '') + (missed ? ', reset missed' : ''));
    }
    failing = false;
  }
  await s.run({profile: 'second'});
  await approve(s, writes.store);
  assert.equal((await s.run({profile: 'second'})).upstreamCalls, 0, 'another vault keeps its entries');
  await s.run();
  await approve(s, step([{kind: 'same', a: {vaultId: vault, item: 'x'}, b: {vaultId: vault, item: 'y'}}]));
  assert.equal((await s.run()).upstreamCalls, 0, 'a comparison changes nothing');
  await s.h.behavior.setSettings({routes: JSON.stringify([agentRoute(s.binary, {vaultId: vault, label: 'Renamed'})])});
  assert.equal((await s.run()).upstreamCalls, 1, 'a settings change');
});

test('a reissue of agent access retires the keys read with the old account', async t => {
  const vault = 'a'.repeat(26);
  const s = await stand(t, {
    routes: binary => [agentRoute(binary, {vaultId: vault}), desktopRoute(binary, {profile: 'default', hostId: 'owner-mac', vaultId: 'b'.repeat(26)})],
    reply: ({method, input}) => ({
      issueServiceAccounts: {vaultId: vault, vaultName: input.vaultName, accounts: (input.accounts ?? []).map(x => ({profile: x.profile, token: 'synthetic-token-' + x.profile, recovered: false}))},
      probeScope: {vaultIds: [vault], writable: input.route?.profile === 'intake', writeFailure: 'permission-denied'},
      verify: {verified: true, cleaned: true},
    })[method],
  });
  await s.item('Example', {credential: 'synthetic-secret-1'});
  await s.run();
  s.dropped.add('clearCache');
  const reissue = ['automate', '--projects', project, '--profile', 'default', '--host', 'machine-a', '--session-hosts', JSON.stringify({'machine-a': s.binary}), '--reissue'];
  const result = await approve(s, () => s.h.behavior.runCli(reissue, context));
  assert.equal(JSON.parse(result.stdout).projects[0].state, 'configured', result.stdout + result.stderr);
  assert.equal((await s.run()).upstreamCalls, 1);
  assert.match((await s.calls()).at(-1), /^synthetic-token-routine\|/);
  await s.h.behavior.setSettings({projectDailyUpstreamHardLimit: 30});
  assert.match((await s.h.behavior.runCli(reissue, context)).stderr, /project-budget-exceeded/);
  assert.equal(s.h.inspection.pendingInteractions.length, 0, 'accounts that could not be proven are not issued');
});

test('a write and a plugin stop clear the memory of a connected machine at once', async t => {
  const s = await stand(t, {
    routes: binary => [agentRoute(binary), agentRoute(binary, {profile: 'intake', requireApproval: true, allowAgentCommands: false})],
    reply: ({method}) => method === 'store' ? {itemId: 'example-item', verified: true} : undefined,
  });
  await s.item('Example', {credential: 'synthetic-secret-1'});
  await s.run();
  const entries = async () => (await (await s.machines.get('machine-a')).experimental_call('cacheStatus', {projectId: project})).entriesCount;
  assert.equal(await entries(), 1);
  await approve(s, () => s.h.behavior.callAgentTool('oxi_op_store', {title: 'Example', profile: 'intake'}, context));
  await setImmediate();
  assert.equal(await entries(), 0);
  await s.run();
  assert.equal(await entries(), 1);
  await s.h.lifecycle.dispose();
  assert.equal(await entries(), 0);
});

test('a failing command keeps the cache, and a forced refresh is limited until cooldown or cache-clear', async t => {
  const s = await stand(t);
  await s.item('Example', {credential: 'synthetic-secret-1'});
  const start = Date.now();
  t.mock.timers.enable({apis: ['Date'], now: start});
  for (let index = 0; index < 5; index++) assert.equal((await s.run({argv: ['/bin/sh', '-c', 'exit 41']})).exitCode, 41);
  assert.equal(await s.count(), 1);
  await s.item('Example', {credential: 'synthetic-secret-2'});
  t.mock.timers.setTime(start + 59_000);
  const throttled = await s.run({refresh: true});
  assert.deepEqual([throttled.upstreamCalls, throttled.cache], [0, {hits: 1, misses: 0, refreshThrottled: true}]);
  assert.equal(await s.seen({refresh: true}), digest('synthetic-secret-1'));
  assert.equal(await s.count(), 1);
  t.mock.timers.setTime(start + 60_000);
  const refreshed = await s.run({refresh: true});
  assert.deepEqual([refreshed.upstreamCalls, refreshed.cache.refreshThrottled], [1, false]);
  assert.equal(await s.seen(), digest('synthetic-secret-2'), 'the refreshed value replaces the old one');
  assert.equal(await s.count(), 2);
  const command = ['exec', '--argv', '["/bin/sh","-c","true"]', '--keys', JSON.stringify(exec().keys)];
  for (const flag of ['--refresh', '--no-cache']) assert.equal((await s.cli([...command, flag])).cache.refreshThrottled, true, flag);
  assert.equal((await s.cli(command)).cache.refreshThrottled, false);
  assert.equal(await s.count(), 2);
  assert.deepEqual(await s.cli(['cache-clear']), {cleared: true, entriesCleared: 1, machines: [{name: 'Example machine-a', status: 'cleared', entriesCleared: 1}]});
  assert.equal((await s.cli([...command, '--refresh'])).upstreamCalls, 1, 'cache-clear also resets the cooldown');
  assert.equal(await s.count(), 3);
  s.dropped.add('clearCache');
  assert.equal((await s.cli(['cache-clear'])).machines[0].status, 'unavailable');
  assert.equal((await s.run()).upstreamCalls, 1, 'an unreachable machine drops the entry at its next command');
  await s.h.behavior.setSettings({cacheRefreshCooldownSeconds: 0});
  await s.run();
  assert.equal((await s.run({refresh: true})).upstreamCalls, 1);
});

test('cache-clear of one project keeps the entries of another', async t => {
  const s = await stand(t, {routes: binary => [agentRoute(binary), agentRoute(binary, {projectId: 'other-project', vaultId: 'vault-b'})]});
  await s.item('Example', {credential: 'synthetic-secret-1'});
  await s.run(); await s.run({}, other);
  await s.cli(['cache-clear'], other);
  assert.equal((await s.run()).upstreamCalls, 0);
  assert.equal((await s.run({}, other)).upstreamCalls, 1);
  assert.equal((await s.h.behavior.runCli(['cache-clear'], {projectId: 'unknown', threadId: 'x'})).exitCode, 1);
});

const budgetOf = async (s, who = context, command = 'diagnose') => (await s.cli([command, '--profile', 'routine'], who)).budget24h;
test('the hard limit stops new reads before op starts, keeps cached keys working and spares other projects', async t => {
  const s = await stand(t, {
    routes: binary => [agentRoute(binary), agentRoute(binary, {projectId: 'other-project'})],
    settings: {projectDailyUpstreamSoftLimit: 2, projectDailyUpstreamHardLimit: 3, totalDailyUpstreamWarningLimit: 4},
  });
  const start = Math.floor(Date.now() / minute) * minute;
  t.mock.timers.enable({apis: ['Date'], now: start});
  const key = item => ({keys: {API_KEY: {item, field: 'credential'}}});
  for (const item of ['A', 'B', 'C', 'D']) await s.item(item, {credential: 'synthetic-secret-' + item});
  await s.run(key('A'));
  assert.deepEqual(await budgetOf(s), {projectUpstreamCalls24h: 1, totalUpstreamCalls24h: 1, softLimit: 2, hardLimit: 3, state: 'ok', totalWarningLimit: 4, totalState: 'ok',
    totalHardLimit: 900, totalEmergencyReserve: 100, totalReservedInFlight: 0, totalAvailableForNormal: 799, totalAvailableForEmergency: 899});
  const warnings = () => s.h.inspection.logEntries.filter(entry => entry.level === 'warn' && entry.message.includes('1Password')).length;
  assert.equal(warnings(), 0);
  t.mock.timers.setTime(start + 10 * minute);
  await s.run(key('B'));
  assert.equal((await budgetOf(s)).state, 'warning');
  for (let index = 0; index < 4; index++) await s.run(key('B'));
  assert.equal(warnings(), 1);
  const pair = await s.run({keys: {A: {item: 'C', field: 'credential'}, B: {item: 'D', field: 'credential'}}});
  assert.equal(pair.code, 'project-budget-exceeded');
  assert.equal(await s.count(), 2, 'nothing is read when not everything fits');
  await s.run(key('C'));
  assert.deepEqual([(await budgetOf(s)).state, (await budgetOf(s, context, 'status')).state], ['exceeded', 'exceeded']);
  assert.equal(warnings(), 2);

  const refused = await s.run(key('D'));
  assert.deepEqual([refused.completed, refused.code], [false, 'project-budget-exceeded']);
  const cli = await s.h.behavior.runCli(['exec', '--argv', '["true"]', '--keys', JSON.stringify(key('D').keys)], context);
  assert.equal(cli.exitCode, 1);
  assert(cli.stderr.includes('project-budget-exceeded') && !cli.stderr.includes('an interrupted write may need recovery'));
  const refusals = (await s.history()).filter(row => row.failureCode === 'project-budget-exceeded');
  assert.deepEqual(refusals.map(row => [row.kind, row.state]), Array(3).fill(['exec', 'failed']));
  for (const item of ['A', 'B', 'C']) assert.equal((await s.run(key(item))).upstreamCalls, 0, 'a cached key costs nothing');
  assert.equal((await s.run({...key('C'), refresh: true})).cache.refreshThrottled, true);
  t.mock.timers.setTime(start + 12 * minute);
  assert.equal((await s.run({...key('C'), refresh: true})).code, 'project-budget-exceeded', 'a refresh after the cooldown is a read');
  assert.equal((await agentTool(s, 'oxi_op_keys')).code, 'project-budget-exceeded');
  assert.equal(await s.count(), 3);

  assert.equal((await s.run(key('A'), other)).upstreamCalls, 1);
  const theirs = await budgetOf(s, other);
  assert.deepEqual([theirs.projectUpstreamCalls24h, theirs.totalUpstreamCalls24h, theirs.state, theirs.totalState], [1, 4, 'ok', 'warning']);
  assert.equal(warnings(), 3, 'the shared total warns once');
  await s.run(key('B'), other);
  assert.equal(warnings(), 4, 'the other project reaches its own soft limit; the total does not repeat');

  await s.h.behavior.setSettings({cacheTtlSeconds: 0});
  t.mock.timers.setTime(start + day);
  assert.equal((await s.run(key('D'))).code, 'project-budget-exceeded');
  t.mock.timers.setTime(start + day + minute);
  assert.equal((await s.run(key('D'))).exitCode, 0, 'the window slides: the first read has left it');
  assert.equal((await budgetOf(s)).projectUpstreamCalls24h, 3);
});

test('zero disables a limit, one project can have its own limits, and defaults apply to older settings', async t => {
  const s = await stand(t);
  assert.deepEqual(await budgetOf(s), {projectUpstreamCalls24h: 0, totalUpstreamCalls24h: 0, softLimit: 200, hardLimit: 300, state: 'ok', totalWarningLimit: 800, totalState: 'ok',
    totalHardLimit: 900, totalEmergencyReserve: 100, totalReservedInFlight: 0, totalAvailableForNormal: 800, totalAvailableForEmergency: 900});
  assert.deepEqual((await s.cli(['status', '--profile', 'routine'])).cache, {
    enabled: true, ttlSeconds: 1800, maxEntries: 256, refreshCooldownSeconds: 60, hits: 0, misses: 0, evictions: 0, entriesCount: 0, unavailableMachines: 0});
  assert.equal((await s.cli(['diagnose', '--profile', 'routine'])).credentialCalls, 0);
  await s.item('Example', {credential: 'synthetic-secret-1'});
  await s.h.behavior.setSettings({cacheTtlSeconds: 0, projectDailyUpstreamHardLimit: 1, projectDailyUpstreamLimits: JSON.stringify({[project]: {soft: 0, hard: 0}})});
  for (let index = 0; index < 3; index++) assert.equal((await s.run()).exitCode, 0);
  const free = await budgetOf(s);
  assert.deepEqual([free.projectUpstreamCalls24h, free.state, free.hardLimit], [3, 'ok', 0]);
  await s.h.behavior.setSettings({projectDailyUpstreamLimits: JSON.stringify({[project]: {hard: 4}})});
  assert.equal((await s.run()).exitCode, 0);
  assert.equal((await s.run()).code, 'project-budget-exceeded');
});

test('parallel commands cannot spend the last reads twice', async t => {
  const s = await stand(t, {settings: {projectDailyUpstreamHardLimit: 2}});
  const items = ['A', 'B', 'C', 'D'];
  for (const item of items) await s.item(item, {credential: 'synthetic-secret-1'});
  const results = await Promise.all(items.map(item => s.run({keys: {API_KEY: {item, field: 'credential'}}})));
  assert.deepEqual(results.map(result => result.code ?? 'ok').sort(), ['ok', 'ok', 'project-budget-exceeded', 'project-budget-exceeded']);
  assert.equal(await s.count(), 2);
  assert.equal((await budgetOf(s)).projectUpstreamCalls24h, 2);
});

test('the count survives a restart and stores numbers only', async t => {
  const settings = {projectDailyUpstreamHardLimit: 2};
  const s = await stand(t, {settings});
  await s.item('Example', {credential: 'synthetic-secret-1'});
  await s.run(); await s.cli(['cache-clear']); await s.run();
  const keys = await s.bb.storage.kv.list('upstream-calls');
  assert.deepEqual(keys.sort(), ['upstream-calls', 'upstream-calls:' + project]);
  const kv = Object.fromEntries(await Promise.all(keys.map(async key => [key, await s.bb.storage.kv.get(key)])));
  assert.deepEqual(kv['upstream-calls'], [project]);
  assert(kv['upstream-calls:' + project].flat().every(Number.isInteger));
  const restarted = await stand(t, {settings, kv});
  await restarted.item('Example', {credential: 'synthetic-secret-1'});
  assert.equal((await restarted.run()).code, 'project-budget-exceeded');
  assert.equal((await budgetOf(restarted)).totalUpstreamCalls24h, 2);
});

test('failed, cancelled and lost commands are counted by what op really did', async t => {
  const s = await stand(t);
  await s.item('Example', {credential: 'synthetic-secret-1'});
  const used = async () => (await budgetOf(s)).projectUpstreamCalls24h;
  await s.file('fail', '[ERROR] 2026/01/02 03:04:05 (429) Too Many Requests: synthetic-secret-1');
  const limited = await s.run();
  assert.deepEqual([limited.code, limited.opFailure], ['op-rate-limited', 'rate-limited']);
  const [row] = await s.history();
  assert.deepEqual([row.failureCode, row.opFailure], ['op-rate-limited', 'rate-limited']);
  const cli = await s.h.behavior.runCli(['exec', '--argv', '["true"]', '--keys', JSON.stringify(exec().keys)], context);
  assert(cli.stderr.includes('op-rate-limited') && !cli.stderr.includes('an interrupted write may need recovery') && !cli.stderr.includes('upstream:'));
  assert.equal(await used(), 2, 'a refused request was still sent');
  await s.remove('fail');
  await s.run();
  assert.equal(await used(), 3);
  const cancel = new AbortController();
  const working = s.run({argv: ['/bin/sh', '-c', 'touch started; exec sleep 20']}, {...context, signal: cancel.signal});
  while (!existsSync(join(s.dir, 'started'))) await delay(5);
  cancel.abort();
  assert.equal((await working).completed, false);
  assert.equal(await used(), 3, 'a cancelled command that used the cache costs nothing');
  s.dropped.add('exec').add('upstreamUsage');
  await s.run();
  assert.equal(await used(), 4, 'an unknown outcome is counted as if the read happened');
});

test('all service account operations are counted, and none starts beyond the limit', async t => {
  const vault = 'a'.repeat(26);
  const reference = path => `op://${vault}/${path}`;
  const s = await stand(t, {routes: binary => [
    agentRoute(binary, {vaultId: vault, operations: [{name: 'deploy', argv: ['true'], references: {A: reference('one/f'), B: reference('one/g'), C: reference('two/f')}}]}),
    agentRoute(binary, {profile: 'intake', vaultId: vault, requireApproval: true, allowAgentCommands: false}),
  ]});
  await s.file('list', JSON.stringify([{id: 'one', title: 'One'}, {id: 'two', title: 'Two'}]));
  await s.file('get', JSON.stringify({id: vault}));
  await s.file('ratelimit', '');
  await s.file('--', '');
  await s.item('one', {f: 'x'}); await s.item('two', {f: 'x'});
  const used = async () => (await budgetOf(s)).projectUpstreamCalls24h;
  const costs = async (calls, launches, name, work) => {
    const before = [await used(), await s.count()];
    const outcome = await work();
    assert(!JSON.stringify(outcome).includes('upstream'), name + ' keeps its output');
    assert.deepEqual([await used() - before[0], await s.count() - before[1]], [calls, launches], name);
  };
  const cli = (...argv) => () => s.h.behavior.runCli(argv, context);
  await costs(3, 3, 'keys', () => agentTool(s, 'oxi_op_keys'));
  await costs(2, 2, 'service-health', cli('service-health', '--budget', '2'));
  await costs(1, 1, 'check', cli('check', '--profile', 'routine'));
  await costs(2, 1, 'run reads each referenced item in one launch', cli('run', 'deploy', '--profile', 'routine'));
  const before = [await used(), await s.count()];
  await cli('verify', '--profile', 'routine')();
  assert(await s.count() > before[1]);
  assert.equal(await used() - before[0], await s.count() - before[1], 'a failed verify');

  await s.h.behavior.setSettings({projectDailyUpstreamHardLimit: 1});
  const launched = await s.count();
  for (const argv of [['keys'], ['check', '--profile', 'routine'], ['verify', '--profile', 'intake'], ['store', 'New', '--profile', 'intake'],
    ['run', 'deploy', '--profile', 'routine'], ['service-health', '--budget', '1'], ['service-health', '--budget', '1', '--profile', 'intake']])
    assert.match((await cli(...argv)()).stderr, /project-budget-exceeded/, argv.join(' '));
  assert.equal(s.h.inspection.pendingInteractions.length, 0, 'no form opens for work that cannot start');
  assert.equal(await s.count(), launched);
  await s.h.behavior.setSettings({projectDailyUpstreamHardLimit: await used() + 2});
  assert.equal((await agentTool(s, 'oxi_op_keys')).code, 'project-budget-exceeded');
  assert.equal(await s.count(), launched + 1, 'a list that does not fit stops before the items are read');
});

test('the calls set aside for a fixed operation are what it really needs', async t => {
  const {upstreamCost} = await import('./dist/test/upstream.js');
  const dir = await mkdtemp(join(tmpdir(), 'oxi-op-cost-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const binary = join(dir, 'stand-in-op');
  // A small vault: list, template, create, get and delete, with one launch per line in the log.
  await writeFile(binary, '#!' + process.execPath + `
const fs = require('node:fs'), path = require('node:path'), at = name => path.join(__dirname, name);
const args = process.argv.slice(2), items = fs.existsSync(at('items')) ? JSON.parse(fs.readFileSync(at('items'))) : [];
const save = next => fs.writeFileSync(at('items'), JSON.stringify(next)), print = value => console.log(JSON.stringify(value));
fs.appendFileSync(at('calls'), args.join(' ') + '\\n');
if (args[0] === 'vault') print(args[1] === 'list' ? [{id: 'vault-a', name: 'Example'}] : {id: 'vault-a'});
else if (args[1] === 'list') print(items.map(({id, title}) => ({id, title})));
else if (args[1] === 'template') print({category: 'LOGIN', fields: [{id: 'username', label: 'username'}, {id: 'password', label: 'password'}]});
else if (args[1] === 'create') {
  const item = {...JSON.parse(fs.readFileSync(args[args.indexOf('--template') + 1])), id: 'item-1', vault: {id: 'vault-a'}};
  save([...items, item]); print(item);
} else if (args[1] === 'get') print(items.find(item => item.id === args[2]));
else save(items.filter(item => item.id !== args[2]));
`, {mode: 0o700});
  const host = await machine(t);
  const route = agentRoute(binary);
  for (const [method, input] of Object.entries({probeScope: {}, verify: {}, check: {}, store: {title: 'Example', username: 'example', password: 'synthetic-secret-1'}, serviceHealth: {budget: 2}})) {
    await writeFile(join(dir, 'calls'), '');
    const {upstreamCalls, ...result} = await host.experimental_call(method, {route, serviceAccountToken: 'synthetic-token-a', ...input});
    assert(!result.failed, JSON.stringify(result));
    assert.equal(upstreamCalls, (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n').length, method);
    const {most, least} = upstreamCost(method, {route, ...input});
    assert.deepEqual([most, least], [upstreamCalls, upstreamCalls], method);
    assert.equal(upstreamCost(method, {route: desktopRoute(binary), ...input}), undefined);
  }
});

/** Calls that projects made a moment ago, as the plugin stores them. */
const spent = calls => ({'upstream-calls': Object.keys(calls), ...Object.fromEntries(Object.entries(calls).map(([id, count]) => ['upstream-calls:' + id, [[Math.floor(Date.now() / minute), count]]]))});
const key = (item, field = 'credential') => ({keys: {API_KEY: {item, field}}});
const bothProjects = binary => [agentRoute(binary), agentRoute(binary, {projectId: 'other-project'})];
const totals = async (s, ...names) => {const report = await budgetOf(s); return names.map(name => report[name]);};
async function until(condition) {
  for (const end = performance.now() + 10_000; !await condition(); await delay(5)) assert(performance.now() < end, 'waited in vain for ' + condition);
}

/** The outcome of work that must be refused before a card; a card would otherwise wait for an answer. */
async function withoutCard(s, work) {
  let settled = false;
  const pending = work.finally(() => {settled = true;});
  await until(() => settled || s.h.inspection.pendingInteractions.length);
  const cards = [...s.h.inspection.pendingInteractions];
  for (const card of cards) s.h.behavior.cancelInteraction(card.id);
  assert.equal(cards.length, 0, 'a card was shown');
  return pending;
}

/** An emergency command whose card the owner approves. */
const emergency = (s, input, who) => approve(s, () => s.run({...input, useEmergencyReserve: true}, who));

test('four projects together stop at the shared limit without the reserve, and the refusal names the limit', async () => {
  const {createBudget} = await import('./dist/test/budget.js');
  const {errorCode} = await import('./dist/test/errors.js');
  const saved = new Map();
  const budget = createBudget({get: async name => saved.get(name), set: async (name, value) => {saved.set(name, value);}, delete: async name => {saved.delete(name);}});
  const total = {hard: 900, reserve: 100};
  const call = async (projectId, {most = 1, least = most, emergency = false, limit = total, calls = most} = {}) => {
    try {
      const reserved = await budget.reserve({projectId, most, least}, {soft: 200, hard: 300}, limit, emergency);
      await reserved.settle(calls);
      return 'ok';
    } catch (error) {return errorCode(error);}
  };
  const made = {};
  let last;
  for (const projectId of ['p1', 'p2', 'p3', 'p4']) {
    made[projectId] = 0;
    while (made[projectId] < 400 && (last = await call(projectId)) === 'ok') made[projectId]++;
    assert.equal(last, ['p3', 'p4'].includes(projectId) ? 'account-reserve-protected' : 'project-budget-exceeded', projectId);
  }
  assert.deepEqual(made, {p1: 300, p2: 300, p3: 200, p4: 0});
  assert.deepEqual(await budget.usage('p3'), {project: 200, total: 800, reserved: 0});
  assert.equal(await call('p1', {emergency: true}), 'project-budget-exceeded', 'the reserve does not lift the limit of a project');
  assert.equal(await call('p4', {most: 101}), 'account-budget-exceeded', 'more than even the reserve has');
  assert.equal(await call('p4', {most: 101, emergency: true}), 'account-budget-exceeded');
  for (let index = 0; index < 100; index++) assert.equal(await call('p4', {emergency: true}), 'ok');
  assert.equal(await call('p4', {emergency: true}), 'account-budget-exceeded', 'the shared limit holds for emergencies too');
  assert.equal(await call('p4'), 'account-budget-exceeded');
  assert.equal(await call('p4', {limit: {hard: 0, reserve: 100}}), 'ok', 'zero disables the shared limit');
  assert.equal((await budget.usage('p4')).total, 901);
});

test('a reserve as large as the limit leaves nothing to ordinary commands, and no reserve leaves everything', async t => {
  for (const [reserve, normal, code, state] of [[0, 3, 'account-budget-exceeded', 'exceeded'], [3, 0, 'account-reserve-protected', 'reserve'], [50, 0, 'account-reserve-protected', 'reserve']]) {
    const s = await stand(t, {settings: {totalDailyUpstreamHardLimit: 3, totalDailyUpstreamEmergencyReserve: reserve, cacheTtlSeconds: 0}});
    await s.item('A', {credential: 'synthetic-secret-1'});
    assert.deepEqual(await totals(s, 'totalAvailableForNormal', 'totalAvailableForEmergency', 'totalEmergencyReserve'), [normal, 3, reserve]);
    for (let index = 0; index < normal; index++) assert.equal((await s.run(key('A'))).exitCode, 0);
    assert.equal((await s.run(key('A'))).code, code, 'reserve ' + reserve);
    assert.equal(await s.count(), normal);
    assert.deepEqual(await totals(s, 'totalState'), [state]);
    for (let index = normal; index < 3; index++) assert.equal((await emergency(s, key('A'))).exitCode, 0);
    assert.equal((await s.run({...key('A'), useEmergencyReserve: true})).code, 'account-budget-exceeded');
    assert.equal(await s.count(), 3);
  }
  const free = await stand(t, {settings: {totalDailyUpstreamHardLimit: 0}, kv: spent({'third-project': 5000})});
  await free.item('A', {credential: 'synthetic-secret-1'});
  assert.equal((await free.run(key('A'))).exitCode, 0);
  assert.deepEqual(await totals(free, 'totalHardLimit', 'totalAvailableForNormal', 'totalAvailableForEmergency', 'totalState'), [0, null, null, 'warning']);
});

test('commands of several projects that run at once never pass the shared limit', async t => {
  const s = await stand(t, {routes: bothProjects, kv: spent({'third-project': 797})});
  for (const item of ['A', 'B', 'C', 'D']) await s.item(item, {credential: 'synthetic-secret-1'});
  await s.file('hold', '');
  const pair = {keys: {A: {item: 'A', field: 'credential'}, B: {item: 'B', field: 'credential'}}};
  const first = s.run(pair);
  await until(async () => await s.count() === 1);
  assert.deepEqual(await totals(s, 'totalUpstreamCalls24h', 'totalReservedInFlight', 'totalAvailableForNormal', 'totalAvailableForEmergency'), [797, 2, 1, 101]);
  assert.equal((await s.run(pair, other)).code, 'account-reserve-protected', 'one call is left, two are needed');
  const second = s.run(key('C'), other);
  await until(async () => await s.count() === 2);
  assert.equal((await s.run(key('D'))).code, 'account-reserve-protected');
  assert.equal((await s.run(key('D'), other)).code, 'account-reserve-protected');
  await s.remove('hold');
  assert.deepEqual([(await first).upstreamCalls, (await second).upstreamCalls], [2, 1]);
  assert.deepEqual(await totals(s, 'totalUpstreamCalls24h', 'totalReservedInFlight', 'totalAvailableForNormal', 'totalState'), [800, 0, 0, 'reserve']);
  assert.equal(await s.count(), 3);
});

test('failed and cancelled commands give back what they did not use and pay for what they did', async t => {
  const s = await stand(t, {kv: spent({'third-project': 790})});
  for (const item of ['A', 'B']) await s.item(item, {credential: 'synthetic-secret-1'});
  const pair = {keys: {A: {item: 'A', field: 'credential'}, B: {item: 'B', field: 'credential'}}};
  const state = () => totals(s, 'totalUpstreamCalls24h', 'totalReservedInFlight');
  for (const [text, code, total] of [['[ERROR] unexpected', 'op-exit', 791], ['(429) Too Many Requests', 'op-rate-limited', 792]]) {
    await s.file('fail', text);
    assert.equal((await s.run(pair)).code, code);
    assert.deepEqual(await state(), [total, 0], 'one of two reads was made: ' + code);
  }
  assert.equal((await agentTool(s, 'oxi_op_keys')).completed, false);
  assert.deepEqual(await state(), [793, 0], 'the failed list');
  await s.remove('fail');
  await s.file('hold', '');
  const cancel = new AbortController(), before = await s.count();
  const working = s.run(pair, {...context, signal: cancel.signal});
  await until(async () => await s.count() === before + 1);
  assert.deepEqual(await state(), [793, 2]);
  cancel.abort();
  assert.equal((await working).completed, false);
  await s.remove('hold');
  assert.deepEqual(await state(), [794, 0], 'the cancelled read');
});

test('only an explicit manual request uses the emergency reserve, and never more than the shared limit', async t => {
  const s = await stand(t, {kv: spent({'third-project': 800}), settings: {cacheTtlSeconds: 0}});
  await s.item('A', {credential: 'synthetic-secret-1'});
  const refused = await s.run(key('A'));
  assert.deepEqual([refused.completed, refused.code], [false, 'account-reserve-protected']);
  assert.match(refused.message, /reserve/);
  const argv = ['exec', '--argv', '["true"]', '--keys', JSON.stringify(key('A').keys)];
  assert.match((await s.h.behavior.runCli(argv, context)).stderr, /\[account-reserve-protected\]/);
  assert.equal(await s.count(), 0);
  assert.equal((await emergency(s, key('A'))).upstreamCalls, 1);
  assert.equal((await approve(s, () => s.h.behavior.runCli([...argv, '--use-emergency-reserve'], context))).exitCode, 0);
  assert.equal(await s.count(), 2);
  assert.deepEqual(await totals(s, 'totalUpstreamCalls24h', 'totalState', 'totalAvailableForNormal', 'totalAvailableForEmergency'), [802, 'reserve', 0, 98]);
  const history = await s.history();
  assert.deepEqual(history.map(row => [row.state, row.failureCode, row.useEmergencyReserve]).sort(), [
    ['completed', undefined, true], ['completed', undefined, true], ['failed', 'account-reserve-protected', undefined], ['failed', 'account-reserve-protected', undefined]]);
  const warnings = s.h.inspection.logEntries.filter(entry => entry.level === 'warn' && entry.message.startsWith('All projects'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /last 100 .* 900/);

  const full = await stand(t, {kv: spent({'third-project': 899})});
  for (const item of ['A', 'B']) await full.item(item, {credential: 'synthetic-secret-1'});
  assert.equal((await emergency(full, key('A'))).exitCode, 0);
  const last = await full.run({...key('B'), useEmergencyReserve: true});
  assert.equal(last.code, 'account-budget-exceeded');
  assert.equal(await full.count(), 1);
  assert.deepEqual(await totals(full, 'totalUpstreamCalls24h', 'totalState', 'totalAvailableForEmergency'), [900, 'exceeded', 0]);
});

test('only the owner opens the reserve, for one command that the card shows in full', async t => {
  const s = await stand(t, {kv: spent({'third-project': 830}), settings: {cacheTtlSeconds: 0}});
  for (const item of ['A', 'B']) await s.item(item, {f: 'synthetic-secret-1', g: 'synthetic-secret-2'});
  const input = {argv: ['/bin/sh', '-c', 'touch ran'], keys: {X: {item: 'A', field: 'f'}, Y: {item: 'A', field: 'g'}, Z: {item: 'B', field: 'f'}}, useEmergencyReserve: true};
  const ran = () => existsSync(join(s.dir, 'ran'));
  const ask = async (who = context) => {
    const work = s.run(input, who);
    await until(() => s.h.inspection.pendingInteractions.length);
    return {work: work.catch(error => error.message), card: s.h.inspection.pendingInteractions[0]};
  };
  const {work, card} = await ask();
  assert.deepEqual([await s.count(), ran()], [0, false], 'nothing starts before the approval');
  const lines = card.payload.purpose.split('\n');
  assert.match(lines[0], /аварийного резерва: до 2, осталось 70\.$/);
  assert.equal(lines[1], 'Команда целиком: /bin/sh -c "touch ran"');
  assert.equal(lines[2], 'Выполнится на: Example machine-a');
  assert.deepEqual(card.payload.secrets.map(x => [x.variable, x.item, x.field]), [['X', 'A', 'f'], ['Y', 'A', 'g'], ['Z', 'B', 'f']]);
  assert(!secretText.test(JSON.stringify(card)));
  s.h.behavior.submitInteraction(card.id, {approved: true});
  assert.equal((await work).upstreamCalls, 2);
  assert(ran());
  await unlink(join(s.dir, 'ran'));

  const unchanged = async (name, state) => {
    assert.deepEqual([await s.count(), ran(), s.h.inspection.pendingInteractions.length], [2, false, 0], name);
    assert.deepEqual(await totals(s, 'totalUpstreamCalls24h', 'totalReservedInFlight'), [832, 0], name);
    const [row] = await s.history();
    assert.deepEqual([row.state, row.useEmergencyReserve], [state, true], name);
  };
  const declined = await ask();
  s.h.behavior.cancelInteraction(declined.card.id);
  await declined.work;
  await unchanged('one approval is not kept for the next command', 'cancelled');
  const odd = await ask();
  s.h.behavior.submitInteraction(odd.card.id, {approved: false});
  await odd.work;
  await unchanged('an answer that is not an approval', 'cancelled');
  const gone = new AbortController();
  const left = await ask({...context, signal: gone.signal});
  s.h.behavior.submitInteraction(left.card.id, {approved: true});
  gone.abort();
  await left.work;
  await unchanged('a caller that is gone', 'cancelled');
  const leaving = new AbortController();
  const late = await ask({...context, signal: leaving.signal});
  s.state.lookup = () => leaving.abort();
  s.h.behavior.submitInteraction(late.card.id, {approved: true});
  await late.work;
  s.state.lookup = undefined;
  await unchanged('a caller that leaves during the last checks', 'cancelled');
  const changed = await ask();
  await s.h.behavior.setSettings({routes: JSON.stringify([agentRoute(s.binary, {vaultId: 'vault-b'})])});
  s.h.behavior.submitInteraction(changed.card.id, {approved: true});
  assert.equal((await changed.work).code, 'routes-changed');
  await unchanged('other settings than the approved ones', 'failed');
  const offline = await ask();
  s.offline.add('machine-a');
  s.h.behavior.submitInteraction(offline.card.id, {approved: true});
  assert.equal((await offline.work).code, 'execution_host_offline');
  await unchanged('a machine that went away', 'failed');
});

test('the owner is asked only when the reserve is really needed and can help', async t => {
  const s = await stand(t, {settings: {totalDailyUpstreamHardLimit: 3, totalDailyUpstreamEmergencyReserve: 1}});
  for (const item of ['A', 'B', 'C']) await s.item(item, {credential: 'synthetic-secret-1'});
  const ask = input => withoutCard(s, s.run({...input, useEmergencyReserve: true}));
  assert.equal((await ask(key('A'))).upstreamCalls, 1, 'ordinary calls are left');
  assert.equal((await ask({...key('A'), argv: ['/bin/sh', '-c', 'exit 3']})).exitCode, 3);
  assert.equal((await ask(key('B'))).upstreamCalls, 1);
  assert.equal((await ask(key('A'))).upstreamCalls, 0, 'a key in memory');
  assert.equal((await ask({keys: {A: {item: 'C', field: 'credential'}, B: {item: 'D', field: 'credential'}}})).code, 'account-budget-exceeded', 'more than the reserve has');
  const long = await withoutCard(s, s.h.behavior.runCli(['exec', '--argv', JSON.stringify(['echo', 'x'.repeat(1600)]), '--keys', JSON.stringify(key('C').keys), '--use-emergency-reserve'], context));
  assert.match(long.stderr, /command-too-long/);
  assert.equal((await withoutCard(s, s.run(key('C')))).code, 'account-reserve-protected', 'without the option nobody is asked');
  assert.equal((await emergency(s, key('C'))).upstreamCalls, 1);
  assert.equal(await s.count(), 3);
});

test('a session started by an automation never gets the emergency reserve', async t => {
  const s = await stand(t, {kv: spent({'third-project': 800})});
  await s.item('A', {credential: 'synthetic-secret-1'});
  s.state.origin = 'automations';
  assert.equal((await withoutCard(s, s.run({...key('A'), useEmergencyReserve: true}))).code, 'reserve-not-in-automation');
  const cli = await withoutCard(s, s.h.behavior.runCli(['exec', '--argv', '["true"]', '--keys', JSON.stringify(key('A').keys), '--use-emergency-reserve'], context));
  assert.equal(cli.exitCode, 1);
  assert.match(cli.stderr, /\[reserve-not-in-automation\]/);
  assert.deepEqual(await s.history(), []);
  assert.equal(await s.count(), 0);
  assert.equal((await s.run(key('A'))).code, 'account-reserve-protected', 'nor by leaving the option out');
  assert.equal(s.h.inspection.pendingInteractions.length, 0, 'the owner is not asked either');
  s.state.origin = 'example-plugin';
  assert.equal((await emergency(s, key('A'))).exitCode, 0);
});

test('the emergency reserve is refused where the service account is not used', async t => {
  const s = await stand(t, {routes: binary => [agentRoute(binary), desktopRoute(binary, {profile: 'default'})]});
  for (const input of [{profile: 'default', useEmergencyReserve: true}, {useEmergencyReserve: true, fallbackDesktop: true}])
    assert.equal(JSON.parse(await withoutCard(s, s.h.behavior.callAgentTool('oxi_op_exec', exec(input), context))).code, 'invalid-input');
  assert.equal(await s.count(), 0);
});

test('keys in memory work without any shared budget left, and a cold read names the limit that stopped it', async t => {
  // One call is open to ordinary commands, one more is the reserve.
  const s = await stand(t, {routes: bothProjects, settings: {totalDailyUpstreamHardLimit: 2, totalDailyUpstreamEmergencyReserve: 1}});
  for (const item of ['A', 'B', 'C']) await s.item(item, {credential: 'synthetic-secret-' + item, another: 'synthetic-secret-1'});
  await s.run(key('A'));
  const warm = async () => {
    for (const input of [{}, {useEmergencyReserve: true}, {refresh: true}]) {
      const result = await s.run({...key('A'), ...input});
      assert.deepEqual([result.exitCode, result.upstreamCalls, result.cache.hits], [0, 0, 1], JSON.stringify(input));
    }
  };
  await warm();
  assert.equal((await s.run(key('B'))).code, 'account-reserve-protected');
  assert.equal((await s.run(key('A', 'another'))).code, 'account-reserve-protected', 'a field that is not in memory is a read');
  assert.equal((await s.run({keys: {A: {item: 'A', field: 'credential'}, B: {item: 'B', field: 'credential'}, C: {item: 'C', field: 'credential'}}})).code, 'account-budget-exceeded', 'two reads do not fit into the reserve either');
  assert.equal((await emergency(s, key('B'))).upstreamCalls, 1);
  assert.deepEqual(await totals(s, 'totalUpstreamCalls24h', 'totalState', 'totalAvailableForEmergency'), [2, 'exceeded', 0]);
  await warm();
  assert.equal((await s.run(key('B'))).upstreamCalls, 0, 'what an emergency read is reused too');
  for (const input of [{}, {useEmergencyReserve: true}]) assert.equal((await s.run({...key('C'), ...input})).code, 'account-budget-exceeded');
  assert.equal(await s.count(), 2);
  const states = (await s.history()).filter(row => row.failureCode?.startsWith('account-')).map(row => row.state);
  assert.deepEqual(states, Array(5).fill('failed'), 'a refusal leaves nothing to review');
});

test('the project limit is named first when it alone would have refused the read', async t => {
  const s = await stand(t, {routes: bothProjects, settings: {projectDailyUpstreamHardLimit: 1, totalDailyUpstreamHardLimit: 2, totalDailyUpstreamEmergencyReserve: 0}});
  for (const item of ['A', 'B']) await s.item(item, {credential: 'synthetic-secret-1'});
  await s.run(key('A'));
  assert.equal((await s.run(key('B'))).code, 'project-budget-exceeded');
  assert.equal((await s.run({...key('B'), useEmergencyReserve: true})).code, 'project-budget-exceeded');
  await s.run(key('A'), other);
  assert.equal((await s.run(key('B'))).code, 'project-budget-exceeded');
  await s.h.behavior.setSettings({projectDailyUpstreamHardLimit: 2});
  assert.equal((await s.run(key('B'))).code, 'account-budget-exceeded');
  assert.equal(await s.count(), 2);
});

test('operations that need several calls respect the shared limit as a whole', async t => {
  const vault = 'a'.repeat(26);
  const s = await stand(t, {kv: spent({'third-project': 797}), routes: binary => [
    agentRoute(binary, {vaultId: vault, operations: [{name: 'deploy', argv: ['true'], references: Object.fromEntries(['A', 'B', 'C', 'D'].map(name => [name, `op://${vault}/${name}/f`]))}]}),
    agentRoute(binary, {profile: 'intake', vaultId: vault, requireApproval: true, allowAgentCommands: false}),
  ]});
  const total = async () => (await totals(s, 'totalUpstreamCalls24h'))[0];
  const cli = (...argv) => s.h.behavior.runCli(argv, context);
  for (const item of ['A', 'B', 'C']) await s.item(item, {f: 'x', g: 'y'});
  await s.file('get', JSON.stringify({id: vault}));
  await s.file('ratelimit', '');
  // Three calls are left; each of these needs more.
  for (const argv of [['store', 'New', '--profile', 'intake'], ['verify', '--profile', 'intake'], ['run', 'deploy', '--profile', 'routine']])
    assert.match((await withoutCard(s, cli(...argv))).stderr, /account-reserve-protected/, argv.join(' '));
  assert.equal(await s.count(), 0);
  await s.file('list', JSON.stringify(['A', 'B', 'C'].map(id => ({id, title: id}))));
  assert.equal((await agentTool(s, 'oxi_op_keys')).code, 'account-reserve-protected');
  assert.deepEqual([await s.count(), await total()], [1, 798], 'the list stops before the items and pays for itself');
  assert.equal((await s.run({keys: {A: {item: 'A', field: 'f'}, B: {item: 'A', field: 'g'}}})).upstreamCalls, 1, 'fields of one item are one call');
  assert.match((await cli('service-health', '--budget', '2')).stderr, /account-reserve-protected/);
  assert.equal((await cli('service-health', '--budget', '1')).exitCode, 0);
  assert.equal(await total(), 800);
  for (const argv of [['service-health', '--budget', '1'], ['check', '--profile', 'routine'], ['keys']])
    assert.match((await cli(...argv)).stderr, /account-reserve-protected/, argv.join(' '));
  assert.equal(await s.count(), 3);
});

test('two fields of one item set aside one call, two items set aside two', async t => {
  const s = await stand(t, {settings: {cacheTtlSeconds: 0}});
  for (const item of ['A', 'B']) await s.item(item, {f: 'x', g: 'y'});
  for (const [second, calls] of [['A', 1], ['B', 2]]) {
    const before = await s.count();
    await s.file('hold', '');
    const working = s.run({keys: {F: {item: 'A', field: 'f'}, G: {item: second, field: 'g'}}});
    await until(async () => await s.count() > before);
    assert.deepEqual(await totals(s, 'totalReservedInFlight'), [calls]);
    await s.remove('hold');
    assert.equal((await working).upstreamCalls, calls);
  }
});

test('calls that run out while a card waits stop the approved work and name the limit', async t => {
  for (const [calls, argv] of [[796, ['store', 'New', '--profile', 'intake']], [799, ['service-health', '--budget', '1', '--profile', 'intake']]]) {
    const s = await stand(t, {kv: spent({'third-project': calls}), routes: binary => [agentRoute(binary), agentRoute(binary, {profile: 'intake', requireApproval: true, allowAgentCommands: false})]});
    await s.item('A', {credential: 'synthetic-secret-1'});
    const work = s.h.behavior.runCli(argv, context);
    await until(() => s.h.inspection.pendingInteractions.length);
    await s.run(key('A'));
    const result = await approve(s, () => work);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /account-reserve-protected/, argv[0]);
    assert.equal(await s.count(), 1, 'only the other command');
  }
});

test('work that is never refused is set aside in full, so nothing else takes its calls', async () => {
  const {createBudget} = await import('./dist/test/budget.js');
  const {upstreamCost} = await import('./dist/test/upstream.js');
  const budget = createBudget({get: async () => undefined, set: async () => {}, delete: async () => {}});
  const total = {hard: 3, reserve: 1}, limits = {soft: 0, hard: 1};
  const route = agentRoute('op');
  for (const [method, calls] of [['deleteSelftest', 3], ['runPrepared', 1]]) {
    const cost = upstreamCost(method, {route});
    assert.deepEqual([cost.most, cost.unrefused], [calls, true]);
    const reserved = await budget.reserve(cost, limits, total);
    assert.equal(reserved.granted, calls);
    assert.equal((await budget.usage(project)).reserved, calls);
    await reserved.settle(calls);
  }
  assert.deepEqual(await budget.usage(project), {project: 4, total: 4, reserved: 0});
  await assert.rejects(budget.reserve({projectId: 'other-project', most: 1, least: 1}, limits, total, true), /account-budget-exceeded/);
});

test('the shared limits are bounded settings, and the reports contact nothing and name no key', async t => {
  const s = await stand(t, {kv: spent({'third-project': 850})});
  await s.h.behavior.setSettings({totalDailyUpstreamWarningLimit: 0});
  for (const command of ['diagnose', 'status']) {
    const report = await s.cli([command, '--profile', 'routine']);
    assert.deepEqual(report.budget24h, {
      projectUpstreamCalls24h: 0, totalUpstreamCalls24h: 850, softLimit: 200, hardLimit: 300, state: 'ok', totalWarningLimit: 0, totalState: 'reserve',
      totalHardLimit: 900, totalEmergencyReserve: 100, totalReservedInFlight: 0, totalAvailableForNormal: 0, totalAvailableForEmergency: 50}, command);
    if (command === 'diagnose') assert.equal(report.credentialCalls, 0);
    assert(!secretText.test(JSON.stringify(report)));
  }
  assert.equal(await s.count(), 0);
  for (const name of ['totalDailyUpstreamHardLimit', 'totalDailyUpstreamEmergencyReserve']) {
    for (const value of [-1, 1.5, 100_001, 'x']) await assert.rejects(async () => s.h.behavior.setSettings({[name]: value}), undefined, name + ' ' + value);
    for (const value of [0, 100_000]) await s.h.behavior.setSettings({[name]: value});
  }
});

test('setup of several projects asks for approval only if the shared limit covers all of them', async t => {
  const names = ['project-1', 'project-2'];
  const s = await stand(t, {kv: spent({'third-project': 750}), routes: binary => [
    desktopRoute(binary, {profile: 'default'}), ...names.map(projectId => desktopRoute(binary, {projectId, profile: 'default', vaultId: 'vault-' + projectId})),
  ]});
  const automate = projects => s.h.behavior.runCli(['automate', '--projects', projects.join(','), '--profile', 'default', '--host', 'machine-a', '--session-hosts', JSON.stringify({'machine-a': s.binary})], context);
  // Fifty calls are left and each project can need thirty.
  assert.match((await withoutCard(s, automate(names))).stderr, /account-reserve-protected/);
  const one = automate(names.slice(0, 1));
  await until(() => s.h.inspection.pendingInteractions.length);
  s.h.behavior.cancelInteraction(s.h.inspection.pendingInteractions[0].id);
  assert.match((await one).stdout, /^Cancelled/);
});

test('listing keys again costs one call until a write, a changed setting or cache-clear', async t => {
  const s = await stand(t, {routes: binary => [agentRoute(binary), agentRoute(binary, {profile: 'intake', requireApproval: true, allowAgentCommands: false})]});
  await s.file('list', JSON.stringify(['one', 'two'].map(id => ({id, title: id, version: 1, updated_at: '2026-01-01T00:00:00Z'}))));
  await s.item('one', {f: 'synthetic-secret-1'}); await s.item('two', {f: 'synthetic-secret-2'});
  const cost = async () => {
    const before = [await s.count(), (await budgetOf(s)).projectUpstreamCalls24h];
    const listed = await agentTool(s, 'oxi_op_keys');
    assert.deepEqual(listed, {items: [{item: 'one', fields: ['f']}, {item: 'two', fields: ['f']}]});
    const calls = await s.count() - before[0];
    assert.equal((await budgetOf(s)).projectUpstreamCalls24h - before[1], calls, 'the budget counts the real calls');
    return calls;
  };
  assert.deepEqual([await cost(), await cost()], [3, 1]);
  assert.equal((await s.cli(['cache-clear'])).cleared, true);
  assert.deepEqual([await cost(), await cost()], [3, 1]);
  await approve(s, () => s.h.behavior.runCli(['verify', '--profile', 'intake'], context));
  assert.deepEqual([await cost(), await cost()], [3, 1], 'a write through the plugin, whatever its outcome');
  await s.h.behavior.setSettings({cacheTtlSeconds: 900});
  assert.deepEqual([await cost(), await cost()], [3, 1]);
  await s.h.behavior.setSettings({cacheTtlSeconds: 0});
  assert.deepEqual([await cost(), await cost()], [3, 3]);
});

test('the process that holds the cache is kept while it has entries, and released afterwards', async t => {
  const s = await stand(t);
  await s.item('Example', {credential: 'synthetic-secret-1'});
  await s.run();
  const host = await s.machines.get('machine-a');
  const leases = () => host.experimental_getRetainedWorkerLeaseCount();
  assert.equal(leases(), 1);
  await s.run();
  assert.equal(leases(), 1);
  await s.cli(['cache-clear']);
  assert.equal(leases(), 0);
  await s.run();
  assert.equal(leases(), 1);
  await s.h.behavior.setSettings({cacheTtlSeconds: 0});
  await s.run();
  assert.equal(leases(), 0);
});

test('stopping the machine process overwrites the values', async t => {
  const s = await stand(t);
  await s.item('Example', {credential: 'synthetic-secret-1'});
  const buffers = [], alloc = Buffer.alloc;
  t.mock.method(Buffer, 'alloc', (...args) => {const made = alloc(...args); buffers.push(made); return made;});
  await s.run();
  const held = () => buffers.filter(buffer => buffer.includes('synthetic-secret-1')).length;
  assert.equal(held(), 1);
  await (await s.machines.get('machine-a')).experimental_dispose();
  assert.equal(held(), 0);
});

test('no key value or token reaches storage, history, logs, reports or errors', async t => {
  const s = await stand(t, {settings: {cacheRefreshCooldownSeconds: 0, projectDailyUpstreamSoftLimit: 1, projectDailyUpstreamHardLimit: 3}});
  await s.item('Example', {credential: 'synthetic-secret-1'});
  const texts = [];
  const note = value => texts.push(typeof value === 'string' ? value : JSON.stringify(value));
  note(await s.run({argv: ['/bin/sh', '-c', 'echo "$API_KEY"']}));
  note(await s.run({argv: ['/bin/sh', '-c', 'echo "$API_KEY"; exit 1'], refresh: true}));
  for (const command of ['diagnose', 'status']) note(await s.cli([command, '--profile', 'routine']));
  note(await s.cli(['cache-clear']));
  await s.file('fail', '(429) synthetic-secret-1');
  for (let index = 0; index < 3; index++) note(await s.run());
  note((await s.h.behavior.runCli(['exec', '--argv', '["true"]', '--keys', JSON.stringify(exec().keys)], context)).stderr);
  note(await s.history());
  note(s.h.inspection.logEntries);
  for (const key of await s.bb.storage.kv.list()) note([key, await s.bb.storage.kv.get(key)]);
  note(await (await s.machines.get('machine-a')).experimental_call('cacheStatus', {projectId: project}));
  for (const expected of ['project-budget-exceeded', 'op-rate-limited', 'upstream-calls', '<concealed>', '"warn"'])
    assert(texts.some(text => text.includes(expected)), expected);
  for (const text of texts) assert.doesNotMatch(text, secretText);
  // Between server and machine only the token travels, in the call that needs it.
  for (const call of s.h.inspection.experimental_hostRpcCalls) assert(!JSON.stringify(call.input).includes('synthetic-secret'));
});
