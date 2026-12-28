/** The Google AI Ultra plan in OpenCode, on the machine where OpenCode runs. The sign-in, its storage and its
 * renewal belong to the official client; `opencode-route` gives it a profile apart from every other one. */
import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access, mkdir, open, rename, unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {z} from 'zod';
import type {GoogleUltraInfo} from './google-ultra-wire.js';
import {HostLogin, returnAddress, talking, type HostLoginClient, type TalkingClient} from './host-login.js';
import type {HostLoginFailure} from './host-login-wire.js';

const run = promisify(execFile);
const ROUTE = 'opencode-google-ultra';
const PLAN = 'google-ai-plan';
const STORE = path.join('data', 'opencode', 'opencode.db');
const LIST_BYTES = 256 * 1024;

/** Passed on to the client: its place on this machine and the way to the network, nothing of BB or of other providers. */
const PASSED = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'OXI_GOOGLE_ULTRA_HOME', 'OXI_GOOGLE_ULTRA_ALLOWED_PROJECTS'];
const searchPath = () => [...(process.env.PATH ?? '').split(path.delimiter), path.join(homedir(), '.local', 'bin')].filter(path.isAbsolute);
const clientEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(PASSED.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
  PATH: searchPath().join(path.delimiter), TERM: 'xterm-256color',
});

async function find(name: string): Promise<string | null> {
  for (const directory of searchPath()) {
    const file = path.join(directory, name);
    if (await access(file, constants.X_OK).then(() => true, () => false)) return file;
  }
  return null;
}

/** What Google returns when the administrator of the account's domain, or Google itself, does not let it into this client. */
const REFUSED = new Map<string, HostLoginFailure>([['admin_policy_enforced', 'admin-blocked'], ['org_internal', 'account-not-allowed'],
  ['restricted_client', 'account-not-allowed'], ['unauthorized_client', 'account-not-allowed']]);
const FAILURES: TalkingClient['failures'] = [
  [/didn't grant access to your plan/i, 'no-access'],
  [/admin_policy_enforced/i, 'admin-blocked'],
  [/unauthorized_client|restricted_client|org_internal/i, 'account-not-allowed'],
  [/invalid_grant|sign-in expired/i, 'code-rejected'],
  [/sign-in was cancelled|sign-in didn't finish/i, 'declined'],
  [/couldn't reach Google/i, 'network'],
];

const loginClient = async (): Promise<HostLoginClient | null> => {
  const route = await find('opencode-route');
  return route === null ? null : {
    command: [route, ROUTE, '--login'], env: clientEnv(),
    ...talking({
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      open: link => {
        const check = returnAddress(link, '/oauth2callback', error => REFUSED.get(error) ?? 'declined');
        // The client's own link lets Google take the last account without a question, and a second approval of the same
        // account may bring no lasting sign-in. Google reads this from the link only, the client does not see it.
        link.searchParams.set('prompt', 'select_account consent');
        return check && {link: link.href, takes: 'address', check};
      },
      prompt: 'paste the URL it was redirected to', failures: FAILURES,
    }),
  };
};

/** Reads names and dates only. The column with the tokens is not in the question. */
const CREDENTIALS = `
import json, pathlib, sqlite3, sys
db = sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri() + '?mode=ro', uri=True, timeout=3)
print(json.dumps(db.execute('SELECT id, label, time_created FROM credential WHERE integration_id = ? '
                            'ORDER BY active DESC, time_created DESC', (sys.argv[2],)).fetchall()))
`;
const credentialsSchema = z.array(z.tuple([z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), z.string(), z.number().int()])).max(64);

async function saved(route: string): Promise<{signedIn: boolean; store: string} | null> {
  // Exit code 1 is its way to say "nobody".
  const {stdout} = await run(route, [ROUTE, '--auth-status'], {env: clientEnv(), timeout: 10_000, maxBuffer: 65_536})
    .catch((error: {stdout?: unknown; code?: unknown}) => {
      if (error.code !== 1) throw Error('Google AI Ultra status unavailable');
      return {stdout: String(error.stdout ?? '')};
    });
  const answer = /^authenticated: (true|false)$/m.exec(stdout)?.[1], store = /^credentials: (\/.+)$/m.exec(stdout)?.[1];
  // An older launcher does not know this client.
  return answer && store ? {signedIn: answer === 'true', store} : null;
}

async function credentials(store: string) {
  const {stdout} = await run('python3', ['-I', '-c', CREDENTIALS, store, PLAN], {env: clientEnv(), timeout: 10_000, maxBuffer: 65_536})
    .catch(() => {throw Error('Google AI Ultra sign-in is unreadable');});
  return credentialsSchema.parse(JSON.parse(stdout));
}

const listFile = () => process.env.OXI_GOOGLE_ULTRA_ALLOWED_PROJECTS ||
  path.join(homedir(), '.config', 'oxi-opencode-google-ultra', 'allowed-projects.json');
const listSchema = z.looseObject({allowed_projects: z.array(z.string().max(256)).max(4096)});
type ProjectList = z.infer<typeof listSchema>;

/** By the rules of the launcher: what it would refuse is null here. A missing file allows nothing. */
async function readList(): Promise<ProjectList | null> {
  let file;
  try {file = await open(listFile(), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);}
  catch (error) {return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {allowed_projects: []} : null;}
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > LIST_BYTES) return null;
    return listSchema.parse(JSON.parse(await file.readFile('utf8')));
  } catch {return null;}
  finally {await file.close();}
}

async function writeList(list: ProjectList): Promise<void> {
  const target = listFile(), draft = `${target}.${process.pid}.${Date.now()}.new`;
  await mkdir(path.dirname(target), {recursive: true, mode: 0o700});
  const file = await open(draft, 'wx', 0o600);
  try {
    try {await file.writeFile(JSON.stringify(list, null, 2) + '\n');} finally {await file.close();}
    await rename(draft, target);
  } catch (error) {
    await unlink(draft).catch(() => undefined);
    throw error;
  }
}

export class GoogleUltraHost {
  private readonly login = new HostLogin();
  private tail: Promise<unknown> = Promise.resolve();

  /** Answers for `googleUltraHostMethods`. */
  readonly handlers = {
    googleUltraInfo: async () => this.info(),
    googleUltraLoginStart: async (_input: object, context: {experimental_retainWorker(): {dispose(): unknown}}) =>
      this.login.start(await loginClient(), () => context.experimental_retainWorker()),
    googleUltraLoginProgress: async ({loginId}: {loginId: string}) => this.login.progress(loginId),
    googleUltraLoginSubmit: async ({loginId, pasted}: {loginId: string; pasted: string}) => this.login.submit(loginId, pasted),
    googleUltraLoginCancel: async ({loginId}: {loginId: string}) => {this.login.cancel(loginId); return {};},
    googleUltraSetProject: async ({projectId, enabled}: {projectId: string; enabled: boolean}) => ({state: await this.setProject(projectId, enabled)}),
    googleUltraLogout: async () => ({state: await this.logout()}),
  };

  dispose(): void {this.login.dispose();}

  private async info(): Promise<GoogleUltraInfo | null> {
    const route = await find('opencode-route'), state = route === null ? null : await saved(route);
    if (state === null) return null;
    let login: GoogleUltraInfo['login'] = null;
    if (state.signedIn) {
      // The sign-in is there even when its name and date cannot be read.
      const [current] = await credentials(state.store).catch(() => []);
      login = {email: z.string().email().max(320).safeParse(current?.[1]).data ?? null, at: current?.[2] ?? null};
    }
    return {login, projects: (await readList())?.allowed_projects ?? null};
  }

  private setProject(projectId: string, enabled: boolean): Promise<'saved' | 'list-unusable'> {
    const change = this.tail.then(async () => {
      const list = await readList();
      if (list === null) return 'list-unusable' as const;
      if (list.allowed_projects.includes(projectId) !== enabled) await writeList({...list,
        allowed_projects: enabled ? [...list.allowed_projects, projectId] : list.allowed_projects.filter(id => id !== projectId)});
      return 'saved' as const;
    });
    this.tail = change.catch(() => undefined);
    return change;
  }

  /** The client itself revokes the access at Google and deletes the sign-in. Every weekly sign-in leaves one more. */
  private async logout(): Promise<'done' | 'failed'> {
    this.login.dispose();
    const route = await find('opencode-route'), client = await find('opencode'), state = route === null ? null : await saved(route);
    if (route === null || client === null || !state?.store.endsWith(path.sep + STORE)) return 'failed';
    const root = state.store.slice(0, -STORE.length - 1);
    const env = {...clientEnv(), OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
      ...Object.fromEntries(['config', 'data', 'state', 'cache'].map(kind => [`XDG_${kind.toUpperCase()}_HOME`, path.join(root, kind)]))};
    try {
      for (const [id] of await credentials(state.store)) {
        await run(client, ['--standalone', 'auth', 'logout', PLAN, id], {cwd: root, env, timeout: 30_000, maxBuffer: 1024 * 1024});
      }
    } catch {/* What is left decides. */}
    return (await saved(route))?.signedIn === false ? 'done' : 'failed';
  }
}
