import { createHash } from "node:crypto";
import { accountProjectsSchema, accountRefSchema, accountSummarySchema, nativeLeaseKindSchema, NATIVE_MAX_CONCURRENT_SESSIONS, type AccountProjects } from "./contracts.js";
import {nativeAccountAdmissionSchema,nativeAccountCapSchema,nativeGroupQuotaSchema,nativeQuotaStatusSchema,nativeQuotaViewSchema,nativeQuotaWindowsSchema} from './native-quota-wire.js';
import {nativeModelGroupSchema} from './native-model-groups.js';
import { z } from "zod";

export const nativeProjectsSchema = accountProjectsSchema.refine(value => value.rules.length <= 32 && value.rules.every(rule => /^[A-Za-z0-9_-]{1,80}$/.test(rule.projectId)), 'Native project lists allow at most 32 project IDs');

const nativeConcurrencySchema = z.number().int().min(1).max(NATIVE_MAX_CONCURRENT_SESSIONS).optional();

export const nativeAccountRoutingSchema = z.object({
  role: z.enum(['primary', 'reserve']),
  priority: z.number().int().min(-10000).max(10000),
  label: z.string().trim().min(1).max(120).optional(),
}).strict();
export const nativeAccountUpdateSchema = z.object({
  accountId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  label: nativeAccountRoutingSchema.shape.label,
  role: nativeAccountRoutingSchema.shape.role.optional(),
  priority: nativeAccountRoutingSchema.shape.priority.optional(),
  maxConcurrentSessions: nativeConcurrencySchema,
  /** Null removes the cap; an absent field leaves it as it is. */
  cap: nativeAccountCapSchema.optional(),
  projects: nativeProjectsSchema.optional(),
  executor: z.object({id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), enabled: z.boolean().optional(), autopilotAllowed: z.boolean().optional()}).strict().optional(),
}).strict();
export type NativeAccountUpdate = z.infer<typeof nativeAccountUpdateSchema>;

const nativeWaitReasonSchema = z.enum(['account-capacity', 'uncertain', 'diagnostic', 'queued-ahead', 'guard-unavailable', 'paused']);
export type NativeWaitReason = z.infer<typeof nativeWaitReasonSchema>;

/** Operator-facing bounded lease view: fixed fields only, never credentials or caller authority. */
export const nativeLeaseSummarySchema = z.object({
  leaseId: z.string().uuid(),
  sessionId: z.string().uuid(),
  executorId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  kind: nativeLeaseKindSchema,
  phase: z.enum(['queued', 'active', 'uncertain']),
  ageMs: z.number().int().nonnegative(),
  hostId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  threadId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional(),
  purpose: z.literal('autopilot').optional(),
  waitReason: nativeWaitReasonSchema.optional(),
}).strict();
export type NativeLeaseSummary = z.infer<typeof nativeLeaseSummarySchema>;

export { NATIVE_UNAVAILABLE_TEXT } from './native-quota-wire.js';
export const nativeUnavailableSchema = z.enum(['requests', 'modelRules', 'proxy', 'browser']);
export type NativeUnavailable = z.infer<typeof nativeUnavailableSchema>;

/** The account in the shape every other provider has: the same fields, computed by the same code. */
export const nativeAccountSummarySchema = accountSummarySchema.extend({
  id: accountRefSchema,
  /** Unknown, not zero: see `unavailable`. */
  successfulRequests: z.null(),
  /** Hours before the weekly reset when this account, as a reserve, joins the primary ones: its own or the pool's. */
  drainHours: z.number(),
  unavailable: z.array(nativeUnavailableSchema),
  /** Google counts Gemini apart from Claude and GPT. The common 5 h and weekly fields hold the busiest of them. */
  modelGroups: z.array(nativeGroupQuotaSchema).optional(),
  /** Chats still open here although the account is switched off or closed to them; absent without any. They end after
   * their answer, except `lasting`: the launcher of these cannot stop on request, so they use the account until closed. */
  closedChats: z.object({open: z.number().int().positive(), lasting: z.number().int().nonnegative()}).strict().optional(),
});
export type NativeAccountSummary = z.infer<typeof nativeAccountSummarySchema>;

/** Longest at once and in all; see `NATIVE_PAUSE_MAX_MS`. */
export const nativePauseMinutesSchema = z.number().int().min(1).max(30);
/** A pause of the accounts of one machine that goes on now. */
export const nativePauseViewSchema = z.object({
  hostId: z.string(), startedAt: z.number().int().nonnegative(),
  /** It ends by itself then. */
  until: z.number().int().nonnegative(),
  /** Sessions that are still open, and those that were let through before it and are only starting. */
  running: z.number().int().nonnegative(), starting: z.number().int().nonnegative(),
}).strict();
export type NativePauseView = z.infer<typeof nativePauseViewSchema>;
export const nativeAccountsSchema = z.object({
  managed: z.boolean(),
  /** Machines that start nothing new for the moment; absent without any. */
  pauses: z.array(nativePauseViewSchema).optional(),
  selectionRevision:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  accounts: z.array(z.object({
    accountId: z.string(),
    /** Always sent by this version. Show these fields; the ones below stay for what only this provider has. */
    summary: nativeAccountSummarySchema.optional(),
    quota: nativeQuotaViewSchema.optional(),
    quotaStatus: nativeQuotaStatusSchema.optional(),
    /** The server always sends these three; an earlier version does not. */
    quotaWindows: nativeQuotaWindowsSchema.optional(),
    cap: nativeAccountCapSchema.optional(),
    admission: nativeAccountAdmissionSchema.optional(),
    label:z.string().optional(),
    role: nativeAccountRoutingSchema.shape.role.optional(),
    priority: nativeAccountRoutingSchema.shape.priority.optional(),
    maxConcurrentSessions: nativeConcurrencySchema,
    /** Present only while a reserve is in force. The thread list stays behind its own method. */
    reservedSlots: z.number().int().min(1).max(NATIVE_MAX_CONCURRENT_SESSIONS - 1).optional(),
    projects: accountProjectsSchema,
    projectsRevision: z.string(),
    mixedProjects: z.boolean(),
    executors: z.array(z.object({
      id: z.string(), hostId: z.string().optional(), enabled: z.boolean(), autopilotAllowed: z.boolean(),
      preferred:z.boolean().optional(),
    }).strict()),
    active: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    uncertain: z.number().int().nonnegative(),
    /** An unconfirmed stop keeps every new chat off this account, free places or not. Only in the view of the owner. */
    heldByStop: z.literal(true).optional(),
    leases: z.array(nativeLeaseSummarySchema).max(128).optional(),
  }).strict()),
}).strict();
export type NativeAccounts = z.infer<typeof nativeAccountsSchema>;

/** Header view of one thread in managed mode. No account, lease or executor
 * identifier and nothing about another thread; the slot count is a bare number. */
/** Why the account of a chat does not serve it: `off` is switched off, `denied` is closed to its project or machine. */
const nativeClosedSchema = z.enum(['off', 'denied']);
/** Why Pooler moves a begun chat itself. `closed`: its account is off, on this machine too, or closed to its project.
 * `quota`: five hours, the week or a cap of the owner. `schedule`: outside the hours of the account. */
export const nativeMoveCauseSchema = z.enum(['closed', 'quota', 'schedule']);
export type NativeMoveCause = z.infer<typeof nativeMoveCauseSchema>;
/** What happens to the next message of a chat whose account does not take it. Absent: Pooler does not move this chat itself. */
/** Which group of models has no quota for this chat, when its model and both groups are known. */
const spentGroupShape = {
  group: nativeModelGroupSchema.optional(),
  /** The other group of the same account has quota: the chat goes on there with another model. Pooler never changes the model. */
  otherFree: z.literal(true).optional(),
};
export const nativeAutoMoveSchema = z.object({
  because: nativeMoveCauseSchema,
  /** The account it goes to, as chosen now. The header gives no account identifier. */
  to: z.object({accountId: z.string().optional(), label: z.string().optional()}).strict().optional(),
  /** Not before this moment: a short switch-off must not cost the chat its memory. Only with `to`. */
  at: z.number().int().nonnegative().optional(),
  /** Why it stays and waits instead. `no-target`: no other account can take it now. `cooldown`: it was moved a short time ago.
   * `launcher`: its process is still open after BB has stopped the chat. `unconfirmed` as in the list of accounts. */
  blocked: z.enum(['no-target', 'launcher', 'unconfirmed', 'cooldown']).optional(),
  /** When that changes by the clock; null if no time is known. Only with `no-target` and `cooldown`. */
  until: z.number().int().positive().nullable().optional(),
  ...spentGroupShape,
}).strict().refine(value => (value.to === undefined) !== (value.blocked === undefined));
export type NativeAutoMove = z.infer<typeof nativeAutoMoveSchema>;
export const nativeThreadAccountSchema = z.object({
  phase: z.enum(['active', 'queued', 'uncertain', 'ended']),
  waitReason: nativeWaitReasonSchema.optional(),
  /** When the session was requested; for an ended one, when it got its slot. */
  since: z.number().int().nonnegative(),
  /** Why the last start of this thread was refused; absent once a session is admitted.
   * A thread that never had a session is `ended` with this field. */
  refused: z.object({
    /** `schedule`: outside the hours of the account.
     * `account-unavailable`: the history of this chat is on an account that is switched off or closed to it. */
    reason: z.enum(['reserve-only', 'exhausted', 'schedule', 'account-unavailable']),
    opensAt: nativeAccountAdmissionSchema.shape.opensAt,
    at: z.number().int().nonnegative(),
    ...spentGroupShape,
  }).strict().optional(),
  /** The next message waits: this account has the chat and does not serve it. A running answer is finished. */
  closed: nativeClosedSchema.optional(),
  /** The next message does not start on this account: where it goes, or why it waits. */
  autoMove: nativeAutoMoveSchema.optional(),
  /** The chat has begun, and its history is on this account. */
  pinned: z.boolean().optional(),
  /** The agent does not remember the chat before `at`: the owner moved it to another account,
   * or its account was removed. `pending`: that comes with the next message; `to` is the new
   * account of a move while the old one is still shown below. */
  historyLost: z.object({
    reason: z.enum(['moved', 'account-removed']),
    at: z.number().int().nonnegative(),
    pending: z.boolean(),
    to: z.string().optional(),
    /** Pooler moved it, not the owner, for this reason and from the account with this name. */
    by: z.literal('pool').optional(),
    because: nativeMoveCauseSchema.optional(),
    from: z.string().optional(),
  }).strict().optional(),
  /** Null when the last account is no longer configured. */
  account: z.object({
    label: z.string().optional(),
    /** Null when the account no longer serves this project. */
    role: nativeAccountRoutingSchema.shape.role.nullable(),
    used: z.number().int().nonnegative(),
    capacity: z.number().int().positive(),
    reservedSlots: z.number().int().positive().optional(),
    quota: nativeQuotaViewSchema.optional(),
    quotaStatus: nativeQuotaStatusSchema.optional(),
    quotaWindows: nativeQuotaWindowsSchema.optional(),
    /** As for an ordinary session. A priority thread may still start while it says `reserve-only`. */
    admission: nativeAccountAdmissionSchema.optional(),
  }).strict().nullable(),
}).strict();
export type NativeThreadAccount = z.infer<typeof nativeThreadAccountSchema>;

const nativeAccountIdSchema = nativeAccountUpdateSchema.shape.accountId;
/** Accounts that a begun chat can be moved to: switched on and permitted for its project and machine. */
export const nativeThreadChoicesSchema = z.object({
  /** Where the next message goes. Null while the chat has no account: it has not begun, or the account was removed. */
  currentAccountId: nativeAccountIdSchema.nullable(),
  /** The current account does not serve this chat, so it is not among `accounts`. */
  closed: nativeClosedSchema.optional(),
  accounts: z.array(z.object({
    accountId: nativeAccountIdSchema,
    label: z.string().optional(),
    /** For the project of this thread. */
    role: nativeAccountRoutingSchema.shape.role,
    admission: nativeAccountAdmissionSchema,
    /** The chat cannot be moved here now, because of its process on another account.
     * `launcher`: that process cannot be asked to stop. `unconfirmed`: Pooler does not know yet. */
    blocked: z.enum(['launcher', 'unconfirmed']).optional(),
    /** The chat was moved away and has not started elsewhere: its history is here. */
    keepsHistory: z.literal(true).optional(),
  }).strict()).max(32),
  /** A closed account refused the last turn of this chat within the last 24 hours. Pooler repeats it after a move,
   * unless the move says `repeatFailedTurn: false`. */
  refusedTurn: z.literal(true).optional(),
}).strict();
export type NativeThreadChoices = z.infer<typeof nativeThreadChoicesSchema>;
export type NativeMoveBlock = NonNullable<NativeThreadChoices['accounts'][number]['blocked']>;
/** The owner moves a begun chat. The agent then starts without its history, hence the explicit field. */
export const nativeMoveThreadInputSchema = z.object({
  threadId: z.string().min(1).max(256),
  accountId: nativeAccountIdSchema,
  /** The account the owner saw; the move is refused if it is another one by now. */
  expectedAccountId: nativeAccountIdSchema,
  historyLoss: z.literal('accepted'),
  /** `false`: the turn that a closed account refused before the move is never repeated. Queued messages still go out. */
  repeatFailedTurn: z.boolean().optional(),
}).strict();
export type NativeMoveThreadInput = z.infer<typeof nativeMoveThreadInputSchema>;

/** UI metadata only: never expose caller authority, execution bindings or credentials. */
export function summarizeNativeAccounts(state: {
  managed: boolean;
  preferredExecutors?:Record<string,string>;
  accountRouting?:Record<string,z.infer<typeof nativeAccountRoutingSchema>>;
  accountConcurrency?:Record<string,number>;
  reservedSlots?:(accountId:string)=>number;
  executors: Array<{id: string; accountId: string; hostId?:string; label?:string; enabled: boolean; autopilotAllowed: boolean; projectIds: string[]; projects?: AccountProjects}>;
  leases: Array<{
    id?: string; sessionId?: string; executorId?: string; kind?: z.infer<typeof nativeLeaseKindSchema>;
    state: "active" | "queued" | "uncertain"; createdAt?: number; waitReason?: NativeWaitReason;
    executor: {accountId: string; id?: string};
    caller?: {hostId?: string; threadId?: string; purpose?: 'autopilot'};
  }>;
}, now: () => number = Date.now): NativeAccounts {
  const accounts: NativeAccounts["accounts"] = [];
  for (const executor of state.executors) {
    let account = accounts.find(item => item.accountId === executor.accountId);
    if (!account) {
      const group = state.executors.filter(e => e.accountId === executor.accountId);
      const policies = group.map(e => e.projects ?? {onlySelected: true, rules: e.projectIds.map(projectId => ({projectId, role: 'inherit' as const}))});
      const projects=policies[0];
      account = {accountId: executor.accountId, projects:structuredClone(projects), mixedProjects:policies.some(p=>JSON.stringify(p)!==JSON.stringify(projects)), projectsRevision: createHash('sha256').update(JSON.stringify(group.map(e => [e.id,e.projectIds,e.projects]))).digest('hex'), executors: [], active: 0, queued: 0, uncertain: 0};
      const routing = state.accountRouting&&Object.hasOwn(state.accountRouting,executor.accountId)?state.accountRouting[executor.accountId]:undefined;
      if (routing) { account.role = routing.role; account.priority = routing.priority; if(routing.label)account.label=routing.label; }
      const capacity=state.accountConcurrency?.[executor.accountId];
      if (typeof capacity==='number') account.maxConcurrentSessions=capacity;
      const reserved=state.reservedSlots?.(executor.accountId);
      if (reserved) account.reservedSlots=reserved;
      accounts.push(account);
    }
    if(executor.label&&!account.label)account.label=executor.label;
    account.executors.push({id: executor.id, ...(executor.hostId?{hostId:executor.hostId}:{}), enabled: executor.enabled, autopilotAllowed: executor.autopilotAllowed,
      ...(executor.hostId&&state.preferredExecutors?.[executor.hostId]===executor.id?{preferred:true}:{})});
  }
  for (const lease of state.leases) {
    const account = accounts.find(item => item.accountId === lease.executor.accountId);
    if (account) account[lease.state]++;
    // Lease details appear only when the caller supplied them; fixed bounded
    // fields only (never credentials, execution bindings or caller authority).
    if (!account || lease.id === undefined || lease.sessionId === undefined ||
        lease.executorId === undefined || lease.kind === undefined ||
        lease.createdAt === undefined || lease.caller?.hostId === undefined) continue;
    const summary: NativeLeaseSummary = {
      leaseId: lease.id, sessionId: lease.sessionId, executorId: lease.executorId, kind: lease.kind,
      phase: lease.state, ageMs: Math.max(0, Math.floor(now() - lease.createdAt)), hostId: lease.caller.hostId,
    };
    if (lease.caller.threadId !== undefined) summary.threadId = lease.caller.threadId;
    if (lease.caller.purpose !== undefined) summary.purpose = lease.caller.purpose;
    if (lease.waitReason !== undefined) summary.waitReason = lease.waitReason;
    account.leases = [...(account.leases ?? []), summary];
  }
  return {managed: state.managed, accounts};
}

export {nativeProbeInputSchema,nativeProbeResultSchema} from './native-probe-wire.js';
