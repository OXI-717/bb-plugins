import {z} from 'zod';
import {nativeLeaseKindSchema,NATIVE_MAX_CONCURRENT_SESSIONS} from './contracts.js';
import {nativeKeptReasonSchema} from './native-probe-wire.js';

const id=z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const revision=z.string().regex(/^[a-f0-9]{64}$/);
export const NATIVE_CALLER_ID_PATTERN=/^[A-Za-z0-9_-]{1,80}$/;
export const NATIVE_MAX_CALLERS=16;
export const NATIVE_MAX_PRIORITY_THREADS=32;

/** Positive signs that the process behind a lease is still running. Any of
 * them refuses a release without stop evidence. */
export const nativeLiveSignalSchema=z.enum([
  'lease-active','lease-not-expired','restart-grace','owner-contact','unlock-running','probe-running','stop-unconfirmed',
  'controller-alive','unit-active','unit-substituted','cgroup-populated',
]);
export type NativeLiveSignal=z.infer<typeof nativeLiveSignalSchema>;

/** One lease as the owner must see it before deciding: fixed fields only,
 * never a credential, a process identifier, a unit name or a boot identifier. */
export const nativeLeaseDetailSchema=z.object({
  leaseId:z.uuid(),
  accountId:id,
  accountLabel:z.string().max(120).optional(),
  executorId:id,
  executorHostId:id,
  kind:nativeLeaseKindSchema,
  phase:z.enum(['queued','active','uncertain']),
  caller:z.object({hostId:id,projectId:id.nullable(),threadId:id.optional(),purpose:z.literal('autopilot').optional()}).strict(),
  ageMs:z.number().int().nonnegative(),
  reason:nativeKeptReasonSchema,
  live:nativeLiveSignalSchema.optional(),
  /** Digest of the stored lease record. It changes with any change of the record. */
  revision,
}).strict();
export type NativeLeaseDetail=z.infer<typeof nativeLeaseDetailSchema>;

export const NATIVE_RELEASE_ACKNOWLEDGEMENT='release-without-stop-evidence';
/** Exactly one lease. The identity fields repeat what the owner was shown;
 * a request that names another account or executor is refused. */
export const nativeReleaseUncertainInputSchema=z.object({
  leaseId:z.uuid(),
  accountId:id,
  executorId:id,
  expectedRevision:revision,
  acknowledgement:z.literal(NATIVE_RELEASE_ACKNOWLEDGEMENT),
}).strict();
export type NativeReleaseUncertainInput=z.infer<typeof nativeReleaseUncertainInputSchema>;

export const nativeReleaseRefusalSchema=z.enum(['lease-gone','lease-mismatch','lease-changed','not-uncertain','process-alive','check-running']);
export type NativeReleaseRefusal=z.infer<typeof nativeReleaseRefusalSchema>;
/** `verified`: the ordinary host check proved the stop. `emergency`: released on
 * the owner's word alone, without that proof. The two are never merged. */
export const nativeReleaseUncertainResultSchema=z.discriminatedUnion('state',[
  z.object({state:z.literal('released'),mode:z.enum(['verified','emergency'])}).strict(),
  z.object({state:z.literal('refused'),code:nativeReleaseRefusalSchema,live:nativeLiveSignalSchema.optional()}).strict(),
]);
export type NativeReleaseUncertainResult=z.infer<typeof nativeReleaseUncertainResultSchema>;

const callerList=z.array(id).max(NATIVE_MAX_CALLERS);
const leaseCounts=z.object({active:z.number().int().nonnegative(),queued:z.number().int().nonnegative(),uncertain:z.number().int().nonnegative()}).strict();
export const nativeExecutorCallersInputSchema=z.object({accountId:id,executorId:id}).strict();
/** Who may start work on one executor. Nothing else of its configuration is returned. */
export const nativeExecutorCallersSchema=z.object({
  accountId:id,
  executorId:id,
  hostId:id,
  callerIds:callerList,
  catalogCallerIds:callerList,
  leases:leaseCounts,
  /** Digest of the whole stored executor record, both lists included. */
  revision,
}).strict();
export type NativeExecutorCallers=z.infer<typeof nativeExecutorCallersSchema>;

const unique=(values:string[])=>new Set(values).size===values.length;
export const nativeCallersUpdateInputSchema=z.object({
  accountId:id,
  executorId:id,
  expectedRevision:revision,
  callerIds:callerList.min(1).refine(unique,'Duplicate caller'),
  catalogCallerIds:callerList.refine(unique,'Duplicate caller'),
}).strict();
export type NativeCallersUpdateInput=z.infer<typeof nativeCallersUpdateInputSchema>;

const callerDiff=z.object({callerIds:callerList,catalogCallerIds:callerList}).strict();
export const nativeCallersRefusalSchema=z.enum(['executor-not-found','executor-changed','executor-busy','unchanged','callers-ambiguous']);
export type NativeCallersRefusal=z.infer<typeof nativeCallersRefusalSchema>;
export const nativeCallersUpdateResultSchema=z.discriminatedUnion('state',[
  z.object({state:z.literal('saved'),callers:nativeExecutorCallersSchema,added:callerDiff,removed:callerDiff}).strict(),
  z.object({state:z.literal('refused'),code:nativeCallersRefusalSchema,leases:leaseCounts.optional()}).strict(),
]);
export type NativeCallersUpdateResult=z.infer<typeof nativeCallersUpdateResultSchema>;

const threadList=z.array(id).max(NATIVE_MAX_PRIORITY_THREADS);
const slotCount=z.number().int().min(0).max(NATIVE_MAX_CONCURRENT_SESSIONS-1);
const reserveFields={
  /** Task sessions of the account that ordinary callers never occupy. */
  reservedSlots:slotCount,
  /** BB threads that may use them. Zero slots with a list only puts these threads first in the queue. */
  priorityThreadIds:threadList.refine(unique,'Duplicate thread'),
};
const usable=(value:{reservedSlots:number;priorityThreadIds:string[]})=>value.reservedSlots===0||value.priorityThreadIds.length>0;
const UNUSABLE='A reserve needs at least one priority thread';
/** The stored policy of one account. */
export const nativePriorityPolicySchema=z.object(reserveFields).strict().refine(usable,UNUSABLE);
export type NativePriorityPolicy=z.infer<typeof nativePriorityPolicySchema>;
export const nativePriorityReserveInputSchema=z.object({accountId:id}).strict();
/** The reserve of one account as it is in force, next to the capacity it is taken from. */
export const nativePriorityReserveSchema=z.object({
  accountId:id,
  maxConcurrentSessions:z.number().int().min(1).max(NATIVE_MAX_CONCURRENT_SESSIONS),
  reservedSlots:slotCount,
  priorityThreadIds:threadList,
  /** Digest of the stored policy and the capacity. */
  revision,
}).strict();
export type NativePriorityReserve=z.infer<typeof nativePriorityReserveSchema>;
/** One thread as the owner recognises it. An unknown name stays null: an identifier never takes its place. */
export const nativePriorityThreadSchema=z.object({
  id,
  title:z.string().min(1).nullable(),
  project:z.string().min(1).nullable(),
  machine:z.string().min(1).nullable(),
  createdAt:z.number().nullable(),
  /** `listed` threads can be chosen. The others are here only because the reserve names them. */
  state:z.enum(['listed','archived','hidden','not-found','unknown']),
  /** Why the thread takes no session of this account as things are now. */
  blocked:z.enum(['provider','project','machine']).nullable(),
}).strict();
export type NativePriorityThread=z.infer<typeof nativePriorityThreadSchema>;
export const nativePriorityThreadsSchema=z.object({
  /** The latest first, then chosen threads that BB no longer lists. */
  threads:z.array(nativePriorityThreadSchema),
  /** Listed threads marked as conductors; null when the marks cannot be read. */
  conductors:z.array(id).nullable(),
}).strict();
export type NativePriorityThreads=z.infer<typeof nativePriorityThreadsSchema>;
export const nativePriorityReserveUpdateInputSchema=z.object({accountId:id,expectedRevision:revision,...reserveFields}).strict().refine(usable,UNUSABLE);
export type NativePriorityReserveUpdateInput=z.infer<typeof nativePriorityReserveUpdateInputSchema>;
export const nativePriorityReserveRefusalSchema=z.enum(['account-not-found','reserve-changed','reserve-exceeds-capacity','unchanged']);
export type NativePriorityReserveRefusal=z.infer<typeof nativePriorityReserveRefusalSchema>;
export const nativePriorityReserveUpdateResultSchema=z.discriminatedUnion('state',[
  z.object({state:z.literal('saved'),reserve:nativePriorityReserveSchema,added:threadList,removed:threadList}).strict(),
  z.object({state:z.literal('refused'),code:nativePriorityReserveRefusalSchema}).strict(),
]);
export type NativePriorityReserveUpdateResult=z.infer<typeof nativePriorityReserveUpdateResultSchema>;

/** Successful owner actions. `origin` names the entry point the server can
 * actually verify: a BB client call or the pool CLI.
 * It does not tell a settings page from any other program that talks to the BB
 * server as a client. */
export const nativeManagementAuditSchema=z.discriminatedUnion('action',[
  z.object({at:z.number(),action:z.literal('lease-emergency-release'),origin:z.literal('bb-client'),
    leaseId:z.uuid(),accountId:id,executorId:id,hostId:id,callerId:id,projectId:id.nullable(),
    kind:nativeLeaseKindSchema,ageMs:z.number().int().nonnegative(),reason:nativeKeptReasonSchema}).strict(),
  z.object({at:z.number(),action:z.literal('executor-callers-update'),origin:z.literal('bb-client'),
    accountId:id,executorId:id,added:callerDiff,removed:callerDiff}).strict(),
  z.object({at:z.number(),action:z.literal('priority-reserve-update'),origin:z.enum(['bb-client','operator-cli']),
    accountId:id,reservedSlots:z.object({from:slotCount,to:slotCount}).strict(),added:threadList,removed:threadList}).strict(),
  // `threadId` is the BB thread that ran the CLI, if there was one.
  z.object({at:z.number(),action:z.literal('executor-enabled-update'),origin:z.enum(['bb-client','operator-cli']),
    accountId:id,executorId:id,hostId:id,enabled:z.object({from:z.boolean(),to:z.boolean()}).strict(),threadId:id.optional()}).strict(),
  z.object({at:z.number(),action:z.literal('executor-autopilot-update'),origin:z.enum(['bb-client','operator-cli']),
    accountId:id,executorId:id,hostId:id,allowed:z.object({from:z.boolean(),to:z.boolean()}).strict(),threadId:id.optional()}).strict(),
]);
export type NativeManagementAudit=z.infer<typeof nativeManagementAuditSchema>;
export interface NativeManagementActor {origin:'bb-client'|'operator-cli';threadId?:string;}

/** Added and removed entries of one list, in the order they are shown. */
export function diffCallers(before:readonly string[],after:readonly string[]){
  return {added:after.filter(value=>!before.includes(value)),removed:before.filter(value=>!after.includes(value))};
}
