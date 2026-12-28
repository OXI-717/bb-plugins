/** Two machines with the command for Antigravity accounts and a pool, all in memory: for tests and the preview. */
import {AgyAccounts} from './agy-accounts.js';
import type {AgyCheck, AgyMachine, AgyRefusal} from './agy-account-wire.js';
import type {HostLoginAnswer, HostLoginStart} from './host-login-wire.js';

const LINK = `https://accounts.google.com/o/oauth2/v2/auth?state=${'example'.repeat(12)}`;
type Profile = {state: AgyMachine['accounts'][number]['state']; exit: string | null; email?: string};
export interface FakeMachine {
  name: string;
  status: 'connected' | 'disconnected';
  /** Without it the machine has no command for these accounts. */
  installed: boolean;
  client: AgyMachine['client']['state'];
  exits: Record<string, string>;
  accounts: Record<string, Profile>;
  /** Points of the check that are wrong now. A repair clears them. */
  wrong: Partial<Pick<AgyCheck, 'login' | 'exit' | 'models' | 'hooks'>>;
  /** What each method refuses with; `silent`: it does not answer in time. */
  refuse: Partial<Record<string, AgyRefusal | 'silent'>>;
  /** It asks nothing of an account that is signed in, unless a new sign-in is wanted. */
  keepsSignIn?: boolean;
}
export interface FakePoolAccount {hostIds: string[]; label: string; email: string | null; enabled: string[]}

export function agyMachinesFixture(more: {now?: () => number; machines?: Record<string, Partial<FakeMachine>>} = {}) {
  const exits = {'exit-one': 'Exit one', 'exit-two': 'Exit two', 'exit-three': 'Exit three'};
  const machine = (name: string, change: Partial<FakeMachine> = {}): FakeMachine =>
    ({name, status: 'connected', installed: true, client: 'ok', exits: {...exits}, accounts: {}, wrong: {}, refuse: {}, ...change});
  const machines: Record<string, FakeMachine> = {'host-one': machine('Laptop', more.machines?.['host-one']), 'host-two': machine('Server', more.machines?.['host-two'])};
  const pool: Record<string, FakePoolAccount> = {}, calls: {method: string; hostId: string; input: Record<string, string>}[] = [];
  const saved = new Map<string, unknown>(), journal: {accountId: string; hostId: string; refusal: string | null}[] = [];
  /** What cannot be written now. */
  const broken = {accept: false, acceptance: false};
  let signingIn: Profile | null = null, logins = 0;
  const refused = (code: AgyRefusal) => ({state: 'refused' as const, code}), done = {state: 'done' as const};
  const answer = (at: FakeMachine, method: string, input: Record<string, string>): unknown => {
    const profile = at.accounts[input.id!], refusal = at.refuse[method];
    if (refusal === 'silent') throw Error('timeout');
    if (refusal) return method.startsWith('agyLogin') ? {state: 'failed', reason: refusal} : refused(refusal);
    switch (method) {
      case 'agyDescribe': return at.installed ? {state: 'ready', machine: {client: {version: '1.0.0', state: at.client},
        exits: Object.entries(at.exits).map(([id, label]) => ({id, label, free: !Object.values(at.accounts).some(({exit}) => exit === id)})),
        accounts: Object.entries(at.accounts).map(([id, {state, exit}]) => ({id, state, exit}))}} : {state: 'missing'};
      case 'agyCreate':
        if (profile) return profile.exit === input.exit ? done : refused('other-data');
        at.accounts[input.id!] = {state: 'empty', exit: input.exit!};
        return done;
      case 'agyCheck': {
        if (!profile) return refused('unknown-account');
        const signed = profile.state === 'signed-in' || profile.state === 'legacy', login = signed ? 'ok' : 'sign-in-needed';
        return {state: 'checked', check: {login, exit: 'ok', models: login, hooks: 'ok', email: signed ? profile.email ?? null : null, ...at.wrong}};
      }
      case 'agyRepair':
        if (!profile) return refused('unknown-account');
        at.wrong = {};
        if (profile.state === 'broken') profile.state = profile.email ? 'signed-in' : 'empty';
        return done;
      case 'agyRemoveEmpty':
        if (profile?.state !== 'empty') return refused(profile ? 'signed-in' : 'unknown-account');
        delete at.accounts[input.id!];
        return done;
      case 'agyLoginStart':
        if (at.keepsSignIn && !(input as {again?: unknown}).again && profile?.state === 'signed-in') return {state: 'complete'} satisfies HostLoginStart;
        signingIn = profile ?? null;
        return {state: 'started', loginId: `11111111-1111-4111-8111-${String(++logins).padStart(12, '0')}`, authorizeUrl: LINK, takes: 'code', expiresAt: (more.now?.() ?? Date.now()) + 600_000} satisfies HostLoginStart;
      case 'agyLoginProgress': return {state: 'waiting'};
      case 'agyLoginCancel': signingIn = null; return {};
      case 'agyLoginSubmit': {
        // The code names who signs in: 'code-for-anna' is anna@example.com.
        const [, who] = input.pasted!.split('-for-');
        if (!who || !signingIn) return {state: 'refused', reason: 'not-code'} satisfies HostLoginAnswer;
        Object.assign(signingIn, {state: 'signed-in', email: `${who}@example.com`});
        return {state: 'complete'} satisfies HostLoginAnswer;
      }
      default: throw Error(`Unknown method ${method}`);
    }
  };
  const create = () => new AgyAccounts({
    kv: {get: async key => structuredClone(saved.get(key)) as never, set: async (key, value) => {
      if (broken.acceptance && /"accepted":\d/.test(JSON.stringify(value))) throw Error('The record cannot be written');
      saved.set(key, structuredClone(value));
    }},
    hosts: async () => Object.entries(machines).map(([id, {name, status}]) => ({id, name, status})),
    call: async (method, input, {hostId}) => {
      calls.push({method, hostId, input: input as Record<string, string>});
      return structuredClone(answer(machines[hostId]!, method, input as Record<string, string>));
    },
    accounts: async () => Object.entries(pool).map(([accountId, {hostIds, email, enabled}]) => ({accountId, hostIds, email, enabled})),
    register: async ({accountId, hostIds, name}) => {
      if (!pool[accountId] && Object.keys(pool).length >= 8) return 'executor-limit';
      const account = pool[accountId] ??= {hostIds: [], label: name, email: null, enabled: []};
      account.hostIds.push(...hostIds.filter(hostId => !account.hostIds.includes(hostId)));
      return 'saved';
    },
    accept: async ({accountId, hostId, name, email}) => {
      if (broken.accept) throw Error('The registry cannot be written');
      const account = pool[accountId]!;
      if (!account.enabled.includes(hostId)) account.enabled.push(hostId);
      account.email ??= email;
      if (account.label === name) account.label = email;
    },
    renew: async ({accountId, was, email}) => {
      if (broken.accept) throw Error('The registry cannot be written');
      const account = pool[accountId]!;
      if (account.label === was) account.label = email;
      account.email = email;
    },
    record: ({accountId, hostId}, refusal) => {journal.push({accountId, hostId, refusal});},
    now: more.now,
  });
  return {machines, pool, broken, calls, journal, saved, create};
}
