/** Accounts of the official Antigravity client on this machine. The client, its Google keys and its exits belong to one
 * command of the machine; this module only calls it by its fixed place and reads its words. */
import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {z} from 'zod';
import {AGY_CHECK_ITEMS, agyCheckSchema, agyMachineSchema, agyRefusalSchema, type agyAccountHostMethods, type AgyCheck, type AgyChecked,
  type AgyDescription, type AgyOutcome, type AgyRefusal} from './agy-account-wire.js';
import {HostLogin, returnAddress, returnedCode, type HostLoginClient} from './host-login.js';
import {hostLoginFailureSchema, type HostLoginFailure} from './host-login-wire.js';

const NAME = 'oxi-agy-account';
const CONTRACT = 2;
const AUTHORIZE = 'https://accounts.google.com/';
/** How long each action may take. */
const TIMES = {describe: 15_000, create: 60_000, check: 90_000, repair: 60_000, 'remove-empty': 30_000};
type Action = keyof typeof TIMES;

/** Its fixed places. PATH is not asked: a chat could have changed it. */
const places = () => [path.join('/usr/local/bin', NAME), path.join(homedir(), '.local', 'bin', NAME)];
/** The command chooses the network by itself, so no proxy goes with it, nor anything of BB or of other providers.
 * It opens its exit over SSH, and the key of the exit may be only in the SSH agent of the machine. */
const PASSED = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SSH_AUTH_SOCK'];
const env = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(PASSED.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
  PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
});

const objectOf = (text: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {return null;}
};
const refusal = (code: unknown): AgyRefusal => agyRefusalSchema.safeParse(code).data ?? 'failed';

/** Fields that this version does not know are dropped. An entry that it cannot read makes the whole answer unreadable:
 * an exit in use must not look free. */
const described = z.object({
  contract: z.literal(CONTRACT),
  client: z.object({version: z.string().nullish().transform(value => value ?? null), state: z.string()}),
  exits: z.array(z.object({id: z.string(), label: z.string(), free: z.boolean()})),
  accounts: z.array(z.object({id: z.string(), state: z.string(), exit: z.string().nullish().transform(value => value ?? null)})),
}).transform(({client, exits, accounts}) => ({client, exits, accounts}));

const FAILURES: Readonly<Record<string, HostLoginFailure>> = {'unknown-account': 'client-failed', legacy: 'client-failed'};
/** The command prints one JSON object per line: the link first, the outcome last. */
const lines = (printed: string): Record<string, unknown>[] => printed.slice(0, printed.lastIndexOf('\n') + 1).split(/\r?\n/)
  .flatMap(line => {const found = objectOf(line.trim()); return found ? [found as Record<string, unknown>] : [];});
const last = (printed: string) => lines(printed + '\n').reverse().find(line => typeof line.ok === 'boolean');
const talk: Omit<HostLoginClient, 'command' | 'env'> = {
  // Whatever terminal Google's client needs, the command keeps inside.
  over: 'pipes',
  read(printed) {
    const event = lines(printed).find(line => line.event === 'url'), url = typeof event?.url === 'string' ? event.url : '';
    if (!url.startsWith(AUTHORIZE) || !URL.canParse(url)) return null;
    const link = new URL(url), address = event!.input === 'redirect';
    const check = address ? returnAddress(link, null, () => 'declined') : event!.input === 'code' ? returnedCode(link) : null;
    // Otherwise Google takes the account that the browser used last, and that may be another one.
    link.searchParams.set('prompt', 'select_account consent');
    return check && {link: link.href, takes: address ? 'address' : 'code', check};
  },
  failure(printed) {
    const code = last(printed)?.code;
    return typeof code !== 'string' ? null : FAILURES[code] ?? hostLoginFailureSchema.safeParse(code).data ?? null;
  },
  succeeded: printed => last(printed)?.ok === true,
};

export class AgyAccountHost {
  private readonly login = new HostLogin();
  constructor(private readonly at: () => readonly string[] = places) {}

  /** Answers for `agyAccountHostMethods`. */
  readonly handlers = {
    agyDescribe: async () => this.describe(),
    agyCreate: async ({id, exit}: {id: string; exit: string}) => this.act('create', id, '--exit', exit),
    agyCheck: async ({id}: {id: string}) => this.check(id),
    agyRepair: async ({id}: {id: string}) => this.act('repair', id),
    agyRemoveEmpty: async ({id}: {id: string}) => this.act('remove-empty', id),
    agyLoginStart: async ({id, again}: {id: string; again: boolean}, context: {experimental_retainWorker(): {dispose(): unknown}}) => {
      const command = await this.command();
      return this.login.start(command === null ? null : {command: [command, 'login', id, ...again ? ['--again'] : []], env: env(), ...talk}, () => context.experimental_retainWorker());
    },
    agyLoginProgress: async ({loginId}: {loginId: string}) => this.login.progress(loginId),
    agyLoginSubmit: async ({loginId, pasted}: {loginId: string; pasted: string}) => this.login.submit(loginId, pasted),
    agyLoginCancel: async ({loginId}: {loginId: string}) => {this.login.cancel(loginId); return {};},
  } satisfies Record<keyof typeof agyAccountHostMethods, unknown>;

  dispose(): void {this.login.dispose();}

  private async command(): Promise<string | null> {
    for (const file of this.at()) if (await access(file, constants.X_OK).then(() => true, () => false)) return file;
    return null;
  }

  /** Null: there is no command. What it says besides one JSON object is dropped here: it could name a path. */
  private async run(action: Action, ...words: string[]): Promise<Record<string, unknown> | null> {
    const command = await this.command();
    if (command === null) return null;
    return new Promise(resolve => {
      const child = execFile(command, [action, ...words], {cwd: homedir(), env: env(), timeout: TIMES[action], maxBuffer: 1024 * 1024}, (error, stdout) => {
        const answer = objectOf(stdout.trim());
        resolve(error === null && answer?.ok === true ? answer
          : {ok: false, code: error?.killed ? 'no-answer' : answer?.ok === false ? answer.code : 'failed'});
      });
      child.stdin?.end();
    });
  }

  private async describe(): Promise<AgyDescription> {
    const answer = await this.run('describe');
    if (answer === null) return {state: 'missing'};
    if (answer.ok !== true) return {state: 'refused', code: refusal(answer.code)};
    const known = described.safeParse(answer), machine = agyMachineSchema.safeParse(known.data);
    return machine.success ? {state: 'ready', machine: machine.data} : {state: 'refused', code: 'failed'};
  }

  private async act(action: Action, ...words: string[]): Promise<AgyOutcome> {
    const answer = await this.run(action, ...words);
    return answer?.ok === true ? {state: 'done'} : {state: 'refused', code: answer === null ? 'client-missing' : refusal(answer.code)};
  }

  private async check(id: string): Promise<AgyChecked> {
    const answer = await this.run('check', id);
    if (answer?.ok !== true) return {state: 'refused', code: answer === null ? 'client-missing' : refusal(answer.code)};
    const items = Object.fromEntries(AGY_CHECK_ITEMS.map(name => [name, agyCheckSchema.shape[name].safeParse(answer[name]).data ?? 'failed']));
    return {state: 'checked', check: {...items, email: z.string().email().max(320).safeParse(answer.email).data?.toLowerCase() ?? null} as AgyCheck};
  }
}
