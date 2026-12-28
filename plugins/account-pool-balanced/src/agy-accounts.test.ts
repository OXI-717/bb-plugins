import {expect, it} from 'vitest';
import {AgyAccounts} from './agy-accounts.js';
import {agyAccountRpc, agyStatusSchema, type AgyPlace} from './agy-account-wire.js';
import {agyMachinesFixture} from './agy-machines-fixture.js';

const NOW = 1_900_000_000_000, LOGIN = '11111111-1111-4111-8111-111111111111', KEY = 'native-agy-connections-v1', BOTH = ['host-one', 'host-two'];
async function setup(more: Parameters<typeof agyMachinesFixture>[0] = {}) {
  const f = agyMachinesFixture({now: () => NOW, ...more}), agy = f.create();
  await agy.initialize();
  const status = async () => agyStatusSchema.parse(await agy.status());
  const connect = async (accountId: string | null, hostIds: string[], exitId = 'exit-one') =>
    agyAccountRpc['agyAccounts.connect'].output.parse(await agy.connect({accountId, hostIds, exitId}));
  const made = async (hostIds = BOTH, exitId = 'exit-one') => {
    const answer = await connect(null, hostIds, exitId);
    if (answer.state !== 'saved') throw Error(answer.code);
    return answer.accountId;
  };
  const signIn = async (place: AgyPlace, who: string) => {
    const login = await agy.loginStart({...place, again: false});
    if (login.state !== 'started') throw Error('Not started');
    expect(await agy.loginSubmit({...place, loginId: login.loginId, pasted: `code-for-${who}`})).toEqual({state: 'complete'});
    return agy.check(place);
  };
  const account = async (accountId: string) => (await status()).accounts.find(item => item.accountId === accountId)!;
  return {...f, agy, status, connect, made, signIn, account};
}

it('connects a new account on two machines and switches each on after its own first good check', async () => {
  const f = await setup();
  expect((await f.status()).exits).toEqual(['one', 'three', 'two'].map(name => ({id: `exit-${name}`, label: `Exit ${name}`, free: true, holder: null, hostIds: BOTH})));
  const accountId = await f.made();
  expect(accountId).toMatch(/^native-account-[0-9a-f]{8}$/);
  expect(f.pool[accountId]).toEqual({hostIds: BOTH, label: 'Antigravity · Exit one', email: null, enabled: []});
  for (const machine of Object.values(f.machines)) expect(machine.accounts).toEqual({[accountId]: {state: 'empty', exit: 'exit-one'}});
  expect(await f.account(accountId)).toEqual({accountId, exit: {id: 'exit-one', label: 'Exit one'},
    machines: BOTH.map(hostId => ({hostId, state: 'empty', accepted: false, check: null, conflict: null}))});
  expect((await f.status()).exits.find(exit => exit.id === 'exit-one')!.free).toBe(false);

  // Before the sign-in the check tells about the network and the hooks and switches nothing on.
  expect(await f.agy.check({accountId, hostId: 'host-one'})).toEqual({state: 'done'});
  expect((await f.account(accountId)).machines[0]).toMatchObject({accepted: false, check: {login: 'sign-in-needed', exit: 'ok', hooks: 'ok', at: NOW}});
  expect(f.agy.unchecked(accountId, 'host-one')).toBe(true);

  await f.signIn({accountId, hostId: 'host-one'}, 'anna');
  expect(f.pool[accountId]).toMatchObject({label: 'anna@example.com', email: 'anna@example.com', enabled: ['host-one']});
  expect(BOTH.map(hostId => f.agy.unchecked(accountId, hostId))).toEqual([false, true]);
  await f.signIn({accountId, hostId: 'host-two'}, 'anna');
  expect(f.pool[accountId]!.enabled).toEqual(BOTH);
  expect((await f.account(accountId)).machines).toEqual(BOTH.map(hostId => ({hostId, state: 'signed-in', accepted: true, conflict: null,
    check: {email: 'anna@example.com', login: 'ok', exit: 'ok', models: 'ok', hooks: 'ok', at: NOW, seen: 'anna@example.com'}})));
  expect(f.journal).toEqual(BOTH.map(hostId => ({accountId, hostId, refusal: null})));

  // A later check tells what is wrong but turns no switch, neither off nor back on.
  f.machines['host-one']!.wrong = {hooks: 'hooks-missing'};
  await f.agy.check({accountId, hostId: 'host-one'});
  expect((await f.account(accountId)).machines[0]).toMatchObject({accepted: true, check: {hooks: 'hooks-missing'}});
  expect(await f.agy.repair({accountId, hostId: 'host-one'})).toEqual({state: 'done'});
  expect((await f.account(accountId)).machines[0]).toMatchObject({check: {hooks: 'ok'}});
  expect(f.pool[accountId]!.enabled).toEqual(BOTH);
});

it.each(['accept', 'acceptance'] as const)('finishes the switching on with the next check after a failure in the middle: %s', async write => {
  const f = await setup(), accountId = await f.made(['host-one']), place = {accountId, hostId: 'host-one'};
  f.broken[write] = true;
  await expect(f.signIn(place, 'anna')).rejects.toThrow('cannot be written');
  f.broken[write] = false;
  // What was not saved is gone with the process.
  const next = f.create();
  await next.initialize();
  expect(next.unchecked(accountId, 'host-one')).toBe(true);
  expect(await next.check(place)).toEqual({state: 'done'});
  expect(next.unchecked(accountId, 'host-one')).toBe(false);
  expect(f.pool[accountId]).toMatchObject({enabled: ['host-one'], email: 'anna@example.com'});
});

it('checks only when asked: neither reading the page nor a start does it', async () => {
  const f = await setup(), accountId = await f.made();
  await f.status();
  await f.create().initialize();
  expect(f.calls.map(({method}) => method).filter(method => !['agyDescribe', 'agyCreate'].includes(method))).toEqual([]);
  expect((await f.account(accountId)).machines.every(({check}) => check === null)).toBe(true);
});

it.each([
  ['the login', {login: 'network'}], ['the exit', {exit: 'exit-mismatch'}], ['the models', {models: 'no-models'}], ['the hooks', {hooks: 'hooks-missing'}],
] as const)('leaves a machine switched off when %s is wrong', async (_name, wrong) => {
  const f = await setup(), accountId = await f.made(['host-one']);
  f.machines['host-one']!.wrong = wrong;
  expect(await f.signIn({accountId, hostId: 'host-one'}, 'anna')).toEqual({state: 'done'});
  expect(f.pool[accountId]!.enabled).toEqual([]);
  expect(f.agy.unchecked(accountId, 'host-one')).toBe(true);
});

it('goes on after a failure with the same account', async () => {
  const f = await setup();
  f.machines['host-two']!.refuse = {agyCreate: 'failed'};
  const first = await f.connect(null, BOTH);
  expect(first).toMatchObject({state: 'saved', failed: [{hostId: 'host-two', code: 'failed'}]});
  const {accountId} = first as {accountId: string};
  expect((await f.account(accountId)).machines.map(({state}) => state)).toEqual(['empty', 'absent']);
  f.machines['host-two']!.refuse = {agyCreate: 'silent'};
  expect(await f.connect(accountId, ['host-two'])).toMatchObject({failed: [{hostId: 'host-two', code: 'no-answer'}]});
  f.machines['host-two']!.refuse = {};

  // The server starts again in between.
  const later = f.create();
  await later.initialize();
  expect(later.unchecked(accountId, 'host-one')).toBe(true);
  expect(await later.connect({accountId, hostIds: ['host-two'], exitId: 'exit-one'})).toEqual({state: 'saved', accountId, failed: []});
  expect(Object.keys(f.pool)).toEqual([accountId]);
  expect(Object.values(f.machines).map(machine => Object.keys(machine.accounts))).toEqual([[accountId], [accountId]]);
});

it('gives a working account its second machine over the same exit and leaves the first one alone', async () => {
  const f = await setup(), accountId = await f.made(['host-one']);
  await f.signIn({accountId, hostId: 'host-one'}, 'anna');
  expect(await f.connect(accountId, ['host-two'], 'exit-two')).toEqual({state: 'refused', code: 'other-exit'});
  expect(await f.connect(accountId, BOTH)).toEqual({state: 'saved', accountId, failed: []});
  expect(BOTH.map(hostId => f.agy.unchecked(accountId, hostId))).toEqual([false, true]);
  await f.signIn({accountId, hostId: 'host-two'}, 'anna');
  expect(f.pool[accountId]!.enabled).toEqual(BOTH);
});

it('gives no exit twice, on whatever machine it is taken', async () => {
  const f = await setup({machines: {'host-two': {accounts: {'account-old': {state: 'legacy', exit: 'exit-two'}}}}});
  f.pool['account-old'] = {hostIds: ['host-two'], label: 'old@example.com', email: 'old@example.com', enabled: ['host-two']};
  // The first machine knows nothing about the old account and calls its exit free.
  expect((await f.status()).exits.find(exit => exit.id === 'exit-two')!.free).toBe(false);
  expect(await f.connect(null, ['host-one'], 'exit-two')).toEqual({state: 'refused', code: 'exit-busy'});
  // Asleep, it still holds what it last told, after a restart too.
  f.machines['host-two']!.status = 'disconnected';
  const later = f.create();
  await later.initialize();
  expect((await later.status()).exits.find(exit => exit.id === 'exit-two')!.free).toBe(false);
  expect(await later.connect({accountId: null, hostIds: ['host-one'], exitId: 'exit-two'})).toEqual({state: 'refused', code: 'exit-busy'});
  // A machine that has left BB cannot come back with its exits.
  delete f.machines['host-two'];
  expect((await later.status()).exits.find(exit => exit.id === 'exit-two')!.free).toBe(true);
});

it('does not promise one exit to two accounts that are made at the same time', async () => {
  const f = await setup();
  const answers = await Promise.all([f.connect(null, ['host-one']), f.connect(null, ['host-two'])]);
  expect(answers.map(answer => answer.state === 'refused' ? answer.code : answer.state)).toEqual(['saved', 'exit-busy']);
  expect(Object.keys(f.pool)).toHaveLength(1);
});

it('makes nothing where a machine is silent, has no command or lacks the exit', async () => {
  const f = await setup({machines: {'host-two': {installed: false}}});
  expect((await f.status()).machines).toEqual([
    {hostId: 'host-one', name: 'Laptop', state: 'ready', client: 'ok'}, {hostId: 'host-two', name: 'Server', state: 'missing', client: null}]);
  expect(await f.connect(null, BOTH)).toEqual({state: 'refused', code: 'machine-unavailable'});
  Object.assign(f.machines['host-two']!, {installed: true, refuse: {agyDescribe: 'silent'}});
  expect((await f.status()).machines[1]!.state).toBe('silent');
  expect(await f.connect(null, BOTH)).toEqual({state: 'refused', code: 'machine-unavailable'});
  Object.assign(f.machines['host-two']!, {refuse: {}, exits: {'exit-two': 'Exit two'}});
  expect(await f.connect(null, BOTH)).toEqual({state: 'refused', code: 'exit-busy'});
  expect(await f.connect('stranger', ['host-one'])).toEqual({state: 'refused', code: 'account-not-found'});
  expect(f.pool).toEqual({});
  expect(f.calls.some(({method}) => method === 'agyCreate')).toBe(false);
});

it('leaves no trace of an account that the pool has no room for', async () => {
  const f = await setup();
  for (let index = 0; index < 8; index++) f.pool[`other-${index}`] = {hostIds: [], label: '', email: null, enabled: []};
  expect(await f.connect(null, BOTH)).toEqual({state: 'refused', code: 'executor-limit'});
  expect(f.saved.get(KEY)).toMatchObject({accounts: {}});
  expect((await f.status()).exits.every(({free}) => free)).toBe(true);
});

it('refuses another email on the second machine and the email of another account', async () => {
  const f = await setup(), first = await f.made();
  await f.signIn({accountId: first, hostId: 'host-one'}, 'anna');
  await f.signIn({accountId: first, hostId: 'host-two'}, 'boris');
  expect((await f.account(first)).machines.map(({conflict, accepted}) => [conflict, accepted])).toEqual([[null, true], ['other-email', false]]);
  const second = await f.made(['host-one'], 'exit-two');
  await f.signIn({accountId: second, hostId: 'host-one'}, 'anna');
  expect((await f.account(second)).machines[0]).toMatchObject({conflict: 'email-taken', accepted: false});
  // The account that already works is not blamed for it.
  expect((await f.account(first)).machines[0]!.conflict).toBeNull();
  expect(f.pool[second]!.enabled).toEqual([]);
  await f.signIn({accountId: second, hostId: 'host-one'}, 'clara');
  expect(f.pool[second]!.enabled).toEqual(['host-one']);
  await f.signIn({accountId: first, hostId: 'host-two'}, 'anna');
  expect(f.pool[first]!.enabled).toEqual(BOTH);
});

it('refuses another email on a new machine also when the sign-in of the first one has ended', async () => {
  const f = await setup(), accountId = await f.made(), [one, two] = BOTH.map(hostId => ({accountId, hostId}));
  await f.signIn(one!, 'anna');
  f.machines['host-one']!.accounts[accountId]!.state = 'sign-in-needed';
  await f.agy.check(one!);
  expect((await f.account(accountId)).machines[0]).toMatchObject({accepted: true, check: {email: null, seen: 'anna@example.com'}});
  await f.signIn(two!, 'boris');
  expect((await f.account(accountId)).machines[1]).toMatchObject({accepted: false, conflict: 'other-email'});
  expect(f.pool[accountId]!.enabled).toEqual(['host-one']);
  await f.signIn(two!, 'anna');
  expect((await f.account(accountId)).machines[1]).toMatchObject({accepted: true, conflict: null});
  expect(f.pool[accountId]!.enabled).toEqual(BOTH);
});

it('gives an account on one machine its new email, and the name only where that was the former one', async () => {
  const f = await setup(), accountId = await f.made(['host-one']), place = {accountId, hostId: 'host-one'};
  await f.signIn(place, 'anna');
  f.broken.accept = true;
  await expect(f.signIn(place, 'boris')).rejects.toThrow('cannot be written');
  expect(f.pool[accountId]).toMatchObject({label: 'anna@example.com', email: 'anna@example.com'});
  f.broken.accept = false;
  // The next check finishes what broke off.
  await f.agy.check(place);
  expect(f.pool[accountId]).toMatchObject({label: 'boris@example.com', email: 'boris@example.com'});
  f.pool[accountId]!.label = 'My name';
  await f.signIn(place, 'clara');
  expect(f.pool[accountId]).toMatchObject({label: 'My name', email: 'clara@example.com'});
  // The former emails are free again.
  const other = {accountId: await f.made(['host-two'], 'exit-two'), hostId: 'host-two'};
  await f.signIn(other, 'anna');
  expect(f.pool[other.accountId]!.enabled).toEqual(['host-two']);
  // An email that another account has is not taken over.
  await f.signIn(place, 'anna');
  expect((await f.account(accountId)).machines[0]!.conflict).toBe('email-taken');
  expect(f.pool[accountId]).toMatchObject({label: 'My name', email: 'clara@example.com'});
});

it('waits with the new email until all machines that are switched on have it', async () => {
  const f = await setup(), accountId = await f.made(), [one, two] = BOTH.map(hostId => ({accountId, hostId}));
  await f.signIn(one!, 'anna');
  await f.signIn(two!, 'anna');
  await f.signIn(one!, 'boris');
  expect(f.pool[accountId]).toMatchObject({label: 'anna@example.com', email: 'anna@example.com'});
  expect((await f.account(accountId)).machines.map(({conflict}) => conflict)).toEqual(['other-email', 'other-email']);
  // A detour changes nothing.
  await f.signIn(two!, 'clara');
  expect(f.pool[accountId]).toMatchObject({label: 'anna@example.com', email: 'anna@example.com'});
  await f.signIn(two!, 'boris');
  expect(f.pool[accountId]).toMatchObject({label: 'boris@example.com', email: 'boris@example.com'});
  // A machine that is switched off does not hold it up.
  f.pool[accountId]!.enabled = ['host-one'];
  await f.signIn(one!, 'dora');
  expect(f.pool[accountId]).toMatchObject({label: 'dora@example.com', email: 'dora@example.com'});
});

it('takes the email that the machines have, not one that the owner wrote into the card', async () => {
  const f = await setup(), accountId = await f.made(), [one, two] = BOTH.map(hostId => ({accountId, hostId}));
  await f.signIn(one!, 'anna');
  f.pool[accountId]!.email = 'note@example.com';
  await f.signIn(two!, 'anna');
  expect(f.pool[accountId]!.enabled).toEqual(BOTH);
  // Nothing has changed on the machines, so the note stays.
  await f.agy.check(one!);
  expect(f.pool[accountId]!.email).toBe('note@example.com');
});

it('knows an account connected the old way and lets it only be checked', async () => {
  const f = await setup({machines: {'host-one': {accounts: {'account-old': {state: 'legacy', exit: 'exit-one', email: 'old@example.com'}}}}});
  f.pool['account-old'] = {hostIds: BOTH, label: 'old@example.com', email: 'old@example.com', enabled: BOTH};
  // The second machine has the command but no profile of this account, so nothing is offered there.
  expect((await f.account('account-old')).machines).toEqual([{hostId: 'host-one', state: 'legacy', accepted: true, check: null, conflict: null}]);
  expect(await f.agy.check({accountId: 'account-old', hostId: 'host-one'})).toEqual({state: 'done'});
  expect((await f.account('account-old')).machines[0]!.check).toMatchObject({email: 'old@example.com', login: 'ok'});
  expect(f.agy.ownExit('account-old')).toBe(false);
  expect(f.agy.unchecked('account-old', 'host-one')).toBe(false);
  f.machines['host-one']!.refuse = {agyRepair: 'legacy'};
  expect(await f.agy.repair({accountId: 'account-old', hostId: 'host-one'})).toEqual({state: 'refused', code: 'legacy'});
});

it('asks a machine only about accounts that Pooler has there', async () => {
  const f = await setup(), accountId = await f.made(['host-one']), before = f.calls.length;
  for (const place of [{accountId, hostId: 'host-two'}, {accountId: 'stranger', hostId: 'host-one'}]) {
    for (const run of [() => f.agy.check(place), () => f.agy.repair(place), () => f.agy.loginStart({...place, again: false})]) await expect(run()).rejects.toThrow('not on this machine');
  }
  expect(f.calls).toHaveLength(before);
});

it('takes the empty profile of a removed account away and keeps a signed-in one with its exit', async () => {
  const f = await setup(), accountId = await f.made();
  await f.signIn({accountId, hostId: 'host-two'}, 'anna');
  delete f.pool[accountId];
  await f.agy.removed(accountId);
  expect(Object.values(f.machines).map(machine => Object.keys(machine.accounts))).toEqual([[], [accountId]]);
  expect(f.saved.get(KEY)).toMatchObject({accounts: {}, checks: {}});
  expect((await f.status()).exits.find(exit => exit.id === 'exit-one')!.free).toBe(false);
});

it('does not switch on an account that was removed during its check', async () => {
  const f = await setup(), accountId = await f.made(['host-one']);
  Object.assign(f.machines['host-one']!.accounts[accountId]!, {state: 'signed-in', email: 'anna@example.com'});
  const checking = f.agy.check({accountId, hostId: 'host-one'});
  while (!f.calls.some(({method}) => method === 'agyCheck')) await Promise.resolve();
  delete f.pool[accountId];
  await f.agy.removed(accountId);
  expect(await checking).toEqual({state: 'refused', code: 'unknown-account'});
  expect(f.saved.get(KEY)).toMatchObject({accounts: {}, checks: {}});
});

it('keeps the pasted text out of errors, the journal and the storage', async () => {
  const f = await setup(), accountId = await f.made(['host-one']), place = {accountId, hostId: 'host-one'}, secret = 'code-for-somebody';
  const leaky = new AgyAccounts({...(f.agy as unknown as {access: ConstructorParameters<typeof AgyAccounts>[0]}).access,
    call: async (_method, input) => {throw Error(JSON.stringify(input));}});
  await leaky.initialize();
  expect(await leaky.loginSubmit({...place, loginId: LOGIN, pasted: secret})).toEqual({state: 'failed', reason: 'no-answer'});
  expect(await f.agy.loginStart({...place, again: false})).toMatchObject({state: 'started'});
  expect(await f.agy.loginSubmit({...place, loginId: LOGIN, pasted: secret})).toEqual({state: 'complete'});
  expect(JSON.stringify([[...f.saved], f.journal])).not.toContain(secret);
  expect(f.journal.map(({refusal}) => refusal)).toEqual(['no-answer', null]);
});

it('neither shows nor writes over a record that it cannot read', async () => {
  const f = await setup();
  f.saved.set(KEY, {accounts: 'damaged'});
  const agy = f.create();
  await expect(agy.initialize()).rejects.toThrow();
  await expect(agy.status()).rejects.toThrow('cannot be read');
  await expect(agy.connect({accountId: null, hostIds: ['host-one'], exitId: 'exit-one'})).rejects.toThrow('cannot be read');
  expect(f.saved.get(KEY)).toEqual({accounts: 'damaged'});
  expect(f.pool).toEqual({});
});
