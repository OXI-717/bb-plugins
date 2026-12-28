import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {HostLogin, readLink, returnAddress, talking, type TalkingClient} from './host-login.js';

const PROMPT = 'Paste the address';
const AUTHORIZE = 'https://accounts.example.com/auth';
const CODE = 'one-time-code-7391';
/** A stand-in for an official client: it wants a terminal, prints a link and reads the address like the real one. */
const CLIENT = `#!/usr/bin/env python3
import os, subprocess, sys, tty
here, mode = os.path.dirname(os.path.abspath(__file__)), sys.argv[1]
def note(name, text):
    with open(os.path.join(here, name), 'w') as file: file.write(text)
if not (sys.stdin.isatty() and sys.stdout.isatty()): sys.exit(9)
child = subprocess.Popen(['sleep', '60'])
note('pids', f'{os.getpid()} {child.pid}')
if mode == 'dies': print('No such account'); sys.exit(3)
if mode == 'silent': child.wait()
if mode == 'flood':
    while True: print('x' * 4000)
tty.setraw(0)
link = 'http://127.0.0.1:41234/back' if mode != 'elsewhere' else 'http://192.0.2.1:41234/back'
print('\\x1b[34m*\\x1b[39m  ${AUTHORIZE}?redirect_uri=' + link.replace(':', '%3A').replace('/', '%2F') + '&state=state-one\\r')
print('\\x1b[36m?\\x1b[39m  ${PROMPT}\\r', flush=True)
if mode == 'browser-here': sys.exit(0)
if mode == 'breaks': os.kill(os.getpid(), 9)
text = b''
while not text.endswith(b'\\r'):
    byte = os.read(0, 1)
    if byte == b'': sys.exit(4)
    text += byte
    os.write(1, byte)
note('typed', text.decode())
if mode == 'deaf': child.wait()
if mode == 'refuses': print('\\r\\nSign-in failed: bad_code ' + text.decode()); sys.exit(1)
if mode == 'odd': print('\\r\\nsomething new ' + text.decode()); sys.exit(1)
`;

let directory = '';
const logins: HostLogin[] = [];
afterEach(async () => {
  for (const login of logins.splice(0)) login.dispose();
  if (directory) await rm(directory, {recursive: true, force: true});
  directory = '';
});

const opens: TalkingClient['open'] = link => {
  const check = returnAddress(link, '/back', error => error === 'managed' ? 'account-not-allowed' : 'declined');
  return check && {link: link.href, takes: 'address', check};
};
async function setup(mode: string, times = {login: 30_000, link: 15_000, answer: 15_000}, more: Partial<TalkingClient> = {}) {
  directory = await mkdtemp(path.join(tmpdir(), 'host-login-'));
  const file = path.join(directory, 'client');
  await writeFile(file, CLIENT);
  await chmod(file, 0o700);
  const client = {command: [file, mode], env: {PATH: process.env.PATH, TERM: 'xterm'},
    ...talking({authorizeUrl: AUTHORIZE, open: opens, prompt: PROMPT, failures: [[/bad_code/, 'code-rejected']], ...more})};
  const release = vi.fn(), login = new HostLogin(times);
  logins.push(login);
  return {login, release, start: () => login.start(client, () => ({dispose: release}))};
}
async function started(mode: string, times?: {login: number; link: number; answer: number}, more?: Partial<TalkingClient>) {
  const made = await setup(mode, times, more), answer = await made.start();
  if (answer.state !== 'started') throw Error(`Not started: ${JSON.stringify(answer)}`);
  return {...made, id: answer.loginId, answer};
}
const back = (query: string) => `http://127.0.0.1:41234/back?${query}`;
const alive = (pid: number) => {try {process.kill(pid, 0); return true;} catch {return false;}};
const pids = async () => (await readFile(path.join(directory, 'pids'), 'utf8')).split(' ').map(Number);
const gone = async (all?: number[]) => {
  const those = all ?? await pids();
  expect(those).toHaveLength(2);
  await vi.waitFor(() => expect(those.filter(alive)).toEqual([]), {timeout: 8_000, interval: 50});
};

it('gives the link of the client, types the address into its terminal and ends with it', async () => {
  const {login, id, answer, release} = await started('good');
  expect(answer.authorizeUrl).toBe(`${AUTHORIZE}?redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2Fback&state=state-one`);
  expect(answer.expiresAt).toBeGreaterThan(Date.now());
  expect(login.progress(id)).toEqual({state: 'waiting'});
  expect(release).not.toHaveBeenCalled();
  // Of the address only the state and the code are passed on.
  expect(await login.submit(id, `  ${back(`state=state-one&iss=x&code=${CODE}&scope=a+b`)}\n`)).toEqual({state: 'complete'});
  expect(await readFile(path.join(directory, 'typed'), 'utf8')).toBe(`${back(`state=state-one&code=${CODE}`)}\r`);
  expect(login.progress(id)).toEqual({state: 'complete'});
  expect(release).toHaveBeenCalledTimes(1);
  await gone();
});

it('signs in a client that waits for a code, with the check of its description', async () => {
  const {login, id, answer} = await started('good', undefined, {
    open: () => ({link: 'https://accounts.example.com/shown', takes: 'code', check: pasted => /^[\w/-]+$/.test(pasted) ? {send: pasted} : {refused: 'not-address'}})});
  expect(answer).toMatchObject({takes: 'code', authorizeUrl: 'https://accounts.example.com/shown'});
  expect(await login.submit(id, 'two words')).toEqual({state: 'refused', reason: 'not-address'});
  expect(await login.submit(id, CODE)).toEqual({state: 'complete'});
  expect(await readFile(path.join(directory, 'typed'), 'utf8')).toBe(`${CODE}\r`);
});

it('learns that a browser on the same machine finished the sign-in', async () => {
  const {login, start} = await setup('browser-here'), answer = await start();
  // The stand-in may be done before its link is handed over.
  if (answer.state === 'started') await vi.waitFor(() => expect(login.progress(answer.loginId)).toEqual({state: 'complete'}), {timeout: 5_000});
  else expect(answer).toEqual({state: 'complete'});
  await gone();
});

it('refuses a foreign state and a foreign port, and goes on', async () => {
  const {login, id} = await started('good');
  for (const [address, reason] of [
    [back(`state=another&code=${CODE}`), 'other-login'],
    [`http://127.0.0.1:41235/back?state=state-one&code=${CODE}`, 'other-login'],
    [`https://127.0.0.1:41234/back?state=state-one&code=${CODE}`, 'other-login'],
    [`${AUTHORIZE}?state=state-one`, 'not-address'],
    ['hello', 'not-address'],
  ] as const) expect(await login.submit(id, address), address).toEqual({state: 'refused', reason});
  expect(login.progress(id)).toEqual({state: 'waiting'});
  await expect(readFile(path.join(directory, 'typed'))).rejects.toThrow();
  expect(await login.submit(id, back(`state=state-one&code=${CODE}`))).toEqual({state: 'complete'});
});

it.each([['refuses', 'code-rejected'], ['odd', 'client-failed']])('names the failure of the client and never repeats its words: %s', async (mode, reason) => {
  const {login, id, release} = await started(mode);
  const logs = (['log', 'warn', 'error'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
  const answer = await login.submit(id, back(`state=state-one&code=${CODE}`));
  expect(answer).toEqual({state: 'failed', reason});
  expect(JSON.stringify([answer, login.progress(id)])).not.toContain(CODE);
  // Nor does the object hold on to them.
  expect((login as unknown as {session: {output: string}}).session.output).toBe('');
  for (const log of logs) {expect(log).not.toHaveBeenCalled(); log.mockRestore();}
  expect(release).toHaveBeenCalledTimes(1);
});

it.each([['managed', 'account-not-allowed'], ['access_denied', 'declined']])('ends at an address with the refusal %s', async (error, reason) => {
  const {login, id} = await started('good');
  expect(await login.submit(id, back(`error=${error}&state=state-one`))).toEqual({state: 'failed', reason});
  await gone();
});

it('cancelling ends the client with everything it started', async () => {
  const {login, id, release} = await started('good');
  expect((await pids()).filter(alive)).toHaveLength(2);
  login.cancel('another');
  expect(login.progress(id)).toEqual({state: 'waiting'});
  login.cancel(id);
  expect(login.progress(id)).toEqual({state: 'failed', reason: 'cancelled'});
  expect(await login.submit(id, back(`state=state-one&code=${CODE}`))).toEqual({state: 'failed', reason: 'cancelled'});
  expect(release).toHaveBeenCalledTimes(1);
  await gone();
});

it('ends a sign-in that nobody finished in time', async () => {
  const {login, id, release} = await started('good', {login: 3_000, link: 15_000, answer: 15_000});
  await vi.waitFor(() => expect(login.progress(id)).toEqual({state: 'failed', reason: 'expired'}), {timeout: 6_000});
  expect(release).toHaveBeenCalledTimes(1);
  await gone();
}, 20_000);

it('gives up a client that does not answer the address', async () => {
  const {login, id} = await started('deaf', {login: 30_000, link: 15_000, answer: 1_000});
  expect(await login.submit(id, back(`state=state-one&code=${CODE}`))).toEqual({state: 'failed', reason: 'no-answer'});
  await gone();
});

it('notices that the client broke off', async () => {
  const {login, start} = await setup('breaks'), answer = await start();
  if (answer.state === 'started') await vi.waitFor(() => expect(login.progress(answer.loginId)).toEqual({state: 'failed', reason: 'client-failed'}), {timeout: 5_000});
  else expect(answer).toEqual({state: 'failed', reason: 'client-failed'});
  await gone();
});

it.each([['dies', 15_000], ['silent', 1_500], ['flood', 15_000], ['elsewhere', 1_500]])('starts nothing with a client in the mode "%s"', async (mode, link) => {
  const {start, release} = await setup(mode, {login: 30_000, link, answer: 1_000});
  expect(await start()).toEqual({state: 'failed', reason: 'client-failed'});
  expect(release).toHaveBeenCalledTimes(1);
  await gone();
});

it('a new sign-in ends the earlier one', async () => {
  const {login, id, start} = await started('good'), earlier = await pids(), next = await start();
  if (next.state !== 'started') throw Error('Not started');
  // The page of the earlier one hears that it is over and cannot touch the new one.
  expect(login.progress(id)).toEqual({state: 'failed', reason: 'expired'});
  login.cancel(id);
  expect(login.progress(next.loginId)).toEqual({state: 'waiting'});
  await gone(earlier);
});

it('ends an ordinary program that does not mind its closed input', async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'host-login-'));
  const file = path.join(directory, 'client');
  await writeFile(file, `#!/usr/bin/env python3
import os, subprocess
child = subprocess.Popen(['sleep', '60'])
with open(os.path.dirname(os.path.abspath(__file__)) + '/pids', 'w') as file: file.write(f'{os.getpid()} {child.pid}')
print('ready', flush=True)
child.wait()
`);
  await chmod(file, 0o700);
  const login = new HostLogin(), release = vi.fn(), opened = {link: AUTHORIZE, takes: 'code' as const, check: (pasted: string) => ({send: pasted})};
  logins.push(login);
  const answer = await login.start({command: [file], env: {PATH: process.env.PATH}, over: 'pipes', read: printed => printed.includes('ready') ? opened : null, failure: () => null},
    () => ({dispose: release}));
  if (answer.state !== 'started') throw Error('Not started');
  login.cancel(answer.loginId);
  expect(login.progress(answer.loginId)).toEqual({state: 'failed', reason: 'cancelled'});
  await gone();
}, 20_000);

it('says that there is no client', async () => {
  const retain = vi.fn();
  expect(await new HostLogin().start(null, retain)).toEqual({state: 'failed', reason: 'client-missing'});
  expect(retain).not.toHaveBeenCalled();
});

it('reads only a whole link that returns to this machine', () => {
  const client = {authorizeUrl: AUTHORIZE, open: opens};
  const link = (to: string, rest = '&state=s') => `${AUTHORIZE}?redirect_uri=${encodeURIComponent(to)}${rest}`;
  const good = link('http://127.0.0.1:5/back');
  expect(readLink(`a ${good}\n`, client)).toMatchObject({link: good});
  for (const text of [good, `${link('http://127.0.0.1:5/other')}\n`, `${link('http://localhost:5/back')}\n`, `${link('https://127.0.0.1:5/back')}\n`,
    `${link('http://127.0.0.1/back')}\n`, `${link('http://127.0.0.1:5/back?x=1')}\n`, `${link('http://127.0.0.1:5/back', '')}\n`,
    `${good.replace('accounts.example.com', 'accounts.example.com.evil.example')}\n`]) expect(readLink(text, client), text).toBeNull();
});

it('reads only the address of this sign-in', () => {
  const {check} = opens(new URL(`${AUTHORIZE}?redirect_uri=${encodeURIComponent('http://127.0.0.1:41234/back')}&state=s`))!;
  expect(check(back('state=s&code=4%2Fa'))).toEqual({send: back('state=s&code=4%2Fa')});
  expect(check(back('state=s&error=access_denied'))).toEqual({failed: 'declined'});
  for (const address of ['', back('state=s'), back('code=1'), back('state=s&state=s&code=1'), back('state=s&code=1&code=2'),
    `${back('state=s&code=1')}\u001b[A`, `${back('state=s&code=1')} x`, 'file:///back?state=s', 'javascript:alert(1)'])
    expect(check(address), address).toEqual({refused: 'not-address'});
  for (const address of ['http://localhost:41234/back?state=s&code=1', 'http://127.0.0.1/back?state=s&code=1', 'http://127.0.0.1:41234/other?state=s&code=1',
    'http://u:p@127.0.0.1:41234/back?state=s&code=1', `${back('state=s&code=1')}#x`, back('state=S&code=1')])
    expect(check(address), address).toEqual({refused: 'other-login'});
});
