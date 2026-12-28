import {execFileSync} from 'node:child_process';
import {chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {GoogleUltraHost} from './google-ultra-host.js';
import {googleUltraHostMethods} from './google-ultra-wire.js';

const TOKEN = 'refresh-token-5521', CODE = 'one-time-code-7391';
/** The launcher and the client as this plugin sees them, with a store of the same shape. */
const ROUTE = `#!/usr/bin/env python3
import json, os, sqlite3, sys, time
root = os.environ['OXI_GOOGLE_ULTRA_HOME']; store = root + '/data/opencode/opencode.db'
with open(root + '/calls', 'a') as file: file.write(json.dumps([sys.argv[1:], sorted(os.environ)]) + '\\n')
db = sqlite3.connect(store)
if sys.argv[1:] == ['opencode-google-ultra', '--auth-status']:
    found = db.execute("SELECT count(*) FROM credential WHERE integration_id = 'google-ai-plan'").fetchone()[0] > 0
    print(f'authenticated: {str(found).lower()}\\ncredentials: {store}'); sys.exit(0 if found else 1)
assert sys.argv[1:] == ['opencode-google-ultra', '--login'] and sys.stdin.isatty()
print('https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2Foauth2callback&state=state-one')
print("If the browser can't reach this machine, paste the URL it was redirected to", flush=True)
address = input()
if '${CODE}' not in address: print(next((text for name, text in {'work': 'Google sign-in failed: unauthorized_client', 'blocked': 'Google sign-in failed: admin_policy_enforced',
    'unapproved': "Google didn't grant access to your plan. Sign in again and approve access."}.items() if name in address), 'Google sign-in failed: invalid_grant')); sys.exit(1)
db.execute("INSERT INTO credential VALUES ('cred_new', 'google-ai-plan', 'someone@gmail.com', ?, 1, ?)", ('${TOKEN}', int(time.time() * 1000)))
db.commit()
`;
const CLIENT = `#!/usr/bin/env python3
import os, sqlite3, sys
assert sys.argv[1:5] == ['--standalone', 'auth', 'logout', 'google-ai-plan']
assert os.environ['XDG_CONFIG_HOME'] == os.environ['OXI_GOOGLE_ULTRA_HOME'] + '/config'
if os.path.exists(os.environ['OXI_GOOGLE_ULTRA_HOME'] + '/stuck'): sys.exit(1)
db = sqlite3.connect(os.environ['XDG_DATA_HOME'] + '/opencode/opencode.db')
db.execute('DELETE FROM credential WHERE id = ?', (sys.argv[5],)); db.commit()
`;
const SQL = 'import json, sqlite3, sys\ndb = sqlite3.connect(sys.argv[1])\nprint(json.dumps(db.execute(sys.argv[2]).fetchall()))\ndb.commit()';

let root = '', list = '';
let ultra: GoogleUltraHost, retained = 0;
/** As BB calls the machine: the contract checks the input and the answer. */
const call = async (method: string, input: object = {}): Promise<any> => {
  const {input: accepts, output} = googleUltraHostMethods[method as keyof typeof googleUltraHostMethods];
  const handler = ultra.handlers[method as keyof typeof googleUltraHostMethods] as (input: unknown, context: object) => Promise<unknown>;
  return output.parse(await handler(accepts.parse(input), {experimental_retainWorker: () => {retained++; return {dispose: () => {retained--;}};}}));
};
const sql = (statement: string) => JSON.parse(execFileSync('python3', ['-I', '-c', SQL, path.join(root, 'data/opencode/opencode.db'), statement], {encoding: 'utf8'}));
const back = (code: string) => `http://127.0.0.1:41234/oauth2callback?state=state-one&code=${code}`;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'google-ultra-'));
  list = path.join(root, 'settings', 'allowed.json');
  await mkdir(path.join(root, 'bin'));
  await mkdir(path.join(root, 'data/opencode'), {recursive: true});
  for (const [name, text] of [['opencode-route', ROUTE], ['opencode', CLIENT]] as const) {
    await writeFile(path.join(root, 'bin', name), text);
    await chmod(path.join(root, 'bin', name), 0o700);
  }
  vi.stubEnv('PATH', `${path.join(root, 'bin')}:${process.env.PATH}`);
  vi.stubEnv('OXI_GOOGLE_ULTRA_HOME', root);
  vi.stubEnv('OXI_GOOGLE_ULTRA_ALLOWED_PROJECTS', list);
  vi.stubEnv('GEMINI_API_KEY', 'other-provider-key');
  vi.stubEnv('BB_THREAD_ID', 'thr_1');
  sql('CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT, active INTEGER, time_created INTEGER)');
  ultra = new GoogleUltraHost();
  retained = 0;
});
afterEach(async () => {
  ultra.dispose();
  expect(retained).toBe(0);
  vi.unstubAllEnvs();
  await rm(root, {recursive: true, force: true});
});

it('signs in through the launcher and shows the address and the date, never the token', async () => {
  expect(await call('googleUltraInfo')).toEqual({login: null, projects: []});
  const before = Date.now(), {loginId, authorizeUrl} = await call('googleUltraLoginStart');
  expect(authorizeUrl).toMatch(/^https:\/\/accounts\.google\.com\//);
  // Without it Google may take the last account silently and give no lasting sign-in for a known one.
  expect(new URL(authorizeUrl).searchParams.getAll('prompt')).toEqual(['select_account consent']);
  expect(await call('googleUltraLoginProgress', {loginId})).toEqual({state: 'waiting'});
  // BB would end an idle worker before a person signs in.
  expect(retained).toBe(1);
  expect(await call('googleUltraLoginSubmit', {loginId, pasted: back(CODE)})).toEqual({state: 'complete'});
  expect(retained).toBe(0);
  const info = await call('googleUltraInfo');
  expect(info).toEqual({login: {email: 'someone@gmail.com', at: expect.any(Number)}, projects: []});
  expect(info.login.at).toBeGreaterThanOrEqual(before - 1_000);
  // The client gets fixed arguments, and neither BB's variables nor keys of other providers.
  const calls = (await readFile(path.join(root, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as [string[], string[]]);
  expect(new Set(calls.map(([args]) => args.join(' ')))).toEqual(new Set(['opencode-google-ultra --auth-status', 'opencode-google-ultra --login']));
  expect(calls.flatMap(([, names]) => names).filter(name => /^BB_|GEMINI/.test(name))).toEqual([]);
});

it.each([['stale', 'code-rejected'], ['work', 'account-not-allowed'], ['blocked', 'admin-blocked'], ['unapproved', 'no-access']])('explains the refusal of the code "%s"', async (code, reason) => {
  const {loginId} = await call('googleUltraLoginStart');
  expect(await call('googleUltraLoginSubmit', {loginId, pasted: back(code)})).toEqual({state: 'failed', reason});
});

it.each([['admin_policy_enforced', 'admin-blocked'], ['org_internal', 'account-not-allowed'], ['access_denied', 'declined'], ['__proto__', 'declined']])('explains the refusal %s in the address', async (error, reason) => {
  const {loginId} = await call('googleUltraLoginStart');
  expect(await call('googleUltraLoginSubmit', {loginId, pasted: `http://127.0.0.1:41234/oauth2callback?state=state-one&error=${error}`})).toEqual({state: 'failed', reason});
});

it('takes no command, path or variable from a request', async () => {
  for (const extra of [{command: ['sh']}, {path: '/tmp'}, {env: {A: '1'}}, {client: 'other'}])
    for (const method of ['googleUltraLoginStart', 'googleUltraInfo', 'googleUltraLogout']) await expect(call(method, extra), method).rejects.toThrow();
  await expect(call('googleUltraSetProject', {projectId: '../x', enabled: true})).rejects.toThrow();
});

it('is not there without the launcher or with an older one', async () => {
  await writeFile(path.join(root, 'bin', 'opencode-route'), '#!/bin/sh\necho "Expected a named OpenCode route" >&2\nexit 1\n');
  expect(await call('googleUltraInfo')).toBeNull();
  vi.stubEnv('PATH', '/usr/bin:/bin');
  vi.stubEnv('HOME', root);
  expect(await call('googleUltraInfo')).toBeNull();
  expect(await call('googleUltraLoginStart')).toEqual({state: 'failed', reason: 'client-missing'});
});

it('changes one project and keeps the rest of the list', async () => {
  expect(await call('googleUltraSetProject', {projectId: 'proj_one', enabled: true})).toEqual({state: 'saved'});
  expect((await lstat(list)).mode & 0o777).toBe(0o600);
  expect((await lstat(path.dirname(list))).mode & 0o777).toBe(0o700);
  await writeFile(list, JSON.stringify({note: 'mine', allowed_projects: ['proj_old', 'proj_one']}));
  await Promise.all([['proj_two', true], ['proj_three', true], ['proj_one', false]].map(([projectId, enabled]) => call('googleUltraSetProject', {projectId, enabled})));
  expect(JSON.parse(await readFile(list, 'utf8'))).toEqual({note: 'mine', allowed_projects: ['proj_old', 'proj_two', 'proj_three']});
  expect((await call('googleUltraInfo')).projects).toEqual(['proj_old', 'proj_two', 'proj_three']);
});

it('does not touch a list that the launcher would refuse', async () => {
  const refused = async (text: string) => {
    expect((await call('googleUltraInfo')).projects).toBeNull();
    expect(await call('googleUltraSetProject', {projectId: 'proj_one', enabled: true})).toEqual({state: 'list-unusable'});
    expect(await readFile(list, 'utf8')).toBe(text);
  };
  const empty = '{"allowed_projects": []}';
  await mkdir(path.dirname(list));
  await writeFile(list, '{"allowed_projects": [', {mode: 0o600});
  await refused('{"allowed_projects": [');
  await writeFile(list, empty);
  await chmod(list, 0o644);
  await refused(empty);
  await rm(list);
  await writeFile(path.join(root, 'other.json'), empty, {mode: 0o600});
  await symlink(path.join(root, 'other.json'), list);
  await refused(empty);
});

it('signs out of every saved sign-in of this plan only', async () => {
  sql(`INSERT INTO credential VALUES ('cred_a', 'google-ai-plan', 'someone@gmail.com', '${TOKEN}', 0, 1), ('cred_b', 'google-ai-plan', 'default', '${TOKEN}', 1, 2), ('cred_c', 'other', 'x', 'y', 1, 3)`);
  // A label that is not an address is not shown as one.
  expect((await call('googleUltraInfo')).login).toEqual({email: null, at: 2});
  await writeFile(path.join(root, 'stuck'), '');
  expect(await call('googleUltraLogout')).toEqual({state: 'failed'});
  expect((await call('googleUltraInfo')).login).not.toBeNull();
  await rm(path.join(root, 'stuck'));
  expect(await call('googleUltraLogout')).toEqual({state: 'done'});
  expect((await call('googleUltraInfo')).login).toBeNull();
  expect(sql('SELECT id FROM credential')).toEqual([['cred_c']]);
});
