import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, unlink, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {experimental_createHostEntryHarness} from '@get-bb/plugin-sdk/testing/host';

const policy = {instance: '00000000-0000-4000-8000-000000000001', epoch: 1, ttlSeconds: 600, maxEntries: 50, refreshCooldownSeconds: 60};
const secret = 'synthetic-secret';
const entry = (id, version = 1, changes = {}) => ({id, title: 'Item ' + id, version, updated_at: `2026-01-0${version}T00:00:00Z`, ...changes});
let copies = 0;

// The host entry of one machine with a stand-in op, which logs each launch and answers from files.
async function machine(t) {
  const dir = await mkdtemp(join(tmpdir(), 'oxi-op-list-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  await mkdir(join(dir, 'items'));
  const opBinary = join(dir, 'stand-in-op');
  await writeFile(opBinary, `#!/bin/sh
dir=$(dirname "$0")
printf '%s|%s\\n' "$OP_SERVICE_ACCOUNT_TOKEN" "$*" >> "$dir/calls"
if [ "$1 $2" = "item get" ]; then
  while [ -e "$dir/hold" ]; do sleep 0.02; done
  cat "$dir/items/$3"
else cat "$dir/list"; fi
`, {mode: 0o700});
  const {default: hostEntry} = await import('./dist/test/host.js?list=' + ++copies);
  const host = experimental_createHostEntryHarness(hostEntry);
  t.after(() => host.experimental_dispose());
  const route = {projectId: 'project-a', profile: 'routine', hostId: 'machine-a', vaultId: 'vault-a', opBinary, authentication: 'service-account',
    tokenSetting: 'projectServiceAccounts', requireApproval: false, allowAgentCommands: true, operations: []};
  const calls = async () => existsSync(join(dir, 'calls')) ? (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n') : [];
  return {
    host, calls,
    hold: () => writeFile(join(dir, 'hold'), ''),
    proceed: () => unlink(join(dir, 'hold')),
    vault: entries => writeFile(join(dir, 'list'), JSON.stringify(entries)),
    item: (id, ...labels) => writeFile(join(dir, 'items', id), JSON.stringify({id, notes: secret + '-note', fields: labels.map(label => ({label, value: secret + '-' + label}))})),
    unreadable: id => unlink(join(dir, 'items', id)),
    list: ({route: changes, signal, ...input} = {}) =>
      host.experimental_call('listKeys', {route: {...route, ...changes}, serviceAccountToken: 'synthetic-token-a', cache: policy, ...input}, {signal}),
    clear: selection => host.experimental_call('clearCache', selection),
    count: async () => (await calls()).length,
  };
}
async function twoItems(t) {
  const m = await machine(t);
  await m.vault([entry('one'), entry('two')]);
  await m.item('one', 'credential');
  await m.item('two', 'user', 'password');
  return m;
}
async function until(check) {
  const deadline = Date.now() + 10_000;
  while (!await check()) {
    assert(Date.now() < deadline, 'timed out');
    await delay(5);
  }
}
const both = [{item: 'Item one', fields: ['credential']}, {item: 'Item two', fields: ['user', 'password']}];

test('an unchanged vault costs one call to list again', async t => {
  const m = await twoItems(t);
  assert.deepEqual(await m.list(), {items: both, upstreamCalls: 3});
  for (let index = 0; index < 3; index++) assert.deepEqual(await m.list(), {items: both, upstreamCalls: 1});
  assert.equal(await m.count(), 6);
});

test('answers that will be compared or remembered never come from the cache of op', async t => {
  const m = await twoItems(t);
  await m.list();
  assert((await m.calls()).every(call => call.endsWith('--cache=false')));
});

test('only new and changed items are read, and titles always come from the list', async t => {
  const m = await twoItems(t);
  await m.list();
  await m.item('two', 'token');
  await m.vault([entry('one'), entry('two', 2, {title: 'Renamed'})]);
  assert.deepEqual(await m.list(), {items: [both[0], {item: 'Renamed', fields: ['token']}], upstreamCalls: 2});
  assert.match((await m.calls()).at(-1), /item get two /);
  const redated = entry('one', 1, {updated_at: '2026-02-01T00:00:00Z'});
  await m.vault([redated, entry('two', 2)]);
  assert.equal((await m.list()).upstreamCalls, 2, 'a new date alone is a change');
  const reversioned = entry('two', 3, {updated_at: entry('two', 2).updated_at});
  await m.vault([redated, reversioned]);
  assert.equal((await m.list()).upstreamCalls, 2, 'a new version alone is a change');
  await m.item('three', 'credential');
  await m.vault([entry('three'), redated, reversioned]);
  const added = await m.list();
  assert.deepEqual([added.upstreamCalls, added.items.map(x => x.item)], [2, ['Item three', 'Item one', 'Item two']]);
});

test('a removed item is forgotten and read again if it returns', async t => {
  const m = await twoItems(t);
  await m.list();
  await m.vault([entry('one')]);
  assert.deepEqual(await m.list(), {items: [both[0]], upstreamCalls: 1});
  await m.vault([entry('one'), entry('two')]);
  assert.deepEqual(await m.list(), {items: both, upstreamCalls: 2});
});

test('an item without a version or a date is read every time', async t => {
  const m = await twoItems(t);
  for (const changes of [{version: undefined}, {updated_at: undefined}, {version: 'x'}, {updated_at: ''}]) {
    await m.vault([entry('one'), entry('two', 1, changes)]);
    await m.list();
    assert.deepEqual(await m.list(), {items: both, upstreamCalls: 2}, JSON.stringify(changes));
  }
});

test('names are not shared across token, project, profile, machine and vault', async t => {
  const m = await twoItems(t);
  await m.list();
  for (const input of [{serviceAccountToken: 'synthetic-token-b'}, {route: {projectId: 'project-b'}}, {route: {profile: 'second'}}, {route: {hostId: 'machine-b'}}, {route: {vaultId: 'vault-b'}}]) {
    assert.equal((await m.list(input)).upstreamCalls, 3, JSON.stringify(input));
    assert.equal((await m.list(input)).upstreamCalls, 1);
  }
  assert.equal((await m.list()).upstreamCalls, 1);
});

test('clearing and a new epoch forget the names of the selected project or vault only', async t => {
  const m = await twoItems(t);
  const theirs = {route: {projectId: 'project-b', vaultId: 'vault-b'}};
  await m.list(); await m.list(theirs);
  await m.clear({projectId: 'project-a'});
  assert.deepEqual([(await m.list()).upstreamCalls, (await m.list(theirs)).upstreamCalls], [3, 1]);
  await m.clear({vaultId: 'vault-b'});
  assert.deepEqual([(await m.list()).upstreamCalls, (await m.list(theirs)).upstreamCalls], [1, 3]);
  const newer = {cache: {...policy, epoch: 2}};
  assert.equal((await m.list(newer)).upstreamCalls, 3, 'the machine had missed the reset');
  assert.equal((await m.list()).upstreamCalls, 3, 'an outdated request does not use the names');
  assert.equal((await m.list(newer)).upstreamCalls, 1, 'nor does it change them');
  assert.equal((await m.list({cache: {...policy, instance: '00000000-0000-4000-8000-000000000002'}})).upstreamCalls, 3);
});

test('names read before a reset are not kept', async t => {
  const m = await twoItems(t);
  await m.hold();
  const running = m.list();
  await until(async () => await m.count() === 3);
  await m.clear({vaultId: 'vault-a'});
  await m.proceed();
  assert.deepEqual((await running).items, both);
  assert.equal((await m.list()).upstreamCalls, 3);
});

test('nothing is reused with a TTL of 0 or without a policy', async t => {
  const m = await twoItems(t);
  for (const cache of [{...policy, ttlSeconds: 0}, undefined])
    for (let index = 0; index < 2; index++) assert.equal((await m.list({cache})).upstreamCalls, 3);
  assert.equal(m.host.experimental_getRetainedWorkerLeaseCount(), 0);
});

test('the budget counts only the items that must be read', async t => {
  const m = await twoItems(t);
  const limited = maxUpstreamCalls => m.list({maxUpstreamCalls, upstreamAvailable: {project: maxUpstreamCalls}});
  await assert.rejects(limited(2), /\[upstream:1\].*project-budget-exceeded/);
  assert.equal(await m.count(), 1, 'refused before the first item');
  assert.equal((await limited(3)).upstreamCalls, 3);
  assert.equal((await limited(1)).upstreamCalls, 1, 'an unchanged vault fits into the last call');
  await m.vault([entry('one'), entry('two', 2)]);
  await assert.rejects(limited(1), /project-budget-exceeded/);
  assert.equal((await limited(2)).upstreamCalls, 2);
});

test('parallel lists read every item once', async t => {
  const m = await twoItems(t);
  const results = await Promise.all([m.list(), m.list(), m.list()]);
  for (const {items} of results) assert.deepEqual(items, both);
  assert.equal(await m.count(), 3 + 2);
});

test('a waiting list can be cancelled, and a cancelled one does not block the next', async t => {
  const m = await twoItems(t);
  await m.hold();
  const first = new AbortController(), second = new AbortController();
  const running = m.list({signal: first.signal});
  await until(async () => await m.count() === 3);
  const waiting = m.list({signal: second.signal});
  second.abort();
  await assert.rejects(waiting);
  const next = m.list();
  await delay(50);
  assert.equal(await m.count(), 3, 'the next one still waits for the first');
  first.abort();
  await assert.rejects(running);
  await m.proceed();
  assert.deepEqual((await next).items, both);
});

test('items read before a failure are not read again', async t => {
  const m = await twoItems(t);
  await m.list();
  await m.item('one', 'token');
  await m.vault([entry('one', 2), entry('two')]);
  await m.unreadable('one');
  await assert.rejects(m.list());
  await m.item('one', 'credential');
  assert.deepEqual(await m.list(), {items: both, upstreamCalls: 2});
});

test('the process stays while it knows names and is released after they are cleared', async t => {
  const m = await twoItems(t);
  const leases = () => m.host.experimental_getRetainedWorkerLeaseCount();
  await m.list();
  assert.equal(leases(), 1);
  await m.clear({projectId: 'project-b'});
  assert.equal(leases(), 1);
  await m.clear({});
  assert.equal(leases(), 0);
});

test('the memory is limited and is emptied a day after the last use', async t => {
  const {createItemNames, itemNameLimits} = await import('./dist/test/item-names.js');
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1_700_000_000_000});
  let emptied = 0;
  const names = createItemNames(() => {emptied++;});
  t.after(() => names.clear());
  const at = projectId => names.open({projectId, vaultId: 'v'}, projectId);
  const a = at('a'), b = at('b');
  a.keep(entry('one'), ['credential']);
  assert.deepEqual(a.recall(entry('one')), ['credential']);
  assert.equal(b.recall(entry('one')), undefined);
  for (let index = 0; index < itemNameLimits.items; index++) b.keep(entry('n' + index), ['f']);
  assert.equal(names.size, itemNameLimits.items);
  assert.equal(a.recall(entry('one')), undefined, 'the oldest one made room');
  t.mock.timers.tick(itemNameLimits.keptMs / 2);
  b.recall(entry('n5'));
  t.mock.timers.tick(itemNameLimits.keptMs / 2);
  assert.deepEqual([names.size, emptied], [1, 0], 'use extends the time');
  t.mock.timers.tick(itemNameLimits.keptMs / 2);
  assert.deepEqual([names.size, emptied], [0, 1]);
});

test('no value, note or token reaches the memory or the answer', async () => {
  const {listVaultKeys} = await import('./dist/test/core.js');
  const kept = [];
  const run = async (_binary, args) => JSON.stringify(args[1] === 'list' ? [{...entry('one'), additional_information: secret}]
    : {id: 'one', notes: secret, fields: [{label: 'credential', value: secret}, {label: 'a/b', value: secret}, {value: secret}]});
  const memory = {recall: () => undefined, keep: (...given) => {kept.push(given);}, retainOnly: ids => {kept.push([...ids]);}};
  const result = await listVaultKeys(run, {OP_SERVICE_ACCOUNT_TOKEN: secret}, 'v', undefined, Infinity, {}, memory);
  assert.deepEqual(result, {items: [{item: 'Item one', fields: ['credential']}]});
  assert.deepEqual(kept, [['one'], [{id: 'one', version: 1, updated_at: '2026-01-01T00:00:00Z'}, ['credential']]]);
});
