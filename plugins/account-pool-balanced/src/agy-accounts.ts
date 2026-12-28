/** Connects accounts of the official Antigravity client: the machines of an account, its one exit and the checks before it
 * takes chats. The sign-ins themselves stay on the machines, in the client. */
import {z} from 'zod';
import {AGY_CHECK_ITEMS, agyAccountIdSchema, agyConnectInputSchema, agyLastCheckSchema, type AgyChecked, type AgyConflict, type AgyConnectInput, type AgyConnectResult,
  type AgyDescription, type AgyMachine, type AgyOutcome, type AgyPlace, type AgyRefusal, type AgyStatus} from './agy-account-wire.js';
import type {PoolKvStorage} from './core-storage.js';
import type {HostLoginAnswer, HostLoginProgress, HostLoginStart} from './host-login-wire.js';

/** How long the server waits for each answer of a machine: longer than the machine waits for its command. */
const TIMES = {agyDescribe: 20_000, agyCreate: 70_000, agyCheck: 100_000, agyRepair: 70_000, agyRemoveEmpty: 40_000,
  agyLoginStart: 60_000, agyLoginProgress: 10_000, agyLoginSubmit: 60_000, agyLoginCancel: 10_000};
type Method = keyof typeof TIMES;

const KEY = 'native-agy-connections-v1';
const host = z.string().max(80), account = z.string().max(80);
/** A key of its own: earlier releases ignore it. They would let the owner switch an unchecked machine on by hand. */
const storedSchema = z.object({
  /** Accounts connected here. `accepted`: when the machine passed its first check. */
  accounts: z.record(account, z.object({
    exit: z.object({id: z.string(), label: z.string()}).strict(),
    /** The name it got at the start; the email takes its place unless the owner gave another one. */
    name: z.string(),
    /** The email of its machines that the account in the pool was last given. Null before the first good check. */
    email: agyLastCheckSchema.shape.email,
    machines: z.record(host, z.object({accepted: z.number().nullable()}).strict()),
  }).strict()),
  checks: z.record(account, z.record(host, agyLastCheckSchema)),
  /** Who held which exit when the machine last answered. A sleeping machine must not let its exit go to another account. */
  exits: z.record(host, z.array(z.object({id: z.string(), exit: z.string()}).strict())),
}).strict();
type Stored = z.infer<typeof storedSchema>;

export interface AgyAccountsAccess {
  kv: Pick<PoolKvStorage, 'get' | 'set'>;
  hosts(): Promise<readonly {id: string; name: string; status: string}[]>;
  call(method: Method, input: object, call: {hostId: string; timeoutMs: number}): Promise<unknown>;
  /** Accounts of the pool with the machines they have there, and those of them that are switched on. */
  accounts(): Promise<readonly {accountId: string; hostIds: readonly string[]; enabled: readonly string[]; email: string | null}[]>;
  /** Makes the account, or gives it machines that it lacks. Everything new is switched off. */
  register(input: {accountId: string; hostIds: readonly string[]; name: string}): Promise<'saved' | 'executor-limit'>;
  /** Switches one machine on after its first good check. */
  accept(input: {accountId: string; hostId: string; name: string; email: string}): Promise<void>;
  /** Gives the account the email that its machines have now, and the name too where that was the former email. */
  renew(input: {accountId: string; was: string | null; email: string}): Promise<void>;
  /** One entry of the change journal for one sign-in. */
  record(place: AgyPlace, refusal: string | null): void;
  now?: () => number;
}

type Accounts = Awaited<ReturnType<AgyAccountsAccess['accounts']>>;

export class AgyAccounts {
  private stored: Stored = {accounts: {}, checks: {}, exits: {}};
  private tail: Promise<unknown> = Promise.resolve();
  private writes: Promise<unknown> = Promise.resolve();
  private recorded: string | null = null;
  private readable = false;
  constructor(private readonly access: AgyAccountsAccess) {}

  async initialize(): Promise<void> {
    const saved = await this.access.kv.get(KEY);
    if (saved != null) this.stored = storedSchema.parse(saved);
    this.readable = true;
  }

  /** This machine of the account has not passed its first check, so the account must not work there. */
  unchecked(accountId: string, hostId: string): boolean {
    return own(own(this.stored.accounts, accountId)?.machines ?? {}, hostId)?.accepted === null;
  }
  /** The machines give this account its exit, not Pooler. */
  ownExit(accountId: string): boolean {return own(this.stored.accounts, accountId) !== undefined;}

  async status(): Promise<AgyStatus> {
    const [{hosts, machines}, accounts] = await Promise.all([this.look(), this.access.accounts()]);
    const taken = this.taken(null), inPool = new Set(accounts.map(({accountId}) => accountId)), exits = new Map<string, AgyStatus['exits'][number]>();
    for (const [hostId, machine] of machines) for (const {id, label, free} of machine.exits) {
      const known = exits.get(id);
      exits.set(id, {id, label: known?.label ?? label, free: free && known?.free !== false && !taken.has(id),
        holder: taken.get(id)?.find(accountId => inPool.has(accountId)) ?? null, hostIds: [...known?.hostIds ?? [], hostId]});
    }
    return {
      machines: hosts.map(({id, name, answer}) => ({hostId: id, name, state: answer?.state === 'ready' || answer?.state === 'missing' ? answer.state : 'silent',
        client: answer?.state === 'ready' ? answer.machine.client.state : null})),
      exits: [...exits.values()].sort((a, b) => a.label.localeCompare(b.label)),
      accounts: accounts.map(({accountId, hostIds}) => {
        const connection = own(this.stored.accounts, accountId), checks = own(this.stored.checks, accountId) ?? {};
        const profiles = new Map(hostIds.map(hostId => [hostId, machines.get(hostId)?.accounts.find(({id}) => id === accountId)]));
        const exit = connection?.exit.id ?? [...profiles.values()].find(profile => profile?.exit)?.exit ?? null;
        return {accountId, exit: exit === null ? null : {id: exit, label: exits.get(exit)?.label ?? connection?.exit.label ?? exit},
          // Without an entry here and without a profile there, the machine's command has nothing to do with this account.
          machines: hostIds.filter(hostId => connection || !machines.has(hostId) || profiles.get(hostId)).map(hostId => ({hostId, state: machines.has(hostId) ? profiles.get(hostId)?.state ?? 'absent' : null,
            accepted: !this.unchecked(accountId, hostId), check: own(checks, hostId) ?? null,
            conflict: this.conflict(accountId, hostId, own(checks, hostId)?.email ?? null, accounts)}))};
      }),
    };
  }

  /** Makes the account on its machines. Called again for the same account, it goes on where it stopped. */
  connect(value: AgyConnectInput): Promise<AgyConnectResult> {
    const {accountId, hostIds, exitId} = agyConnectInputSchema.parse(value);
    return this.serial(async () => {
      const {machines} = await this.look(), chosen = hostIds.map(hostId => machines.get(hostId));
      if (!chosen.every(machine => machine !== undefined)) return {state: 'refused', code: 'machine-unavailable'};
      const present = accountId === null ? undefined : (await this.access.accounts()).find(item => item.accountId === accountId);
      if (accountId !== null && !(present && agyAccountIdSchema.safeParse(accountId).success)) return {state: 'refused', code: 'account-not-found'};
      const id = accountId ?? `native-account-${crypto.randomUUID().slice(0, 8)}`;
      const held = own(this.stored.accounts, id)?.exit.id ?? [...machines.values()].flatMap(machine => machine.accounts).find(profile => profile.id === id && profile.exit)?.exit;
      if (present && held === undefined) return {state: 'refused', code: 'account-not-found'};
      if (held !== undefined && held !== exitId) return {state: 'refused', code: 'other-exit'};
      // The machine knows only its own accounts. That no other one has this exit elsewhere is seen from here alone.
      const usable = chosen.every(machine => machine.accounts.some(profile => profile.id === id && profile.exit === exitId) ||
        machine.exits.some(exit => exit.id === exitId && exit.free));
      if (!usable || this.taken(id).has(exitId)) return {state: 'refused', code: 'exit-busy'};
      const label = chosen.flatMap(machine => machine.exits).find(exit => exit.id === exitId)?.label ?? exitId;
      const before = own(this.stored.accounts, id), connection = before ?? {exit: {id: exitId, label}, name: `Antigravity · ${label}`, email: null, machines: {}};
      // Written first: without this entry a machine of the account could be switched on unchecked.
      const added = hostIds.filter(hostId => !own(connection.machines, hostId) && !present?.hostIds.includes(hostId));
      await this.saveAccount(id, {...connection, machines: {...connection.machines, ...Object.fromEntries(added.map(hostId => [hostId, {accepted: null}]))}});
      const registered = await this.access.register({accountId: id, hostIds, name: connection.name})
        .catch(async error => {await this.saveAccount(id, before); throw error;});
      if (registered !== 'saved') {
        await this.saveAccount(id, before);
        return {state: 'refused', code: registered};
      }
      const failed = (await Promise.all(hostIds.map(async hostId => {
        const made = await this.ask<AgyOutcome>(hostId, 'agyCreate', {id, exit: exitId}).catch(silent);
        return made.state === 'refused' ? [{hostId, code: made.code}] : [];
      }))).flat();
      return {state: 'saved', accountId: id, failed};
    });
  }

  /** Asks the machine for everything the account needs there. The first good answer switches the machine on. */
  async check(place: AgyPlace): Promise<AgyOutcome> {
    const id = await this.profile(place);
    const answer = await this.ask<AgyChecked>(place.hostId, 'agyCheck', {id}).catch(silent);
    if (answer.state === 'refused') return answer;
    return this.serial(async () => {
      const accounts = await this.access.accounts();
      if (!accounts.some(item => item.accountId === id && item.hostIds.includes(place.hostId))) return {state: 'refused', code: 'unknown-account'};
      const {email} = answer.check, at = this.now();
      await this.save(stored => ({...stored, checks: {...stored.checks, [id]: {...own(stored.checks, id), [place.hostId]: {...answer.check, at,
        seen: email ?? own(own(stored.checks, id) ?? {}, place.hostId)?.seen ?? null}}}}));
      if (!this.unchecked(id, place.hostId)) await this.renew(id, accounts);
      if (!this.unchecked(id, place.hostId) || email === null || AGY_CHECK_ITEMS.some(name => answer.check[name] !== 'ok') ||
        this.conflict(id, place.hostId, email, accounts) !== null) return {state: 'done'};
      const connection = own(this.stored.accounts, id)!;
      // Noted last: broken off in between, the next check does both again. The other way round the account would stay off.
      await this.access.accept({...place, name: connection.name, email});
      await this.saveAccount(id, {...connection, email: connection.email ?? email, machines: {...connection.machines, [place.hostId]: {accepted: at}}});
      return {state: 'done'};
    });
  }

  /** All machines that work have the same new email: then it is the email of the account. While they differ, the page warns. */
  private async renew(id: string, accounts: Accounts): Promise<void> {
    const connection = own(this.stored.accounts, id), account = accounts.find(item => item.accountId === id)!;
    if (!connection) return;
    const accepted = account.hostIds.filter(hostId => !this.unchecked(id, hostId)), on = accepted.filter(hostId => account.enabled.includes(hostId));
    const [email, ...others] = new Set((on.length > 0 ? on : accepted).map(hostId => own(own(this.stored.checks, id) ?? {}, hostId)?.seen ?? null));
    if (!email || others.length > 0 || email === connection.email || this.emailTaken(id, email, true, accounts)) return;
    // Noted last, as in the check.
    await this.access.renew({accountId: id, was: connection.email ?? account.email, email});
    await this.saveAccount(id, {...connection, email});
  }

  async repair(place: AgyPlace): Promise<AgyOutcome> {
    const id = await this.profile(place);
    const answer = await this.ask<AgyOutcome>(place.hostId, 'agyRepair', {id}).catch(silent);
    // What it did shows only a new check.
    return answer.state === 'done' ? this.check(place) : answer;
  }

  async loginStart({again, ...place}: AgyPlace & {again: boolean}): Promise<HostLoginStart> {
    return this.ask(place.hostId, 'agyLoginStart', {id: await this.profile(place), again});
  }
  async loginProgress({loginId, ...place}: AgyPlace & {loginId: string}): Promise<HostLoginProgress> {
    const progress = await this.ask<HostLoginProgress>(place.hostId, 'agyLoginProgress', {loginId});
    if (progress.state === 'complete') this.note(loginId, place, null);
    return progress;
  }
  async loginSubmit({loginId, pasted, ...place}: AgyPlace & {loginId: string; pasted: string}): Promise<HostLoginAnswer> {
    // An error of the call could carry its input. The page only needs to know that the machine is silent.
    const answer = await this.ask<HostLoginAnswer>(place.hostId, 'agyLoginSubmit', {loginId, pasted})
      .catch((): HostLoginAnswer => ({state: 'failed', reason: 'no-answer'}));
    if (answer.state === 'complete' || answer.state === 'failed') this.note(loginId, place, answer.state === 'failed' ? answer.reason : null);
    return answer;
  }
  async loginCancel({hostId, loginId}: AgyPlace & {loginId: string}): Promise<null> {
    await this.ask(hostId, 'agyLoginCancel', {loginId});
    return null;
  }

  /** The account has left the pool. A profile that nobody signed in to goes too, one with a sign-in stays with its exit. */
  async removed(accountId: string): Promise<void> {
    await this.serial(async () => {
      const connection = own(this.stored.accounts, accountId);
      if (!connection && !own(this.stored.checks, accountId)) return;
      if (connection) await Promise.all(Object.keys(connection.machines).map(hostId => this.ask(hostId, 'agyRemoveEmpty', {id: accountId}).catch(() => undefined)));
      await this.save(stored => ({...stored, accounts: without(stored.accounts, accountId), checks: without(stored.checks, accountId)}));
    });
  }

  private now(): number {return this.access.now?.() ?? Date.now();}
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.tail.then(run);
    this.tail = next.catch(() => undefined);
    return next;
  }
  /** Readings and changes save side by side, so each one changes only its part of what is there at that moment. */
  private async save(change: (stored: Stored) => Stored): Promise<void> {
    // What could not be read is not written over: it says which machines still wait for their first check.
    if (!this.readable) throw Error('The saved Antigravity connections cannot be read.');
    const next = change(this.stored);
    if (JSON.stringify(next) === JSON.stringify(this.stored)) return;
    this.stored = next;
    const write = this.writes.then(() => this.access.kv.set(KEY, this.stored));
    this.writes = write.catch(() => undefined);
    await write;
  }
  private saveAccount(id: string, connection: Stored['accounts'][string] | undefined): Promise<void> {
    return this.save(stored => ({...stored, accounts: connection ? {...stored.accounts, [id]: connection} : without(stored.accounts, id)}));
  }
  /** Is this the sign-in of somebody else? What already works is not measured by a machine that still waits for its first check. */
  private conflict(accountId: string, hostId: string, email: string | null, accounts: Accounts): AgyConflict | null {
    if (email === null) return null;
    const works = !this.unchecked(accountId, hostId);
    if (this.emails(accountId, works, hostId).some(other => other !== email)) return 'other-email';
    // Where the sign-in has ended meanwhile, no check names the email any more, but the account still has it.
    const saved = accounts.find(item => item.accountId === accountId)?.email?.toLowerCase();
    if (!works && saved && saved !== email && !this.emails(accountId, true).includes(email)) return 'other-email';
    return this.emailTaken(accountId, email, works, accounts) ? 'email-taken' : null;
  }
  private emailTaken(accountId: string, email: string, works: boolean, accounts: Accounts): boolean {
    return accounts.some(item => item.accountId !== accountId && (item.email?.toLowerCase() === email || this.emails(item.accountId, works).includes(email)));
  }
  /** Emails that the last checks of an account named. `working`: only of machines that have passed their first one. */
  private emails(id: string, working: boolean, except?: string): string[] {
    return Object.entries(own(this.stored.checks, id) ?? {})
      .flatMap(([hostId, {email}]) => email === null || hostId === except || (working && this.unchecked(id, hostId)) ? [] : [email]);
  }
  /** Exits that any account but this one has, with their accounts: by the last answer of each machine and by what was connected here. */
  private taken(accountId: string | null): Map<string, string[]> {
    const taken = new Map<string, string[]>();
    for (const {id, exit} of [...Object.entries(this.stored.accounts).map(([id, {exit}]) => ({id, exit: exit.id})), ...Object.values(this.stored.exits).flat()])
      if (id !== accountId) taken.set(exit, [...taken.get(exit) ?? [], id]);
    return taken;
  }
  /** Every machine as it describes itself now. */
  private async look() {
    const hosts = await Promise.all((await this.access.hosts()).map(async ({id, name, status}) => ({id, name,
      answer: status === 'connected' ? await this.ask<AgyDescription>(id, 'agyDescribe').catch(() => null) : null})));
    const machines = new Map<string, AgyMachine>(hosts.flatMap(({id, answer}) => answer?.state === 'ready' ? [[id, answer.machine] as const] : []));
    // A machine that BB no longer has cannot come back with its exits.
    await this.save(stored => ({...stored, exits: Object.fromEntries(hosts.flatMap(({id: hostId}) => {
      const held = machines.get(hostId)?.accounts.flatMap(({id, exit}) => exit === null ? [] : [{id, exit}]) ?? own(stored.exits, hostId);
      return held ? [[hostId, held]] : [];
    }))}));
    return {hosts, machines};
  }
  /** The name of the account on its machine. */
  private async profile({accountId, hostId}: AgyPlace): Promise<string> {
    const known = (await this.access.accounts()).find(item => item.accountId === accountId);
    if (!known?.hostIds.includes(hostId) || !agyAccountIdSchema.safeParse(accountId).success) throw Error('This account is not on this machine.');
    return accountId;
  }
  private note(loginId: string, {accountId, hostId}: AgyPlace, refusal: string | null): void {
    if (this.recorded === loginId) return;
    this.recorded = loginId;
    this.access.record({accountId, hostId}, refusal);
  }
  private async ask<T>(hostId: string, method: Method, input: object = {}): Promise<T> {
    return await this.access.call(method, input, {hostId, timeoutMs: TIMES[method]}) as T;
  }
}

const silent = (): {state: 'refused'; code: AgyRefusal} => ({state: 'refused', code: 'no-answer'});
const without = <T>(entries: Record<string, T>, key: string): Record<string, T> => Object.fromEntries(Object.entries(entries).filter(([id]) => id !== key));
const own = <T>(entries: Record<string, T>, key: string): T | undefined => Object.hasOwn(entries, key) ? entries[key] : undefined;
