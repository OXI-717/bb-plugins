import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {AGY_COMMAND} from './agy-account-fixture.js';
import {AgyAccountHost} from './agy-account-host.js';
import {agyAccountHostMethods} from './agy-account-wire.js';

const ID = 'native-account-0a1b2c3d';
let root = '', host: AgyAccountHost, retained = 0;
/** As BB calls the machine: the contract checks the input and the answer. */
const call = async (method: keyof typeof agyAccountHostMethods, input: object = {}): Promise<any> => {
  const {input: accepts, output} = agyAccountHostMethods[method];
  const handler = host.handlers[method] as (input: unknown, context: object) => Promise<unknown>;
  return output.parse(await handler(accepts.parse(input), {experimental_retainWorker: () => {retained++; return {dispose: () => {retained--;}};}}));
};
const state = async () => JSON.parse(await readFile(path.join(root, 'state.json'), 'utf8'));
const put = async (more: object = {}) => writeFile(path.join(root, 'state.json'),
  JSON.stringify({exits: {'exit-a': 'Exit A', 'exit-b': 'Exit B'}, accounts: {}, ...more}));
const calls = async () => (await readFile(path.join(root, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as [string[], string[]]);

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'agy-account-'));
  await writeFile(path.join(root, 'command'), AGY_COMMAND);
  await chmod(path.join(root, 'command'), 0o700);
  await put();
  for (const name of ['HTTPS_PROXY', 'BB_THREAD_ID', 'GEMINI_API_KEY']) vi.stubEnv(name, 'http://127.0.0.1:1');
  host = new AgyAccountHost(() => [path.join(root, 'nothing'), path.join(root, 'command')]);
  retained = 0;
});
afterEach(async () => {
  host.dispose();
  expect(retained).toBe(0);
  vi.unstubAllEnvs();
  await rm(root, {recursive: true, force: true});
});

it('says that the machine has no command', async () => {
  host = new AgyAccountHost(() => [path.join(root, 'nothing')]);
  expect(await call('agyDescribe')).toEqual({state: 'missing'});
  expect(await call('agyCreate', {id: ID, exit: 'exit-a'})).toEqual({state: 'refused', code: 'client-missing'});
  expect(await call('agyCheck', {id: ID})).toEqual({state: 'refused', code: 'client-missing'});
  expect(await call('agyLoginStart', {id: ID, again: false})).toEqual({state: 'failed', reason: 'client-missing'});
});

it('makes a profile, signs in with a code and checks it', async () => {
  expect(await call('agyCreate', {id: ID, exit: 'exit-a'})).toEqual({state: 'done'});
  expect(await call('agyCreate', {id: ID, exit: 'exit-a'})).toEqual({state: 'done'});
  expect(await call('agyCreate', {id: ID, exit: 'exit-b'})).toEqual({state: 'refused', code: 'other-data'});
  expect(await call('agyDescribe')).toEqual({state: 'ready', machine: {client: {version: '1.0.0', state: 'ok'},
    exits: [{id: 'exit-a', label: 'Exit A', free: false}, {id: 'exit-b', label: 'Exit B', free: true}],
    accounts: [{id: ID, state: 'empty', exit: 'exit-a'}]}});
  expect(await call('agyCheck', {id: ID})).toEqual({state: 'checked',
    check: {email: null, login: 'sign-in-needed', exit: 'ok', models: 'sign-in-needed', hooks: 'ok'}});
  const login = await call('agyLoginStart', {id: ID, again: false});
  expect(login).toMatchObject({state: 'started', takes: 'code'});
  expect(new URL(login.authorizeUrl).searchParams.get('prompt')).toBe('select_account consent');
  expect(await call('agyLoginProgress', {loginId: login.loginId})).toEqual({state: 'waiting'});
  for (const pasted of ['two words', login.authorizeUrl])
    expect(await call('agyLoginSubmit', {loginId: login.loginId, pasted})).toEqual({state: 'refused', reason: 'not-code'});
  expect(await call('agyLoginSubmit', {loginId: login.loginId, pasted: 'https://sign-in.example.com/callback?state=another&code=code-for-anna'}))
    .toEqual({state: 'refused', reason: 'other-login'});
  // The address of the page with the code does as well as the code.
  expect(await call('agyLoginSubmit', {loginId: login.loginId, pasted: 'https://sign-in.example.com/callback?state=state-one&code=code-for-anna'}))
    .toEqual({state: 'complete'});
  expect(await readFile(path.join(root, 'typed'), 'utf8')).toBe('code-for-anna');
  expect(await call('agyCheck', {id: ID})).toEqual({state: 'checked', check: {email: 'anna@example.com', login: 'ok', exit: 'ok', models: 'ok', hooks: 'ok'}});
  expect(await call('agyRemoveEmpty', {id: ID})).toEqual({state: 'refused', code: 'signed-in'});
  const made = await calls();
  expect(made[0]![0]).toEqual(['create', ID, '--exit', 'exit-a']);
  // Neither a proxy nor anything of BB or of other providers reaches the command.
  const allowed = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'PATH', 'SSH_AUTH_SOCK'];
  for (const [, names] of made) expect(names.filter(name => !allowed.includes(name))).toEqual([]);
});

it('passes the SSH agent of the machine on, and nothing when there is none', async () => {
  for (const socket of ['/tmp/fixture-agent', undefined]) {
    vi.stubEnv('SSH_AUTH_SOCK', socket);
    await call('agyCheck', {id: ID});
    expect((await calls()).at(-1)![1].includes('SSH_AUTH_SOCK')).toBe(socket !== undefined);
  }
});

it('says at once that the client is signed in already', async () => {
  await put({signedIn: true, accounts: {[ID]: {state: 'signed-in', exit: 'exit-a', email: 'anna@example.com'}}});
  expect(await call('agyLoginStart', {id: ID, again: false})).toEqual({state: 'complete'});
  // A new sign-in is asked for by name, and the former one works until it succeeds.
  const again = await call('agyLoginStart', {id: ID, again: true});
  expect(again).toMatchObject({state: 'started'});
  expect((await calls()).map(([words]) => words)).toEqual([['login', ID], ['login', ID, '--again']]);
  await call('agyLoginSubmit', {loginId: again.loginId, pasted: 'wrong-code'});
  expect((await state()).accounts[ID]).toMatchObject({state: 'signed-in', email: 'anna@example.com'});
  // A good end without this answer is none.
  await writeFile(path.join(root, 'command'), '#!/bin/sh\nexit 0\n');
  expect(await call('agyLoginStart', {id: ID, again: false})).toEqual({state: 'failed', reason: 'client-failed'});
});

it('talks to the command without a terminal, so that nothing repeats the code', async () => {
  await put({accounts: {[ID]: {state: 'empty', exit: 'exit-a'}}});
  const command = path.join(root, 'command'), logs = (['log', 'warn', 'error'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
  // Everything that the command and its channels print, as the plugin gets it.
  await writeFile(path.join(root, 'inner'), AGY_COMMAND);
  await chmod(path.join(root, 'inner'), 0o700);
  await writeFile(command, '#!/bin/bash\n[ -t 0 ] || [ -t 1 ] && touch "${0%/*}/terminal"\nset -o pipefail\n"${0%/*}/inner" "$@" | tee -a "${0%/*}/printed"\n');
  for (const code of ['wrong-code', 'code-for-anna']) {
    const login = await call('agyLoginStart', {id: ID, again: false});
    const answer = await call('agyLoginSubmit', {loginId: login.loginId, pasted: code});
    expect(answer.state).toBe(code === 'wrong-code' ? 'failed' : 'complete');
    expect(await readFile(path.join(root, 'typed'), 'utf8')).toBe(code);
    expect(JSON.stringify([answer, await call('agyLoginProgress', {loginId: login.loginId})])).not.toContain(code);
    expect(await readFile(path.join(root, 'printed'), 'utf8')).not.toContain(code);
  }
  await expect(readFile(path.join(root, 'terminal'))).rejects.toThrow();
  for (const log of logs) {expect(log).not.toHaveBeenCalled(); log.mockRestore();}
});

it('signs in a client that takes the address of a page on this machine', async () => {
  await put({input: 'redirect', accounts: {[ID]: {state: 'empty', exit: 'exit-a'}}});
  const login = await call('agyLoginStart', {id: ID, again: false});
  expect(login).toMatchObject({state: 'started', takes: 'address'});
  expect(await call('agyLoginSubmit', {loginId: login.loginId, pasted: 'http://127.0.0.1:41234/callback?state=state-one&code=code-for-anna&scope=x'}))
    .toEqual({state: 'complete'});
  expect(await readFile(path.join(root, 'typed'), 'utf8')).toBe('http://127.0.0.1:41234/callback?state=state-one&code=code-for-anna');
});

it.each([['wrong-code', 'code-rejected'], ['many-plans', 'plan-choice'], ['lost-exit', 'exit-unavailable'], ['new-word', 'client-failed']])('names why the sign-in failed: %s', async (code, reason) => {
  await put({accounts: {[ID]: {state: 'empty', exit: 'exit-a'}}});
  const login = await call('agyLoginStart', {id: ID, again: false});
  expect(await call('agyLoginSubmit', {loginId: login.loginId, pasted: code})).toEqual({state: 'failed', reason});
  expect((await state()).accounts[ID].state).toBe('empty');
});

it.each([['exit-unavailable', 'exit-unavailable'], ['busy', 'busy'], ['client-unsigned', 'client-unsigned'], ['legacy', 'client-failed']])(
  'names why the sign-in did not begin: %s', async (code, reason) => {
    await put({refuse: {login: code}});
    expect(await call('agyLoginStart', {id: ID, again: false})).toEqual({state: 'failed', reason});
  });

it('a cancelled sign-in leaves nothing', async () => {
  await put({accounts: {[ID]: {state: 'empty', exit: 'exit-a'}}});
  const login = await call('agyLoginStart', {id: ID, again: false});
  expect(await call('agyLoginCancel', {loginId: login.loginId})).toEqual({});
  expect(await call('agyLoginProgress', {loginId: login.loginId})).toEqual({state: 'failed', reason: 'cancelled'});
});

it('does not touch a sign-in made the old way', async () => {
  await put({accounts: {[ID]: {state: 'legacy', exit: null, email: 'Old@example.com'}}});
  expect((await call('agyDescribe')).machine.accounts).toEqual([{id: ID, state: 'legacy', exit: null}]);
  expect(await call('agyCheck', {id: ID})).toMatchObject({check: {email: 'old@example.com', login: 'ok'}});
  for (const method of ['agyRepair', 'agyRemoveEmpty'] as const) expect(await call(method, {id: ID})).toEqual({state: 'refused', code: 'legacy'});
});

it('tells that only the installer can repair', async () => {
  await put({accounts: {[ID]: {state: 'broken', exit: 'exit-a'}}, refuse: {repair: 'repair-by-installer'}});
  expect(await call('agyRepair', {id: ID})).toEqual({state: 'refused', code: 'repair-by-installer'});
});

it('repairs, and removes a profile without a sign-in', async () => {
  await put({accounts: {[ID]: {state: 'empty', exit: 'exit-a'}}, check: {hooks: 'hooks-missing', exit: 'something-new'}});
  expect(await call('agyCheck', {id: ID})).toMatchObject({check: {hooks: 'hooks-missing', exit: 'failed'}});
  expect(await call('agyRepair', {id: ID})).toEqual({state: 'done'});
  expect(await call('agyCheck', {id: ID})).toMatchObject({check: {hooks: 'ok', exit: 'ok'}});
  expect(await call('agyRemoveEmpty', {id: ID})).toEqual({state: 'done'});
  expect((await state()).accounts).toEqual({});
});

it.each([
  ['another contract', {contract: 3}],
  ['an account without a readable name', {accounts: {'Not A Name': {state: 'empty', exit: 'exit-a'}}}],
  ['a state that this version does not know', {accounts: {[ID]: {state: 'melted', exit: 'exit-a'}}}],
])('does not read a description with %s', async (_what, more) => {
  await put(more);
  expect(await call('agyDescribe')).toEqual({state: 'refused', code: 'failed'});
});

it('never repeats what the command says besides its answer', async () => {
  await writeFile(path.join(root, 'command'), '#!/bin/sh\necho "Traceback in a private place"\nexit 1\n');
  expect(await call('agyDescribe')).toEqual({state: 'refused', code: 'failed'});
  expect(await call('agyRepair', {id: ID})).toEqual({state: 'refused', code: 'failed'});
  expect(await call('agyLoginStart', {id: ID, again: false})).toEqual({state: 'failed', reason: 'client-failed'});
});

it.each(['../../etc', 'a', 'A-B-C', 'x y z', '--exit'])('takes no other name than one that Pooler makes: %s', id => {
  for (const method of ['agyCheck', 'agyRepair', 'agyLoginStart'] as const) expect(agyAccountHostMethods[method].input.safeParse({id, ...method === 'agyLoginStart' ? {again: false} : {}}).success).toBe(false);
});
