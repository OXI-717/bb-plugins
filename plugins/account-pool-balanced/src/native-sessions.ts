import {NativePauseOutcomes,type PauseEntry} from './native-pause-outcomes.js';
import {NativeQueueTrace,type NativeHolderKind,type NativeQueueRecord} from './native-queue-trace.js';
import {nativeCatalogProcessSchema,nativeLinuxTaskProcessSchema,nativeTaskProcessSchema,type NativeTaskProcess,type NativeProbeInput,type NativeProbeLaunch,type NativeProbeResult,nativeProbeResultSchema,
  nativeExternalTaskVerdictSchema,nativeKeptReasonSchema,type NativeExternalTaskCheck,type NativeExternalTaskVerdict,type NativeKeptReason} from './native-probe-wire.js';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {accountPolicySchema, accountProjectsSchema, nativeLeaseKindSchema, NATIVE_MAX_CONCURRENT_SESSIONS, POOL_TOKEN_HEADER, type Account, type AccountPolicy, type AccountProjects, type WeeklyBudgetChange} from './contracts.js';
import {followSignals} from './linked-signal.js';
import {GuardRequiredError} from './network-errors.js';
import {hardReasons,type NativeGuardDenial} from './native-guard.js';
import {drainsAllProjects,projectRole,projectTier} from './project-policy.js';
import {nativeAccountRoutingSchema, nativeMoveCauseSchema, type NativeAutoMove, type NativeMoveCause, type NativePauseView, nativeAccountUpdateSchema, type NativeAccountUpdate, type NativeWaitReason, nativeProjectsSchema, summarizeNativeAccounts, type NativeThreadAccount, type NativeMoveBlock, type NativeThreadChoices, type NativeAccounts, type NativeAccountSummary} from './native-accounts.js';
import {diffCallers,nativeCallersUpdateInputSchema,nativeManagementAuditSchema,nativePriorityPolicySchema,nativePriorityReserveUpdateInputSchema,
  nativeReleaseUncertainInputSchema,
  type NativeCallersUpdateResult,type NativeExecutorCallers,type NativeLeaseDetail,type NativeLiveSignal,
  type NativeManagementActor,type NativeManagementAudit,type NativePriorityPolicy,type NativePriorityReserve,type NativePriorityReserveUpdateResult,
  type NativeReleaseUncertainResult} from './native-management-wire.js';
import type {NativeAddAccountResult} from './native-egress-wire.js';
import {CALENDAR_WEEK,type ProgressiveCap,type WorkWeek} from './progressive-cap.js';
import {assessNativeQuota} from './native-admission.js';
import {NATIVE_MODEL_GROUPS,declaredModel,groupsRecognized,modelGroupOf,otherModelGroup,type NativeModelGroup} from './native-model-groups.js';
import type {NativeNewChats} from './native-readiness.js';
import {DEFAULT_RESERVE_CAP,drainOpensAt} from './balancer.js';
import {reserveHours} from './account-policy.js';
import {NativePauses} from './native-pause.js';
import {changeWeeklyBudget} from './weekly-budget.js';
import {nativeAccountQuota,nativeSettingsRecordSchema,nativeSummary,markReserves,NO_POOL_RULES,nativeUsageRecordSchema,nativeWeeklyBudget,NATIVE_SETTINGS_KEY,NATIVE_USAGE_KEY,
  type NativePoolRules,type NativeSettings,type NativeUsage} from './native-settings.js';
import {nativeAccountCapSchema,type NativeAccountAdmission,type NativeQuotaView} from './native-quota-wire.js';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const nativeExecutionSchema=z.object({
  runtimeId:id, gatewayId:id, runtimeSha256:z.string().regex(/^[a-f0-9]{64}$/),
  profile:z.object({id,version:z.number().int().positive()}).strict(),
}).strict();
export const nativeExecutorSchema = z.object({
  id, accountId: id, hostId: id,
  label:z.string().trim().min(1).max(120).optional(),
  // These are server-authenticated callers, never a host/project header.
  callerIds: z.array(id).min(1).max(16),
  catalogCallerIds: z.array(id).max(16).default([]),
  projectIds: z.array(id).min(1).max(32),
  projects: nativeProjectsSchema.optional(),
  autopilotAllowed: z.boolean().default(false),
  enabled: z.boolean().default(false),
  execution:nativeExecutionSchema.optional(),
  unlock:z.object({profile:id,operation:z.literal('prepared-native-keyring-unlock')}).strict().optional(),
}).strict();
type Executor = z.infer<typeof nativeExecutorSchema>;
export interface NativeCaller { hostId: string; projectId: string | null; threadId?: string; purpose?: 'autopilot' }
export interface NativeThreadScope {hostId:string; projectId:string; threadId:string;
  /** No answer runs in BB, so a move can end the process of the chat. Only the lists of accounts need it. */
  idle?:boolean;
  /** The model of the message that waits to be sent, when the caller knows it. Otherwise BB is asked for that of the last turn. */
  model?:string|null}
/** A chat together with the group of models its next turn uses. Null: not known. */
type Asking=NativeCaller&{group?:NativeModelGroup|null};
export type NativeStopVerifier = (hostId:string, binding:NativeTaskProcess)=>Promise<boolean>;
/** Asks the assigned executor host about one external launch. The reply is
 * validated again here; anything but a well-formed verdict keeps the lease. */
export type NativeExternalTaskVerifier = (hostId:string, check:NativeExternalTaskCheck)=>Promise<NativeExternalTaskVerdict>;
interface LinkPause {process:NativeTaskProcess;suspended:boolean}
interface NativeReply {
  diagnostic?:NativeProbeInput&{sessionId:string;reservationId:string};
  released?:boolean;leaseId?:string;state?:'queued'|'active';ttlMs?:number;heartbeatMs?:number;accountId?:string;hostId?:string;
  binding?:z.infer<typeof nativeExecutionSchema>&{schema:'bb-account-pool/native-execution/1';leaseId:string;sessionId:string;executorId:string;accountId:string;hostId:string;kind:'task'|'catalog'|'diagnostic';caller:NativeCaller};
  unlock?:{mode:'automatic';state:string;requestId?:string;deadline?:number};
  requestId?:string;deadline?:number;stopped?:boolean;wait?:NativeAdmissionView;guardPending?:NativeGuardDenial;
  /** Only for a launcher that announced it: stop now if no prompt is waiting or running, else ignore this. */
  stopIfIdle?:true;
  /** Only for a launcher that announced it: how long it may hold the session suspended when its polls get no answer. */
  pauseMs?:number;
}
function sameCaller(a:NativeCaller,b:NativeCaller){return a.hostId===b.hostId&&a.projectId===b.projectId&&a.threadId===b.threadId&&a.purpose===b.purpose;}
/** Zero for a group that takes chats, otherwise when it opens. */
const closedRank=({state,opensAt}:{state:string;opensAt:number|null})=>state==='open'||state==='quota-unknown'?0:opensAt??Infinity;
const planKey=({hostId,projectId,threadId}:NativeCaller)=>JSON.stringify([hostId,projectId,threadId]);
const callerSchema=z.object({hostId:id,projectId:id.nullable(),threadId:id.optional(),purpose:z.literal('autopilot').optional()}).strict();
const leaseSchema = z.object({
  id: z.string().uuid(), sessionId: z.string().uuid(), executor: nativeExecutorSchema,
  kind: nativeLeaseKindSchema.default('task'),
  caller: callerSchema,
  state: z.enum(['queued','active','uncertain']), deadline: z.number(), createdAt: z.number(),
  catalogProcess:nativeCatalogProcessSchema.optional(),
  taskProcess:nativeTaskProcessSchema.optional(),
  // A claim from an external launcher. It is never evidence on its own: the
  // assigned host must find the launcher's receipt for exactly this lease.
  externalTaskProcess:nativeLinuxTaskProcessSchema.optional(),
  unlock:z.object({requestId:z.string().uuid(),deadline:z.number(),state:z.enum(['issued','consumed','completed','uncertain'])}).strict().optional(),
}).strict();
type Lease = z.infer<typeof leaseSchema>;
function localTaskProcessScope(caller:NativeCaller,executor:Executor){
  // The launcher already has authority to report a stop for its own scoped lease.
  // A header must not extend that authority to another host or runtime.
  return caller.threadId!==undefined&&caller.projectId!==null&&caller.hostId===executor.hostId&&!executor.execution&&!executor.unlock;
}
function sameProcess(a:NativeTaskProcess|undefined,b:NativeTaskProcess|undefined){
  if(!a||!b)return a===b;
  if(a.bootId!==b.bootId)return false;
  if('unit' in a){
    return 'unit' in b&&a.unit===b.unit&&a.controllerPid===b.controllerPid&&a.pidNamespace===b.pidNamespace;
  }
  return 'groupId' in b&&a.groupId===b.groupId;
}
function externalTaskScope(caller:NativeCaller,executor:Executor){
  // Operator-issued external clients have no BB thread and no host of their own.
  // Their launch claim is checked on the executor host, never trusted as sent.
  return caller.threadId===undefined&&caller.projectId!==null&&caller.hostId.startsWith('external_')&&!executor.execution&&!executor.unlock;
}
const unlockUnfinished=({unlock}:Pick<Lease,'unlock'>)=>unlock!==undefined&&unlock.state!=='completed';
const sameChat=(a:Pick<Lease,'caller'>,b:Pick<Lease,'caller'>)=>a.caller.threadId!==undefined&&a.caller.threadId===b.caller.threadId;
/** What the rules of a lane need to know about a lease. */
type Held=Pick<Lease,'kind'|'executor'|'caller'|'state'|'unlock'>;
/** Who holds the whole account against this lease. An unconfirmed task holds only its own place, unless its
 * unlock has not ended. Diagnostics and unlocks run alone, so for them any unconfirmed stop is in the way. */
function exclusiveHold(lease:Pick<Lease,'kind'|'executor'>,account:readonly Held[]):'uncertain'|'diagnostic'|undefined{
  const alone=lease.kind==='diagnostic'||lease.executor.unlock!==undefined;
  if(account.some(l=>l.state==='uncertain'&&(l.kind==='catalog'?lease.kind!=='task':alone||l.kind==='diagnostic'||unlockUnfinished(l))))return 'uncertain';
  return account.some(l=>l.kind==='diagnostic'&&l.state==='active')?'diagnostic':undefined;
}
/** Same value the launcher writes into its receipt: one hash of the executor identity. */
function poolScope(executor:Executor){
  return createHash('sha256').update(JSON.stringify([executor.hostId,executor.id,executor.accountId])).digest('hex');
}
/** `interrupted`: only a restart made the session unconfirmed. Its process is asked about before the term of its owner ends. */
function reconcileBinding(lease:Lease,now:number,interrupted=false):{binding:NativeTaskProcess;external:boolean}|undefined{
  if(lease.kind==='catalog')return lease.catalogProcess?{binding:lease.catalogProcess,external:false}:undefined;
  if(lease.kind!=='task'||(lease.deadline>now&&!interrupted)||unlockUnfinished(lease))return undefined;
  // The two bindings never substitute for each other: a stored thread binding
  // under an external caller stays unverifiable, as it always was.
  if(lease.externalTaskProcess)return externalTaskScope(lease.caller,lease.executor)?{binding:lease.externalTaskProcess,external:true}:undefined;
  return lease.taskProcess&&localTaskProcessScope(lease.caller,lease.executor)?{binding:lease.taskProcess,external:false}:undefined;
}

const MAX_LEASES=128;
/** A start does not wait longer for BB to name the model of its chat. */
const MODEL_READ_MS=1_000;
const eventSchema = z.object({at:z.number(),event:z.enum(['queued','active','uncertain','released','cancelled','attested-stopped']),executorId:id,accountId:id,hostId:id,projectId:id.nullable()});
const stateSchema = z.object({
  managed:z.boolean(), executors:z.array(nativeExecutorSchema).max(32),
  preferredExecutors:z.record(id,id).refine(value=>Object.keys(value).length<=32).default({}),
  accountRouting:z.record(id,nativeAccountRoutingSchema).refine(value=>Object.keys(value).length<=32).default({}),
  accountConcurrency:z.record(id,z.number().int().min(2).max(NATIVE_MAX_CONCURRENT_SESSIONS)).refine(value=>Object.keys(value).length<=32).optional(),
  leases:z.array(leaseSchema).max(MAX_LEASES), events:z.array(eventSchema).max(256),
}).strict();
type State = z.infer<typeof stateSchema>;
// 0.4.148 and earlier refuse the whole record above over one capacity larger than
// this, and then do not start. So the record never holds more: larger numbers and
// the priority reserve have a key of their own that those releases never read.
// After a rollback they run with 16 sessions and no reserve.
const PORTABLE_CAPACITY=16;
const slotsSchema=z.object({
  capacity:z.record(id,z.number().int().min(PORTABLE_CAPACITY+1).max(NATIVE_MAX_CONCURRENT_SESSIONS)),
  reserve:z.record(id,nativePriorityPolicySchema),
}).strict().refine(value=>[value.capacity,value.reserve].every(entries=>Object.keys(entries).length<=32));
const SLOTS_KEY='native-agy-slots-v1';
// Kept under its own key so an older Pooler never meets fields it cannot read.
// One stored value must stay far below the key-value store's size limit even
// with identifiers of the maximum length, or admission would stop on a full record.
export const EXTERNAL_RELEASES=256, EXTERNAL_AUDIT=96, EXTERNAL_BYTES=160*1024;
const externalAuditSchema=z.object({at:z.number(),
  event:z.enum(['claimed','released','lapsed','recovered','attested-stopped','release-replayed','kept']),
  leaseId:z.uuid(),executorId:id.optional(),accountId:id.optional(),hostId:id.optional(),projectId:id.nullable(),callerId:id,reason:nativeKeptReasonSchema.optional()}).strict();
export type NativeExternalAudit=z.infer<typeof externalAuditSchema>;
const externalStateSchema=z.object({
  releases:z.array(z.object({leaseId:z.uuid(),caller:callerSchema,at:z.number()}).strict()).max(EXTERNAL_RELEASES),
  audit:z.array(externalAuditSchema).max(EXTERNAL_AUDIT),
}).strict();
type ExternalState=z.infer<typeof externalStateSchema>;
const EXTERNAL_KEY='native-agy-external-v1';
const RETENTION_MS=14*86400000;
// Owner actions taken from a BB client. Its own key again: an earlier Pooler
// ignores it, and an unreadable record never stops the plugin.
// The byte limit matters more than the count: one caller edit can name 64
// identifiers of 80 characters, and the store refuses a value near 256 KiB.
export const NATIVE_MANAGEMENT_AUDIT=64, NATIVE_MANAGEMENT_AUDIT_BYTES=96*1024;
const managementAuditStateSchema=z.object({entries:z.array(nativeManagementAuditSchema).max(NATIVE_MANAGEMENT_AUDIT)}).strict();
/** The launcher shows the permit within seconds; one that waited longer lost its turn. */
const QUOTA_PERMIT_MS=60_000;
interface QuotaPermit {reading:string;accountId:string;hostId:string;until:number;sessionId?:string;unmarked?:boolean;}
const MANAGEMENT_AUDIT_KEY='native-agy-management-audit-v1';
// The last account of each thread, for the thread header only. Its own key like the
// records above; the entry count keeps it below the store's limit for one value.
export const NATIVE_THREAD_ACCOUNTS=512;
const threadAccountsSchema=z.object({entries:z.array(z.object({hostId:id,projectId:id,threadId:id,accountId:id,at:z.number()}).strict()).max(NATIVE_THREAD_ACCOUNTS)}).strict();
const THREAD_ACCOUNTS_KEY='native-agy-thread-accounts-v1';
/** A lease whose owner addressed it this recently is treated as running. The
 * same window follows a restart, when nothing is known about any owner yet. */
export const NATIVE_OWNER_QUIET_MS=2*30_000;
/** A host verdict that showed a running process stays in force this long,
 * whatever a later check answers: an unreachable host is not a stopped process. */
export const NATIVE_LIVE_VERDICT_HOLD_MS=5*60_000;
/** Host verdicts that positively show a running process. */
const LIVE_KEPT_REASONS:ReadonlySet<NativeKeptReason>=new Set(['controller-alive','unit-active','unit-substituted','cgroup-populated']);
// When the leases of a stopped Pooler ran out. Heartbeats renew a lease in memory only,
// so the lease record alone understates it. Its own key: an earlier release ignores it.
const CLOSING_KEY='native-agy-closing-v1';
const closingSchema=z.object({deadlines:z.record(z.uuid(),z.number()).refine(value=>Object.keys(value).length<=MAX_LEASES)}).strict();
// The stop that a start has already taken over: what it promised since then is not in that record. The
// record itself stays as it is, for an earlier release that BB may return to.
const CLOSING_USED_KEY='native-agy-closing-used-v1';
// Leases that were promised the long term. Heartbeats are not stored, so after a crash only this list tells.
const LONG_TERMS_KEY='native-agy-long-terms-v1';
const longTermsSchema=z.object({leases:z.array(z.string()).max(1000)});
const LINK_PAUSES_KEY='native-agy-link-pauses-v1';
// The caps have a key of their own: a release before them refuses unknown fields in the records above.
const CAPS_KEY='native-agy-caps-v1';
const capsSchema=z.object({caps:z.record(id,nativeAccountCapSchema.unwrap()).refine(value=>Object.keys(value).length<=32)}).strict();
// Where the history of a chat is. The official client keeps it in the private profile of one
// executor, so this decides where the chat can go on. One small record per thread: a shared list
// would have to forget old chats, and those would then lose their history without a word.
const THREAD_HOME_KEY='native-agy-thread-home:';
/** Pooler moved the chat, not the owner: why, and from which account. */
const autoMovedSchema=z.object({because:nativeMoveCauseSchema,from:id});
const threadHomeSchema=z.object({hostId:id,projectId:id,executorId:id.optional(),accountId:id,at:z.number().int().nonnegative(),
  /** The chat was moved here, and no session has started here yet. `from` still has the history. */
  moved:z.object({at:z.number().int().nonnegative(),from:z.object({executorId:id.optional(),accountId:id,at:z.number().int().nonnegative()}),auto:autoMovedSchema.optional()}).optional(),
  /** The history before this moment stayed with another account. */
  lost:z.object({reason:z.enum(['moved','account-removed']),at:z.number().int().nonnegative(),auto:autoMovedSchema.optional()}).optional(),
  /** The last move that Pooler made itself. */
  autoAt:z.number().int().nonnegative().optional()});
type ThreadHome=z.infer<typeof threadHomeSchema>;
/** A chat leaves a closed account only after this time: switching two accounts off and on for a moment must not cost it its memory. */
export const NATIVE_MOVE_DELAY_MS=10_000;
/** For a spent account Pooler moves the same chat at most this often. */
export const NATIVE_MOVE_COOLDOWN_MS=6*3_600_000;
/** After the unloading of a chat: how often its process is looked for, and when it is unloaded once more if it stays. */
const UNLOAD_LOOKS=10,UNLOAD_LOOK_MS=300,UNLOAD_AGAIN_MS=60_000;
/** An ordinary launch of a chat would be refused on its account. */
type Refusal=Omit<NonNullable<NativeThreadAccount['refused']>,'at'|'reason'>&{reason:'reserve-only'|'exhausted'|'schedule'};
interface Stuck extends Pick<NativeAutoMove,'group'|'otherFree'> {because:NativeMoveCause;at?:number;opensAt:number|null}
// A launcher that holds no slot between prompts asks again for each one. Its process is the same,
// and a running process is not a new start. Memory plus one record at shutdown, like the deadlines.
const RESTING_KEY='native-agy-resting-v1';
const restingSchema=z.object({processes:z.array(z.object({threadId:id,executorId:id,process:nativeCatalogProcessSchema}).strict()).max(MAX_LEASES)}).strict();
/** A chosen account counts as taken for this long, until the lease of the same thread shows up. */
const PLAN_MS=45_000;
/** A chat that BB let through may ask for its session this long, also when a pause has begun meanwhile. */
const PASSED_MS=10*60_000;
/** After this time its launcher has asked or given up. */
const STARTING_MS=2*60_000;
/** A message that waits for a slot after a pause is asked about every few seconds. One not seen for longer is gone. */
const HELD_SEEN_MS=15_000;
/** The question whether idle sessions can make room is asked at most this often per account. */
export const NATIVE_IDLE_SEARCH_MS=5_000;
const IDLE_CHECK_MS=1_500;
/** What BB says about the turn of one thread. `since` only orders the candidates. */
/** `failed`: the last turn ended with an error and none is running. */
/** `held`: no turn runs, only messages wait in the queue of BB. */
/** `running`: BB says that a turn runs or starts. Without any of these nobody knows. */
export interface NativeTurnState {finished:boolean;failed?:boolean;held?:boolean;running?:boolean;since:number}
/** A chat that has begun: its account, whether that account is closed to it, and where it could go. */
/** What a launcher is told before it asks for a place. Both come from one look: it refuses a pair that does not match. */
export interface NativeLaunch {executorId:string;accountId:string}
const launchOf=({id:executorId,accountId}:{id:string;accountId:string}):NativeLaunch=>({executorId,accountId});
export interface NativeHomeChat {threadId:string;accountId:string;closed:boolean;accounts:NativeThreadChoices['accounts'];autoMove?:NativeAutoMove}
/** Stands for every project no executor names. Not a valid project identifier. */
const ANY_PROJECT='*';
type DistributiveOmit<T,K extends PropertyKey>=T extends unknown?Omit<T,K>:never;
interface Storage {get<T>(key:string):Promise<T|null|undefined>;set(key:string,value:unknown):Promise<void>;list?(prefix:string):Promise<string[]>}
const KEY='native-agy-sessions-v1';
export const NATIVE_LEASE_MS=30_000;
/**
 * Term of a running session on a machine that Guard confirmed as direct, for a launcher that asks
 * for it. It only lets the session outlast a silent server: every refusal still ends it at once.
 */
export const NATIVE_LONG_LEASE_MS=90_000;
/**
 * A launcher that lost the connection may suspend its session for so long instead of ending it: nothing
 * runs and nothing is sent meanwhile. The term itself does not grow. The lease becomes unconfirmed when
 * it ends, keeps its place, and only a poll that Guard admits afresh makes it active again.
 */
export const NATIVE_LINK_PAUSE_MS=180_000;
/** The launcher counts from its last confirmed poll or later, the server from the reply to it. */
const LINK_PAUSE_GRACE_MS=15_000;
// One heartbeat must stop waiting before the next 5 s poll. Charge time
// already spent authenticating and decoding the request to the same budget.
export const NATIVE_REQUEST_MS=4500;
export const NATIVE_POLL_MS=8000;
type NativeDeadline={signal:AbortSignal;deadline:number;check:()=>void};
/** `renews`: the poll of a task session that runs, not one that waits or comes back after a restart. */
type PollBudget=NativeDeadline&{active:boolean;renews?:boolean;
  /** The launcher can hold the long term; set by it. `direct`: its machine is confirmed as direct; set by `admit`. */
  longLease?:boolean;direct?:boolean;
  onCheck?:(checkId:string)=>void;recheckPolicy?:()=>void;undo?:()=>void};

async function withNativeDeadline<T>(deadline:number,caller:AbortSignal|undefined,
  timeout:()=>Error,work:(budget:NativeDeadline)=>Promise<T>){
  const controller=new AbortController();
  // The caller may be the plugin itself, whose signal outlives every check.
  const unfollow=followSignals(controller,[caller]);
  const {signal}=controller;
  const check=()=>{
    if(performance.now()>=deadline)controller.abort();
    if(signal.aborted)throw timeout();
  };
  try{check();}catch(error){unfollow();throw error;}
  let stop!:()=>void;
  const stopped=new Promise<never>((_,reject)=>{stop=()=>reject(timeout());});
  signal.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(()=>controller.abort(),Math.ceil(deadline-performance.now()));
  try {
    const result=await Promise.race([stopped,work({signal,deadline,check})]);
    check();
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort',stop);
    unfollow();
  }
}

const nativeRequestIdSchema=z.uuid();
const NATIVE_ACTIONS=new Set(['acquire','poll','release','unlock-start','unlock-cancel']);
export const nativeRequestSchema=z.discriminatedUnion('action',[
  z.object({action:z.literal('acquire'),executorId:id,sessionId:z.string().uuid(),kind:nativeLeaseKindSchema.default('task'),catalogProcess:nativeCatalogProcessSchema.optional()}).strict(),
  z.object({action:z.literal('poll'),leaseId:z.string().uuid()}).strict(),
  z.object({action:z.literal('unlock-start'),leaseId:z.string().uuid()}).strict(),
  z.object({action:z.literal('unlock-cancel'),leaseId:z.string().uuid()}).strict(),
  z.object({action:z.literal('release'),leaseId:z.string().uuid(),stopped:z.literal(true).optional(),completed:z.literal(true).optional()}).strict()
    .refine(value=>(value.stopped===true)!==(value.completed===true)),
]);
/** The common calls take any integer. The saved registry does not, and one it cannot read stops the next start. */
function nativePriority(value:number){
  const parsed=nativeAccountRoutingSchema.shape.priority.safeParse(value);
  if(!parsed.success)throw new Error('Приоритет аккаунта Antigravity — целое число от -10000 до 10000.');
  return parsed.data;
}
export class NativeSessionError extends Error {constructor(readonly status:number,readonly code:string,readonly detail?:NativeRejectionDetail){super(code);}}

/** Bounded queue view for admission diagnostics: fixed enum and integers only. */
export interface NativeAdmissionView {reason:NativeWaitReason;active:number;capacity:number;uncertain:number;diagnostic:number;
  /** Only with the reason `paused`: when the pause of the machine ends by itself. */
  pausedUntil?:number;}
export interface NativeRejectionDetail {opensAt?:number|null;durationMs?:number;sessionId?:string;admission?:NativeAdmissionView;guard?:'timeout'|'invalid_decision'|'rpc_failed';guardDecision?:NativeGuardDenial;}
export interface NativeHttpRejection {opensAt?:number;status:number;code:string;durationMs?:number;action:string|null;hostId:string|null;requestId?:string;checkId?:string;sessionId?:string;admission?:NativeAdmissionView;guard?:'timeout'|'invalid_decision'|'rpc_failed';guardDecision?:NativeGuardDenial;}

/** Admission for official processes, not an OAuth or model proxy.
 * Expiry never frees an active slot: a disconnected process could still run.
 * Release requires termination evidence from the caller, the assigned host, or an operator.
 */
export class NativeSessions {
  private state:State={managed:false,executors:[],leases:[],events:[],preferredExecutors:{},accountRouting:{}};
  private diagnostics=new Map<string,{input:NativeProbeInput;caller:NativeCaller;deadline:number;reservationId:string;sessionId?:string;finished?:boolean}>();
  private tail:Promise<unknown>=Promise.resolve();
  private failed=false;
  private reconcileClosed=false;
  private persistedBlockers=0;
  private writePending=false;
  private guardWaiting=new Set<string>();
  private pollingLeases=new Map<string,Set<AbortController>>();
  private unlockJobs=new Map<string,{abort:AbortController;done:Promise<void>}>();
  private external:ExternalState={releases:[],audit:[]};
  private externalDirty=false;
  private kept=new Map<string,NativeKeptReason>();
  /** When the owner of a lease last addressed it. Memory only: a sign of life, never authority. */
  private contact=new Map<string,number>();
  private liveVerdict=new Map<string,{signal:NativeLiveSignal;at:number}>();
  /** Host checks in flight per lease: their answer may still show a running process. */
  private checking=new Map<string,number>();
  private startedAt=Number.NEGATIVE_INFINITY;
  /** Leases that only the restart of Pooler made uncertain. The next poll of the owner
   * within the deadline proves that the process runs, and the lease is active again. */
  private interrupted=new Set<string>();
  /** Leases whose launcher was told that it may suspend the session. Stored before it is told. */
  private linkPauses=new Set<string>();
  /** What became of them, for the log and the diagnostics only. */
  private pauseOutcomes=new NativePauseOutcomes(()=>this.now(),NATIVE_LEASE_MS,NATIVE_LINK_PAUSE_MS,entry=>this.onLinkPauseEnded(entry));
  /** Set by the server. Bounded metadata only. */
  onLinkPauseEnded:(entry:PauseEntry)=>void=()=>{};
  /** Set when this version starts to stop: what it cannot finish is worth repeating. */
  stopping=false;
  private managementAudit:NativeManagementAudit[]=[];
  private managementAuditDirty=false;
  private threadAccounts:z.infer<typeof threadAccountsSchema>['entries']=[];
  private threadAccountsDirty=false;
  /** Leases whose account is already in the list above. */
  private remembered=new Set<string>();
  private reserve=new Map<string,NativePriorityPolicy>();
  private caps=new Map<string,ProgressiveCap>();
  private storedCaps=JSON.stringify({caps:{}});
  private settings=new Map<string,NativeSettings>();
  private storedSettings=JSON.stringify({accounts:{}});
  private usage=new Map<string,NativeUsage>();
  private usageDirty=false;
  /** Homes that are not stored yet; asked before the store. */
  private unsavedHomes=new Map<string,ThreadHome>();
  private resting=new Map<string,{executorId:string;process:NativeTaskProcess}>();
  /** When the last confirmed term of a chat's former session ended. */
  private lastTerms=new Map<string,number>();
  /** Accounts chosen for threads whose launcher has not asked yet: two starts must not share the last slot. */
  private plans=new Map<string,{threadId:string;executorId:string;accountId:string;until:number}>();
  private refusals=new Map<string,NonNullable<NativeThreadAccount['refused']>&{accountId:string}>();
  private longTerms=new Set<string>();
  /** Chats that asked for a start lately, and the account that has their history. */
  private begunOn=new Map<string,string>();
  /** The group of models each waiting session asked for. In memory only: after a restart its next poll finds it
   * again, from BB or from the header that a client without a chat sends with every request. */
  private leaseGroups=new Map<string,NativeModelGroup|null>();
  /** The model of the last message that BB asked about, for the moment before BB has recorded its turn. */
  private sentModels=new Map<string,string>();
  /** Chats whose group could not be told, so that each is reported once. */
  private groupless=new Set<string>();
  /** Set by the server: the model BB starts the current or next turn of this chat with. */
  readModel:(threadId:string,signal:AbortSignal)=>Promise<string|null>=async()=>null;
  /** Once per chat: neither group could be told, so both count. */
  onModelUnknown:(event:{threadId:string;model:string|null})=>void=()=>{};
  /** Can the launcher of this lease stop on `stopIfIdle`? As of its last poll; absent before the first one. */
  private stoppable=new Map<string,boolean>();
  /** Leases on an account that the owner moved their chat away from. */
  private leaving=new Set<string>();
  /** Idle leases chosen to make room. `asked`: the launcher has been told. */
  private yielding=new Map<string,{asked:boolean}>();
  private idleSearch=new Map<string,number>();
  /** What the queue for places leaves behind, for the log and the diagnostics only. */
  private queueTrace:NativeQueueTrace;
  private holderLooks=new Map<string,{at:number;turns:Promise<Map<string,NativeTurnState>>}>();
  /** A waiting session has gone without a place. Set by the server. Bounded metadata only. */
  onQueueLeft:(entry:NativeQueueRecord&{threadId:string|null})=>void=()=>{};
  /** Set by the server: the record above cannot be written. */
  onQueueTraceUnstored:()=>void=()=>{};
  /** The machine of the pool server. Only there an account can use an exit of the pool. */
  poolHost:string|null=null;
  /** Set by the server. Without it no session is ever asked to make room. */
  turnState:(scope:NativeThreadScope,signal:AbortSignal)=>Promise<NativeTurnState>=async()=>({finished:false,since:0});
  /** An idle session has been asked to stop, for a waiting one or because its chat was moved. Bounded metadata only. */
  onIdleStopAsked:(entry:{accountId:string;threadId:string;reason:'waiting'|'moved'|'closed'|'paused'})=>void=()=>{};
  /** Has a process that holds no slot between prompts ended? Set by the server; without an answer it counts as running. */
  processStopped:(hostId:string,process:NativeTaskProcess)=>Promise<boolean>=async()=>false;
  /** Set before initialize(). Accounts run without a cap until the owner sets it again. */
  onCapsUnreadable:()=>void=()=>{};
  /** Set before initialize(). Accounts run without a personal rule, limits and schedule until the owner sets them again. */
  onSettingsUnreadable:()=>void=()=>{};
  /** The separate slot record as last read or stored; it is written only when it changes. */
  private storedSlots=JSON.stringify({capacity:{},reserve:{}});
  /** The next write drops an account. Its slot record goes last, so a failed write cannot leave half an account. */
  private slotsLast=false;
  /** Removes what other stores keep about an account that has just left the registry. Set by the server. */
  onAccountRemoved:(accountId:string)=>Promise<void>=async()=>{};
  /** Set before initialize(). Accounts run with at most 16 sessions and no reserve until the owner sets them again. */
  onSlotsUnreadable:()=>void=()=>{};
  /** A chat asked to start on an account that is no longer its own, so BB repeats an old launch. */
  onStaleLaunch:(threadId:string)=>void=()=>{};
  /** May Pooler move a begun chat itself? Set by the server. */
  autoMoves:()=>boolean=()=>false;
  /** Unloads an idle chat in BB, which ends its process. False when an answer runs or BB has not done it. Set by the server. */
  unload:(threadId:string)=>Promise<boolean>=async()=>false;
  /** Chats whose process stayed open all the same, and until when that is not tried again. */
  private stubborn=new Map<string,number>();
  /** When the access to an account last changed; the start of this version for all others. */
  private accessChangedAt=new Map<string,number>();
  /** Who may use these accounts has changed. Set by the server. */
  onAccessChanged:(accountIds:string[])=>void=()=>{};
  private access=new Map<string,string>();
  /** Chats that were moved and have not started on the new account yet, and by whom or why. Their launch reads it at once. */
  private movedChats=new Map<string,'owner'|NativeMoveCause>();
  private pauses:NativePauses;
  /** Chats that BB has just let through, and when. A pause that begins now does not refuse them. */
  private passed=new Map<string,{at:number;hostId:string}>();
  /** Chats that a pause holds or that wait for a free slot after it, and those that came after them. `sentAt`: when their message was sent. */
  private heldForRoom=new Map<string,{executor:Executor;sentAt:number;seen:number}>();
  /** The machine of these accounts takes sessions again. Set by the server. */
  onPauseEnded:(accountIds:string[])=>void=()=>{};
  /** Set before initialize(). What the record held is forgotten: no machine is paused. */
  onPausesUnreadable:()=>void=()=>{};
  /** Bounded metadata of a successful owner action. No credential is ever part of it. */
  onManagementAudit:(entry:NativeManagementAudit)=>void=()=>{};
  /** The action is stored and reported; only its copy in the trail is waiting for the next write. */
  onManagementAuditUnstored:()=>void=()=>{};
  /** Set by the server. Without a host verifier every external lease is kept. */
  verifyExternalTask:NativeExternalTaskVerifier=async()=>{throw new Error('native-external-verifier-unavailable');};
  /** Bounded metadata only: no credentials, units, PIDs or boot identifiers. */
  onExternalAudit:(entry:NativeExternalAudit)=>void=()=>{};
  constructor(private storage:Storage,private now=Date.now,private admit: (hostId:string,caller:NativeCaller,budget?:PollBudget)=>Promise<void>=async()=>{},
    private validateExecution:(executor:Executor)=>void=executor=>{if(executor.execution)throw new NativeSessionError(503,'native-execution-unprepared');},
    private launchUnlock:(requestId:string,signal:AbortSignal)=>Promise<void>=async()=>{throw new NativeSessionError(503,'native-unlock-unavailable');},
    private onChange:()=>void=()=>{}){
    this.pauses=new NativePauses(storage,now);
    this.queueTrace=new NativeQueueTrace(storage,now);
    this.queueTrace.onUnstored=()=>this.onQueueTraceUnstored();
    this.pauses.onUnreadable=()=>this.onPausesUnreadable();
    this.pauses.onEnded=hostIds=>{
      this.onChange();
      this.onPauseEnded([...new Set(this.state.executors.filter(e=>hostIds.includes(e.hostId)).map(e=>e.accountId))]);
    };
  }
  async initialize(){
    const stored=await this.storage.get(KEY);
    this.state=stored==null?this.state:stateSchema.parse(stored);
    this.adoptSlots(await this.storage.get(SLOTS_KEY));
    const caps=await this.storage.get(CAPS_KEY),parsedCaps=capsSchema.safeParse(caps);
    if(parsedCaps.success){this.caps=new Map(Object.entries(parsedCaps.data.caps));this.storedCaps=JSON.stringify(parsedCaps.data);}
    else if(caps!=null)try{this.onCapsUnreadable();}catch{/* Diagnostics cannot stop admission. */}
    const settings=await this.storage.get(NATIVE_SETTINGS_KEY),parsedSettings=nativeSettingsRecordSchema.safeParse(settings);
    if(parsedSettings.success){this.settings=new Map(Object.entries(parsedSettings.data.accounts));this.storedSettings=JSON.stringify(parsedSettings.data);}
    else if(settings!=null)try{this.onSettingsUnreadable();}catch{/* Diagnostics cannot stop admission. */}
    const usage=nativeUsageRecordSchema.safeParse(await this.storage.get(NATIVE_USAGE_KEY));
    if(usage.success)this.usage=new Map(Object.entries(usage.data.accounts));
    const resting=restingSchema.safeParse(await this.storage.get(RESTING_KEY));
    if(resting.success)for(const {threadId,...entry} of resting.data.processes)this.resting.set(threadId,entry);
    // Acknowledgement memory is an addition: without it a repeated release gets
    // the earlier refusal, so an unreadable record is dropped, not fatal.
    const external=externalStateSchema.safeParse(await this.storage.get(EXTERNAL_KEY));
    if(external.success)this.external=external.data;
    const audit=managementAuditStateSchema.safeParse(await this.storage.get(MANAGEMENT_AUDIT_KEY));
    if(audit.success)this.managementAudit=audit.data.entries;
    const threads=threadAccountsSchema.safeParse(await this.storage.get(THREAD_ACCOUNTS_KEY));
    if(threads.success)this.threadAccounts=threads.data.entries;
    // An earlier release kept only the start of the last session of each chat.
    for(const {accountId,hostId,at} of this.threadAccounts)if(at>(this.usage.get(accountId)?.at??-1))this.usage.set(accountId,{at,hostId});
    this.startedAt=this.now();
    await this.queueTrace.open();
    for(const lease of this.state.leases)if(lease.state==='queued'&&lease.kind==='task')this.queueTrace.waitsOn(lease.id,lease.executor.accountId);
    // A plugin restart does not establish termination of remote children, nor that they still run.
    const stop=closingSchema.safeParse(await this.storage.get(CLOSING_KEY)).data;
    const used=closingSchema.safeParse(await this.storage.get(CLOSING_USED_KEY)).data;
    const closing=stop&&!isDeepStrictEqual(stop,used)?stop:undefined;
    const longTerms=longTermsSchema.safeParse(await this.storage.get(LONG_TERMS_KEY));
    if(longTerms.success)this.longTerms=new Set(longTerms.data.leases);
    const linkPauses=longTermsSchema.safeParse(await this.storage.get(LINK_PAUSES_KEY));
    if(linkPauses.success)this.linkPauses=new Set(linkPauses.data.leases);
    for(const lease of this.state.leases){
      if(lease.state!=='active')continue;
      this.uncertain(lease);
      // The probe reservation and the unlock job ended with the previous process.
      if(lease.kind==='diagnostic'||(lease.unlock&&lease.unlock.state!=='completed'))continue;
      const deadline=closing?.deadlines[lease.id];
      // A later deadline in the record means a renewal after that stop. Without a word from
      // the previous process (a crash or an earlier release) the owner gets one full term.
      lease.deadline=deadline!==undefined&&deadline>=lease.deadline?deadline:
        this.startedAt+(this.longTerms.has(lease.id)?NATIVE_LONG_LEASE_MS:NATIVE_LEASE_MS);
      this.interrupted.add(lease.id);
      const {hostId,projectId,threadId}=lease.caller;
      if(threadId!==undefined&&projectId!==null&&
        this.leftBehind(await this.storedHome({hostId,projectId,threadId}).catch(()=>undefined),lease.executor.accountId))this.leaving.add(lease.id);
    }
    this.sweep();
    // A waiting lease that lapsed while the plugin was down is remembered first.
    if(this.externalDirty){await this.storage.set(EXTERNAL_KEY,structuredClone(this.external));this.externalDirty=false;}
    await this.storeSlots();await this.storeCaps();await this.storeSettings();
    await this.storage.set(KEY,this.storedState());
    // Before the first reply. A crash between the two writes only repeats this start.
    if(closing&&Object.keys(closing.deadlines).length)await this.storage.set(CLOSING_USED_KEY,closing);
    this.persistedBlockers=this.countBlockers();
    // Sessions admitted by a release without this list are remembered as of their request.
    await this.rememberThreads();
    this.access=this.accessNow();
    await this.restoreMoves();
    await this.pauses.open();
  }
  /** Nothing new starts on the accounts of this machine for a while; what runs is finished. The accounts stay as they are. */
  async pauseMachine(hostId:string,minutes:number):Promise<NativePauseView>{
    return this.changePause(hostId,()=>this.pauses.start(hostId,minutes*60_000));
  }
  async resumeMachine(hostId:string):Promise<NativePauseView|null>{
    return this.changePause(hostId,()=>this.pauses.end(hostId)).catch(error=>{
      if(error instanceof NativeSessionError&&error.code==='native-not-paused')return null;
      throw error;
    });
  }
  private changePause(hostId:string,change:()=>Promise<unknown>):Promise<NativePauseView>{
    // In the lane: no session is admitted between the answer and the moment it speaks of.
    return this.enqueue(async()=>{
      if(!this.state.executors.some(e=>e.hostId===hostId))throw new NativeSessionError(404,'native-host-not-found');
      const before=this.pauses.active(hostId);
      try{await change();}catch{throw new NativeSessionError(503,'native-storage-unavailable');}
      const pause=this.pauses.active(hostId)??(before&&this.pauses.ended(hostId));
      if(!pause)throw new NativeSessionError(409,'native-not-paused');
      this.onChange();
      return this.pauseView({hostId,...pause});
    });
  }
  pausedMachines():NativePauseView[]{return this.pauses.current().map(pause=>this.pauseView(pause));}
  private pauseView({hostId,startedAt,until}:{hostId:string;startedAt:number;until:number}):NativePauseView{
    const now=this.now(),open=this.state.leases.filter(l=>l.executor.hostId===hostId&&l.kind==='task'),going=open.filter(l=>l.state!=='queued');
    // BB has let these chats through, and their launchers have not asked yet.
    const starting=[...this.passed].filter(([threadId,entry])=>entry.hostId===hostId&&entry.at+STARTING_MS>now&&!open.some(l=>l.caller.threadId===threadId)).length;
    return {hostId,startedAt,until,running:going.length,starting:starting+open.filter(l=>l.state==='queued'&&l.deadline>now&&!this.pausedLease(l)).length};
  }
  private paused({hostId}:Pick<Executor,'hostId'>){return this.pauses.active(hostId)!==null;}
  private passes(threadId:string|undefined){return threadId!==undefined&&(this.passed.get(threadId)?.at??-Infinity)+PASSED_MS>this.now();}
  /** A session without a chat in BB, asked for during a pause: BB cannot hold it back, so it waits here. */
  private pausedLease({kind,state,caller,executor,createdAt}:Pick<Lease,'kind'|'state'|'caller'|'executor'|'createdAt'>){
    const pause=kind==='task'&&state==='queued'&&caller.threadId===undefined?this.pauses.active(executor.hostId):null;
    return pause!==null&&createdAt>=pause.startedAt;
  }
  /** When a pause refused the last start of this chat. Only a message that went out past the queue of BB meets that. */
  refusedByPause(threadId:string){return this.pauses.refusedAt(threadId);}
  /** BB asks about a held message every few seconds, but during a pause only at its end. */
  private stillHeld({executor:{hostId},seen}:{executor:Executor;seen:number}){
    return Math.max(seen,this.pauses.ended(hostId)?.until??0)+HELD_SEEN_MS>this.now();
  }
  /** Must a message wait for the end of a pause, or for a free slot after one? Null: the pause does not concern it.
   * What a pause has held starts one after another, or the launchers would wait for a slot longer than they can. */
  async pauseHold(scope:NativeThreadScope,sentAt:number):Promise<{until:number}|{room:true}|null>{
    if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
    const {threadId}=scope,now=this.now();
    const goes=()=>{
      this.heldForRoom.delete(threadId);
      this.passed.delete(threadId);
      if(this.passed.size>=4*MAX_LEASES)this.passed.delete(this.passed.keys().next().value!);
      this.passed.set(threadId,{at:now,hostId:scope.hostId});
      return null;
    };
    if(!this.state.executors.some(e=>this.pauses.active(e.hostId)||this.pauses.ended(e.hostId))){this.heldForRoom.clear();return goes();}
    const [home,caller]=await Promise.all([this.threadHome(scope),this.asking(scope)]);
    const permitted=this.state.executors.filter(e=>this.allowed(e,scope)),own=home&&this.homeExecutor(home,scope);
    // An account that the owner has switched off answers for itself, unless the chat would move on to a paused one.
    const possible=!own?permitted:this.allowed(own,scope)?[own]:this.autoMoves()?permitted:[];
    if(possible.length&&possible.every(e=>this.paused(e))){
      this.passed.delete(threadId);this.heldForRoom.delete(threadId);
      // Whoever comes between the end and the moment BB asks for this message again has to stand behind it.
      const executor=own??this.choose(possible,caller);
      if(executor)this.heldForRoom.set(threadId,{executor,sentAt,seen:now});
      return {until:Math.min(...possible.map(e=>this.pauses.active(e.hostId)!.until))};
    }
    if(own&&!this.allowed(own,scope)){this.heldForRoom.delete(threadId);return null;}
    const executor=own??this.choose(permitted.filter(e=>!this.paused(e)),caller);
    // Without an account the launch is refused as ever: nothing is about to start.
    if(!executor){this.heldForRoom.delete(threadId);return null;}
    // A session that is open already answers, and a spent quota has rules of its own.
    if(this.threadLeases(scope).some(l=>l.executor.id===executor.id)||this.launchRefusal(executor,caller,own!==undefined))return goes();
    const {accountId}=executor,held=sentAt<(this.pauses.ended(executor.hostId)?.until??-Infinity);
    const earlier=[...this.heldForRoom].some(([other,entry])=>other!==threadId&&entry.executor.accountId===accountId&&
      this.stillHeld(entry)&&entry.sentAt<sentAt);
    if(!held&&!earlier&&!this.heldForRoom.has(threadId))return goes();
    if(this.hasRoom(executor,caller)&&(!earlier||this.isPriority({kind:'task',executor,caller}))){
      if(this.plans.size<MAX_LEASES)this.plans.set(planKey(caller),{threadId,executorId:executor.id,accountId,until:now+PLAN_MS});
      return goes();
    }
    // Later messages wait behind the held ones, until nobody waits any more.
    this.heldForRoom.set(threadId,{executor,sentAt,seen:now});
    this.passed.delete(threadId);
    this.searchIdle(accountId);
    return {room:true};
  }
  /** A message can go out past the pool ("Send now"), so nobody may ask about the chat before its launch. */
  private async restoreMoves(){
    try{
      const keys=await this.storage.list?.(THREAD_HOME_KEY)??[];
      await Promise.all(keys.map(async key=>{
        const home=threadHomeSchema.safeParse(await this.storage.get(key)).data;
        if(home?.moved&&this.registered(home.accountId))this.noteMove(key.slice(THREAD_HOME_KEY.length),home);
      }));
    }catch{/* The next message through the pool finds it out. */}
  }
  /** What decides which chats an account takes, by account. */
  private accessNow(){
    const byAccount=new Map<string,unknown[]>();
    for(const {id,accountId,enabled,projectIds,projects,callerIds} of this.state.executors)
      byAccount.set(accountId,[...byAccount.get(accountId)??[this.state.managed,this.draining(accountId).drainAllProjects],[id,enabled,projectIds,projects,callerIds]]);
    return new Map([...byAccount].map(([accountId,rules])=>[accountId,JSON.stringify(rules)]));
  }
  private reportAccess(){
    const before=this.access;
    this.access=this.accessNow();
    const changed=[...this.access].filter(([accountId,rules])=>before.get(accountId)!==rules).map(([accountId])=>accountId);
    for(const accountId of changed)this.accessChangedAt.set(accountId,this.now());
    if(changed.length)try{this.onAccessChanged(changed);}catch{/* The chats wait for their next look. */}
  }
  private async rememberThreads(at?:number){
    const admitted=this.state.leases.filter(l=>l.kind==='task'&&l.state!=='queued');
    for(const {id:leaseId,createdAt,caller:{hostId,projectId,threadId},executor:{id:executorId,accountId}} of admitted){
      if(this.remembered.has(leaseId)||projectId===null||threadId===undefined)continue;
      this.refusals.delete(threadId);this.plans.delete(planKey({hostId,projectId,threadId}));
      const scope={hostId,projectId,threadId},entry={...scope,accountId,at:at??createdAt};
      const prior=await this.storedHome(scope).catch(()=>undefined);
      // A session older than the owner's move, or than the last start elsewhere, does not take the chat back.
      if(!prior||prior.accountId===accountId||!this.registered(prior.accountId)||createdAt>(prior.moved?.at??prior.at)||(at!==undefined&&!prior.moved)){
        const lost=prior?.accountId===accountId?prior.moved?{reason:'moved' as const,at:createdAt,...(prior.moved.auto?{auto:prior.moved.auto}:{})}:prior.lost:
          prior&&!this.registered(prior.accountId)?{reason:'account-removed' as const,at:createdAt}:undefined;
        const home:ThreadHome={hostId,projectId,executorId,accountId,at:createdAt,...(lost?{lost}:{}),...(prior?.autoAt===undefined?{}:{autoAt:prior.autoAt})};
        this.movedChats.delete(threadId);
        // At the start most of them are stored already.
        if(JSON.stringify(home)!==JSON.stringify(prior))this.unsavedHomes.set(threadId,home);
      }
      const known=this.lastAccount(scope);
      if(known&&known.at>=entry.at)continue;
      const entries=[...this.threadAccounts.filter(e=>e!==known),entry],oldest=entries.slice(0,-NATIVE_THREAD_ACCOUNTS);
      this.threadAccounts=entries.slice(-NATIVE_THREAD_ACCOUNTS);
      // A chat known only from the list of an earlier release keeps its place when the list forgets it.
      await this.keepHomes(oldest);
      this.threadAccountsDirty=true;
    }
    this.remembered=new Set(admitted.map(l=>l.id));
    // An account that left the registry is no longer anyone's last account.
    const kept=this.threadAccounts.filter(entry=>this.state.executors.some(e=>e.accountId===entry.accountId));
    if(kept.length!==this.threadAccounts.length){
      // Its chats can still be told why they go on without their history.
      await this.keepHomes(this.threadAccounts.filter(entry=>!kept.includes(entry)));
      this.threadAccounts=kept;this.threadAccountsDirty=true;
    }
    // Kept in memory and repeated with the next write: the chat has begun, whatever the store says.
    for(const [threadId,home] of [...this.unsavedHomes]){
      try{await this.storage.set(THREAD_HOME_KEY+threadId,home);}catch{break;}
      if(this.unsavedHomes.get(threadId)===home)this.unsavedHomes.delete(threadId);
    }
    if(this.usageDirty){
      this.usageDirty=false;
      try{await this.storage.set(NATIVE_USAGE_KEY,{accounts:Object.fromEntries(this.usage)});}catch{/* Display only; the next session writes it again. */}
    }
    if(!this.threadAccountsDirty)return;
    // Display only: a failed write is retried with the next one and never affects a lease.
    try{await this.storage.set(THREAD_ACCOUNTS_KEY,{entries:structuredClone(this.threadAccounts)});this.threadAccountsDirty=false;}
    catch{/* Kept in memory. */}
  }
  private lastAccount({hostId,projectId,threadId}:NativeThreadScope){
    return this.threadAccounts.find(e=>e.hostId===hostId&&e.projectId===projectId&&e.threadId===threadId);
  }
  /** For chats known only from the list, before the list forgets them. */
  private async keepHomes(entries:z.infer<typeof threadAccountsSchema>['entries']){
    for(const {threadId,...home} of entries){
      const stored=await Promise.resolve(this.storage.get(THREAD_HOME_KEY+threadId)).catch(()=>null);
      if(stored==null&&!this.unsavedHomes.has(threadId))this.unsavedHomes.set(threadId,home);
    }
  }
  private registered(accountId:string){return this.state.executors.some(e=>e.accountId===accountId);}
  /** Where this chat has its history, also if that account has been removed since. */
  private async storedHome({hostId,projectId,threadId}:NativeThreadScope):Promise<ThreadHome|undefined>{
    let home:ThreadHome|undefined=this.unsavedHomes.get(threadId);
    if(!home){
      const stored=threadHomeSchema.safeParse(await this.storage.get(THREAD_HOME_KEY+threadId));
      // Releases before this record kept only the account, and only of the latest threads.
      home=stored.success?stored.data:this.lastAccount({hostId,projectId,threadId});
    }
    return home?.hostId===hostId&&home.projectId===projectId?home:undefined;
  }
  /** The profile that holds the history of this chat, or the one the owner moved it to; undefined
   * for a chat that has not begun and for one whose account was removed. */
  private async threadHome({hostId,projectId,threadId}:NativeCaller):Promise<ThreadHome|undefined>{
    if(threadId===undefined||projectId===null)return undefined;
    const home=await this.storedHome({hostId,projectId,threadId});
    return home&&this.registered(home.accountId)?home:undefined;
  }
  /** What the owner can choose from for one chat. Reads only. */
  async threadChoices(scope:NativeThreadScope):Promise<NativeThreadChoices>{
    await this.settleResting(scope);
    const [home,asking]=await Promise.all([this.threadHome(scope),this.asking(scope)]);
    return this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      const closed=home&&this.closedReason(scope,home);
      return {currentAccountId:home?.accountId??null,...(closed?{closed}:{}),accounts:this.accountsFor(asking,home)};
    });
  }
  private accountsFor(scope:NativeThreadScope&Asking,home:ThreadHome|undefined):NativeThreadChoices['accounts']{
      const permitted=this.state.executors.filter(e=>this.allowed(e,scope));
      return [...new Set(permitted.map(e=>e.accountId))].map(accountId=>{
        const executor=permitted.find(e=>e.accountId===accountId)!,{label,role}=this.routing(executor) as {label?:string;role:'primary'|'reserve'};
        const name=label??executor.label,found=home&&home.accountId!==accountId?this.moveBlocked(scope,accountId):null;
        // The move unloads such a process first.
        const blocked=found==='launcher'&&scope.idle?null:found;
        return {accountId,...(name?{label:name}:{}),role:projectRole({projects:executor.projects,role},scope.projectId),admission:this.accountAdmission(executor,{projectId:scope.projectId,begun:home!==undefined},scope.group),
          ...(blocked?{blocked}:{}),...(home?.moved?.from.accountId===accountId?{keepsHistory:true as const}:{})};
      });
  }
  /** The next launch of this chat would be refused, because the account with its history is closed to it. */
  private homeClosed(scope:NativeThreadScope,home:ThreadHome){return !this.allowed(this.homeExecutor(home,scope),scope);}
  private closedReason(scope:NativeThreadScope,home:ThreadHome):NativeThreadChoices['closed']{
    return !this.homeClosed(scope,home)?undefined:this.state.executors.some(e=>e.accountId===home.accountId&&e.enabled)?'denied':'off';
  }
  /** Where this chat goes on, read at once: a message waits for the answer. Null for a chat without an account. */
  async chatHome(scope:NativeThreadScope):Promise<{accountId:string;closed:boolean;autoMove?:NativeAutoMove}|null>{
    if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
    const home=this.state.managed?await this.threadHome(scope):undefined;
    this.noteMove(scope.threadId,home);
    if(!home)return null;
    const autoMove=this.autoMoveOf(await this.asking(scope),home);
    // The message waits meanwhile, and its next look gets the answer.
    if(autoMove?.blocked==='launcher')void this.settleResting(scope);
    return {accountId:home.accountId,closed:this.homeClosed(scope,home),...(autoMove?{autoMove}:{})};
  }
  private noteMove(threadId:string,home:ThreadHome|undefined){if(home?.moved)this.movedChats.set(threadId,home.moved.auto?.because??'owner');else this.movedChats.delete(threadId);}
  /** The next launch of this chat is the first one after its move. Known from the moment its message was let through. */
  startsWithoutMemory(threadId:string):'owner'|NativeMoveCause|null{return this.movedChats.get(threadId)??null;}
  /** Chats that were moved and have not started since. */
  movedChatIds(){return [...this.movedChats.keys()];}
  /** Those of these chats that have an account, or that have this one. Reads only. */
  async homeChats(scopes:readonly NativeThreadScope[],accountId?:string):Promise<NativeHomeChat[]>{
    if(!this.state.managed)return [];
    const homes=await Promise.all(scopes.map(async scope=>({scope,home:await this.threadHome(scope)})));
    const found=homes.filter(({home})=>home&&(accountId===undefined||home.accountId===accountId)) as Array<{scope:NativeThreadScope;home:ThreadHome}>;
    const [asking]=await Promise.all([this.askingAll(found.map(({scope})=>scope)),...found.map(({scope})=>this.settleResting(scope))]);
    return this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      return found.map(({home},index)=>({scope:asking[index]!,home})).filter(({home})=>this.registered(home.accountId)).map(({scope,home})=>{
        const closed=this.homeClosed(scope,home),autoMove=this.autoMoveOf(scope,home,closed?undefined:{because:'closed',opensAt:null});
        return {threadId:scope.threadId,accountId:home.accountId,closed,accounts:this.accountsFor(scope,home).filter(account=>account.accountId!==home.accountId),
          ...(autoMove?{autoMove}:{})};
      });
    });
  }
  /** Those of these chats whose account is closed to them and that do not move with their next message. Asks no host, so it may be read often. */
  async closedHomes(scopes:readonly NativeThreadScope[]):Promise<Array<{threadId:string;accountId:string}>>{
    if(!this.state.managed)return [];
    const closed=(await Promise.all(scopes.map(async scope=>({scope,home:await this.threadHome(scope)})))).filter(({scope,home})=>home&&this.homeClosed(scope,home));
    // The model matters only for the choice of another account, so most of these chats are not read.
    const elsewhere=(scope:NativeThreadScope,home:ThreadHome)=>this.autoMoves()&&this.state.executors.some(e=>e.accountId!==home.accountId&&this.allowed(e,scope));
    const asking=await Promise.all(closed.map(({scope,home})=>elsewhere(scope,home!)?this.asking(scope):scope));
    return this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      return closed.map(({home},index)=>({scope:asking[index]!,home})).flatMap(({scope,home})=>home&&this.registered(home.accountId)&&this.homeClosed(scope,home)&&!this.autoMoveOf(scope,home)?.to?
        [{threadId:scope.threadId,accountId:home.accountId}]:[]);
    });
  }
  private movedBy(auto:z.infer<typeof autoMovedSchema>|undefined){
    if(!auto)return {};
    const from=this.labelOf(auto.from);
    return {by:'pool' as const,because:auto.because,...(from?{from}:{})};
  }
  /** A process of this chat holds a slot or waits for one. It needs its key until it has given the slot back. */
  holdsThread(threadId:string):boolean{return this.state.leases.some(({caller})=>caller.threadId===threadId);}
  private threadLeases({hostId,projectId,threadId}:NativeThreadScope){
    return this.state.leases.filter(({kind,state,caller})=>kind==='task'&&state!=='queued'&&
      caller.hostId===hostId&&caller.projectId===projectId&&caller.threadId===threadId);
  }
  /** Nobody reports the end of a process that holds no slot, so its host is asked. */
  private async settleResting({hostId,threadId}:NativeThreadScope){
    const entry=this.resting.get(threadId);
    if(!entry)return;
    const host=this.state.executors.find(e=>e.id===entry.executorId)?.hostId??hostId;
    if(await this.processStopped(host,entry.process).catch(()=>false)&&this.resting.get(threadId)===entry)this.resting.delete(threadId);
  }
  /** Why this chat cannot go to that account now. A process that stays open on another account would
   * answer the next message there, so it must be one that stops when Pooler asks. */
  private moveBlocked(scope:NativeThreadScope,accountId:string):NativeMoveBlock|null{
    const now=this.now(),others=this.threadLeases(scope).filter(l=>l.executor.accountId!==accountId);
    const resting=this.resting.get(scope.threadId);
    if(others.some(l=>this.stoppable.get(l.id)===false)||
      (resting&&this.state.executors.find(e=>e.id===resting.executorId)?.accountId!==accountId))return 'launcher';
    return others.some(l=>this.effectiveState(l,now)!=='active'||!this.stoppable.has(l.id))?'unconfirmed':null;
  }
  private stuck(caller:Asking,home:ThreadHome):Stuck|null{
    const executor=this.homeExecutor(home,caller);
    if(!this.allowed(executor,caller))return {because:'closed',at:(this.accessChangedAt.get(home.accountId)??this.startedAt)+NATIVE_MOVE_DELAY_MS,opensAt:null};
    const refusal=this.launchRefusal(executor,caller,true);
    if(!refusal)return null;
    const {reason,opensAt,...models}=refusal;
    return {because:reason==='schedule'?'schedule':'quota',opensAt,...models};
  }
  /** Why an ordinary launch of this chat would be refused for quota, whatever process it has open. */
  private launchRefusal(executor:Executor,caller:Asking,begun:boolean){
    return this.quotaRefusal({kind:'task',executor,caller},{executor,projectId:caller.projectId,begun,group:caller.group});
  }
  /** Where a stuck chat goes: to the account a new chat of this project and machine would get, if that one takes it
   * right now. Before it has started there, it rather goes back to the account that still has its history. */
  private route(caller:NativeThreadScope&Asking,home:ThreadHome,{because,opensAt}:Stuck):{executor:Executor;unload?:true}|{blocked:NonNullable<NativeAutoMove['blocked']>;until?:number|null}{
    const from=home.moved?.from;
    // During a pause a chat never gives up its memory only to wait elsewhere.
    const others=this.state.executors.filter(e=>e.accountId!==home.accountId&&this.allowed(e,caller)&&!this.paused(e))
      .map(executor=>({executor,refusal:this.launchRefusal(executor,caller,executor.accountId===from?.accountId)}));
    const ready=(executor:Executor|undefined)=>executor!==undefined&&others.some(o=>o.executor===executor&&!o.refusal)&&this.hasRoom(executor,caller);
    const past=from&&others.filter(o=>o.executor.accountId===from.accountId).map(o=>o.executor);
    const back=past?.find(e=>e.id===from!.executorId)??past?.[0];
    const target=ready(back)?back:this.choose(others.map(o=>o.executor),caller);
    if(!target||!ready(target)){
      // A slot can become free at any moment, so then no time is named.
      const opens=Math.min(...others.map(o=>o.refusal?.opensAt??Infinity),opensAt??Infinity);
      return {blocked:'no-target',until:opens===Infinity||others.some(o=>!o.refusal)?null:opens};
    }
    const rests=(home.autoAt??-Infinity)+NATIVE_MOVE_COOLDOWN_MS;
    if(because!=='closed'&&target!==back&&rests>this.now())return {blocked:'cooldown',until:Math.min(rests,opensAt??Infinity)};
    const blocked=this.moveBlocked(caller,target.accountId);
    // Such a process cannot be asked to stop, but BB can end it while no answer runs.
    if(blocked==='launcher'&&(this.stubborn.get(caller.threadId)??0)<=this.now())return {executor:target,unload:true};
    return blocked?{blocked}:{executor:target};
  }
  private labelOf(accountId:string){
    const executor=this.state.executors.find(e=>e.accountId===accountId);
    return executor&&((this.routing(executor) as {label?:string}).label??executor.label);
  }
  private autoMoveOf(scope:NativeThreadScope&Asking,home:ThreadHome,stuck:Stuck|null=this.stuck(scope,home)):NativeAutoMove|undefined{
    if(!stuck||!this.autoMoves())return undefined;
    const {because,at,group,otherFree}=stuck,route=this.route(scope,home,stuck),models={...(group?{group}:{}),...(otherFree?{otherFree}:{})};
    if('blocked' in route)return {because,...models,...route};
    const {accountId}=route.executor,label=this.labelOf(accountId);
    return {because,...models,to:{accountId,...(label?{label}:{})},...(at!==undefined&&at>this.now()?{at}:{})};
  }
  /** The end of the last term that was confirmed for a session of this chat. */
  heldUntil(threadId:string):number|undefined{
    const terms=this.state.leases.filter(({kind,state,caller})=>kind==='task'&&state!=='queued'&&caller.threadId===threadId).map(({deadline})=>deadline);
    return terms.length?Math.max(...terms):this.lastTerms.get(threadId);
  }
  /** Would a launch of this chat be admitted now, on the account that has its history? For a turn that was cut: its
   * process must be confirmed as stopped first. `never`: the history is elsewhere. */
  async readmits(scope:NativeThreadScope):Promise<'now'|'later'|'never'>{
    if(this.failed||!this.state.managed)return 'later';
    const caller=await this.asking(scope);
    const look=async()=>{
      const home=await this.threadHome(caller);
      if(!home||home.moved)return 'never' as const;
      const executor=this.homeExecutor(home,caller);
      return !executor||!this.allowed(executor,caller)||this.launchRefusal(executor,caller,true)||this.paused(executor)||this.threadLeases(caller).length?'later' as const:executor;
    };
    const first=await look();
    if(typeof first==='string')return first;
    try{
      this.admissionCheck();
      await withNativeDeadline(performance.now()+NATIVE_REQUEST_MS,undefined,()=>new GuardRequiredError('agy',true,'timeout'),
        budget=>this.admit(first.hostId,caller,{...budget,active:false}));
      this.admissionCheck();
    }catch{return 'later';}
    const last=await look();
    return typeof last==='string'?last:'now';
  }
  /** Moves a chat that has something to do and whose account does not take it. Null: nothing was moved, because
   * nothing has to be or because it cannot be now. Throws when the network check has not agreed. */
  async autoMove(scope:NativeThreadScope):Promise<{because:NativeMoveCause;from:string;to:string}|null>{
    await this.settleResting(scope);
    const caller=await this.asking(scope);
    const plan=async()=>{
      const home=this.state.managed&&this.autoMoves()?await this.threadHome(caller):undefined,stuck=home&&this.stuck(caller,home);
      if(!home||!stuck||(stuck.at??0)>this.now())return null;
      const route=this.route(caller,home,stuck);
      return 'executor' in route?{home,because:stuck.because,...route}:null;
    };
    const first=await plan();
    if(!first)return null;
    // What a launch there would be asked too. The chat must not give up its memory only to wait elsewhere.
    this.admissionCheck();this.validateExecution(first.executor);
    await withNativeDeadline(performance.now()+NATIVE_REQUEST_MS,undefined,()=>new GuardRequiredError('agy',true,'timeout'),
      budget=>this.admit(first.executor.hostId,caller,{...budget,active:false}));
    if(first.unload&&!await this.vacated(caller,first.executor.accountId)){
      const now=this.now();
      for(const [id,until] of this.stubborn)if(until<=now)this.stubborn.delete(id);
      this.stubborn.set(caller.threadId,now+UNLOAD_AGAIN_MS);
      return null;
    }
    return this.enqueue(async()=>{
      // Once more: the owner may have moved the chat or opened its account while the check was going on.
      const last=await plan();
      if(!last||last.unload||last.home.accountId!==first.home.accountId||last.executor.id!==first.executor.id)return null;
      const {because,home,executor}=last,{hostId,projectId,threadId}=caller;
      await this.relocate(caller,home,executor,because);
      // Chats that leave together must not all count on the same free slot.
      if(this.plans.size<MAX_LEASES)this.plans.set(planKey({hostId,projectId,threadId}),{threadId,executorId:executor.id,accountId:executor.accountId,until:this.now()+PLAN_MS});
      return {because,from:home.accountId,to:executor.accountId};
    });
  }
  /** Has the chat lost the process that would answer its next message on the old account? */
  private async vacated(scope:NativeThreadScope,accountId:string){
    if(await this.unload(scope.threadId).catch(()=>false))for(let look=0;look<UNLOAD_LOOKS;look++){
      if(look)await new Promise(resolve=>setTimeout(resolve,UNLOAD_LOOK_MS));
      await this.settleResting(scope);
      if(this.moveBlocked(scope,accountId)!=='launcher')return true;
    }
    return false;
  }
  /** On the owner's explicit order: the chat goes on with another account and without the
   * agent's memory of it. A running answer is finished where it is. Then the process there is asked to stop.
   * One that cannot be asked is ended through BB before the move, but only while no answer runs. */
  async moveThread(scope:NativeThreadScope,accountId:string,expectedAccountId:string){
    const check=async()=>{
      const home=await this.threadHome(scope);
      if(!home)throw new NativeSessionError(409,'native-chat-without-account');
      if(home.accountId!==expectedAccountId)throw new NativeSessionError(409,'native-chat-account-changed');
      if(home.accountId===accountId)return null;
      const permitted=this.state.executors.filter(e=>e.accountId===accountId&&this.allowed(e,scope));
      const executor=permitted.find(e=>e.id===this.pick(permitted,scope.projectId))??permitted[0];
      if(!executor)throw new NativeSessionError(403,'native-executor-denied');
      return {home,executor,blocked:this.moveBlocked(scope,accountId)};
    };
    await this.settleResting(scope);
    await this.tail;
    if((await check())?.blocked==='launcher')await this.vacated(scope,accountId);
    return this.enqueue(async()=>{
      // Once more: an answer may have begun, or the chat may have moved.
      const now=await check();
      if(!now)return;
      const {home,executor,blocked}=now;
      if(blocked)throw new NativeSessionError(409,blocked==='launcher'?'native-chat-launcher-outdated':'native-chat-process-unconfirmed');
      await this.relocate(scope,home,executor);
    });
  }
  /** The move itself, in the lane. `because`: Pooler makes it, not the owner. */
  private async relocate(scope:NativeThreadScope,home:ThreadHome,executor:Executor,because?:NativeMoveCause){
    const {accountId}=executor,now=this.now(),autoAt=because?now:home.autoAt,kept={...(home.lost?{lost:home.lost}:{}),...(autoAt===undefined?{}:{autoAt})};
    const from=home.moved?.from??{accountId:home.accountId,at:home.at,...(home.executorId?{executorId:home.executorId}:{})};
    const {hostId,projectId,threadId}=scope;
    // Back before anything has started elsewhere: the history is still there.
    const next:ThreadHome=from.accountId===accountId?{hostId,projectId,...from,...kept}:
      {hostId,projectId,executorId:executor.id,accountId,at:home.at,...kept,moved:{at:now,from,...(because?{auto:{because,from:from.accountId}}:{})}};
    // Unlike an admission this is an order: it must not be reported as done before it is stored.
    try{await this.storage.set(THREAD_HOME_KEY+threadId,next);}
    catch{throw new NativeSessionError(503,'native-storage-unavailable');}
    this.unsavedHomes.delete(threadId);
    this.refusals.delete(threadId);
    this.noteMove(threadId,next);
    for(const lease of this.threadLeases(scope))
      if(this.leftBehind(next,lease.executor.accountId))this.leaving.add(lease.id);else this.leaving.delete(lease.id);
  }
  /** The owner moved the chat away from this account, whether or not it has started elsewhere since. */
  private leftBehind(home:ThreadHome|undefined,accountId:string){
    return home!==undefined&&home.accountId!==accountId&&(home.moved!==undefined||home.lost?.reason==='moved');
  }
  /** After a move the account left behind starts nothing more for this chat. */
  private assertNotMoved(home:ThreadHome|undefined,accountId:string){
    if(this.leftBehind(home,accountId))throw new NativeSessionError(409,'native-chat-account-moved');
  }
  private homeExecutor(home:ThreadHome,caller:NativeCaller){
    const executors=this.state.executors.filter(e=>e.accountId===home.accountId);
    const exact=executors.find(e=>e.id===home.executorId);
    if(exact)return exact;
    const permitted=executors.filter(e=>this.allowed(e,caller));
    return permitted.find(e=>e.id===this.pick(permitted,caller.projectId))??permitted[0]??executors[0]!;
  }
  private async storeCaps(){
    const caps={caps:Object.fromEntries(this.caps)},record=JSON.stringify(caps);
    if(record===this.storedCaps)return;
    await this.storage.set(CAPS_KEY,structuredClone(caps));
    this.storedCaps=record;
  }
  private async storeSettings(){
    const settings={accounts:Object.fromEntries(this.settings)},record=JSON.stringify(settings);
    if(record===this.storedSettings)return;
    await this.storage.set(NATIVE_SETTINGS_KEY,structuredClone(settings));
    this.storedSettings=record;
  }
  private adoptSlots(stored:unknown){
    if(stored==null)return;
    const slots=slotsSchema.safeParse(stored);
    if(!slots.success){try{this.onSlotsUnreadable();}catch{/* Diagnostics cannot stop admission. */}return;}
    this.storedSlots=JSON.stringify(slots.data);
    // Another number in the lease record was set by an earlier release after a rollback: it is the newer one.
    for(const [accountId,capacity] of Object.entries(slots.data.capacity))
      if(this.accountCapacity(accountId)===PORTABLE_CAPACITY)this.state.accountConcurrency![accountId]=capacity;
    this.reserve=new Map(Object.entries(slots.data.reserve));
    this.pruneSlots();
  }
  private async storeSlots(){
    const slots={
      capacity:Object.fromEntries(Object.entries(this.state.accountConcurrency??{}).filter(([,capacity])=>capacity>PORTABLE_CAPACITY)),
      reserve:Object.fromEntries(this.reserve),
    };
    const record=JSON.stringify(slots);
    if(record===this.storedSlots)return;
    await this.storage.set(SLOTS_KEY,structuredClone(slots));
    this.storedSlots=record;
  }
  /** The lease record in the form an earlier release can still read. */
  private storedState(){
    const state=structuredClone(this.state);
    for(const [accountId,capacity] of Object.entries(state.accountConcurrency??{}))
      state.accountConcurrency![accountId]=Math.min(capacity,PORTABLE_CAPACITY);
    // Still active for the next start, so that a second restart in a row treats it alike.
    for(const lease of state.leases)if(this.interrupted.has(lease.id))lease.state='active';
    return state;
  }
  managed(){return this.state.managed;}
  private countBlockers(){
    return this.state.leases.filter(lease=>lease.state==='active'||lease.state==='uncertain').length;
  }
  upgradeBlockers(){
    // A release is only final once stored. Expired active leases still count.
    return Math.max(this.countBlockers(),this.persistedBlockers,Number(this.failed));
  }
  withUpgradeSeal<T>(seal:()=>Promise<T>):Promise<T>{
    // The drain latch closes admission while we wait for pending native writes.
    // Hold the lane until maintenance has persisted the seal.
    return this.enqueue(seal);
  }
  private enqueue<T>(fn:()=>Promise<T>):Promise<T>{
    const run=this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      return fn();
    });
    this.tail=run.catch(()=>{});
    return run;
  }
  private serial<T>(fn:()=>T|Promise<T>,isHeartbeat?:(result:T)=>boolean,budget?:PollBudget):Promise<T>{
    return this.enqueue(async()=>{
      budget?.check();budget?.recheckPolicy?.();
      const leaseCount=this.state.leases.length;
      const lastEvent=this.state.events.at(-1);
      this.sweep();
      let result:T;
      try{
        result=await fn();
        budget?.check();budget?.recheckPolicy?.();
      } catch(error){
        budget?.undo?.();
        // A rejected operation may have swept expiry before failing.
        this.writePending=true;
        throw error;
      }
      const changed=leaseCount!==this.state.leases.length||lastEvent!==this.state.events.at(-1);
      // A pure renewal affects only the live deadline. The active reservation
      // itself is already durable and is quarantined on restart.
      if(!this.writePending&&!changed&&isHeartbeat?.(result))return result;
      try{
        // Acknowledgements first: a lease that is gone must already be remembered.
        if(this.externalDirty){await this.storage.set(EXTERNAL_KEY,structuredClone(this.external));this.externalDirty=false;}
        if(!this.slotsLast){await this.storeSlots();await this.storeCaps();await this.storeSettings();}
        await this.storage.set(KEY,this.storedState());
        if(this.slotsLast){await this.storeSlots();await this.storeCaps();await this.storeSettings();}
        this.slotsLast=false;
      }catch{this.failed=true;throw new NativeSessionError(503,'native-storage-unavailable');}
      // The trail follows the change it describes: a change that was not stored
      // leaves no record of success. A trail that cannot be written is retried
      // with the next write and never undoes a stored change.
      if(this.managementAuditDirty){
        try{await this.storage.set(MANAGEMENT_AUDIT_KEY,{entries:structuredClone(this.managementAudit)});this.managementAuditDirty=false;}
        catch{try{this.onManagementAuditUnstored();}catch{/* Diagnostics cannot alter a lease. */}}
      }
      // Storage has no cancellation primitive. Keep the lane until any
      // interrupted poll write is compensated, preserving unrelated expiry.
      try{budget?.check();budget?.recheckPolicy?.();}
      catch(error){
        budget?.undo?.();
        try{await this.storage.set(KEY,this.storedState());}
        catch{this.failed=true;throw new NativeSessionError(503,'native-storage-unavailable');}
        throw error;
      }
      this.flushAnnouncements();
      await this.rememberThreads(this.now());
      const notify=changed||this.writePending;
      this.writePending=false;
      this.persistedBlockers=this.countBlockers();
      if(notify){this.onChange();this.reportAccess();}
      return result;
    });
  }
  private event(lease:Lease,event:z.infer<typeof eventSchema>['event']){
    const now=this.now();
    this.state.events=this.state.events.filter(e=>e.at>now-14*86400000).slice(-255);
    this.state.events.push({at:now,event,executorId:lease.executor.id,accountId:lease.executor.accountId,hostId:lease.executor.hostId,projectId:lease.caller.projectId});
  }
  /** A chat session starts or its end is reported. Pooler does not see the requests in between. */
  private used({kind,executor,caller}:Lease){
    if(kind!=='task')return;
    this.usage.set(executor.accountId,{at:this.now(),hostId:caller.hostId.startsWith('external_')?executor.hostId:caller.hostId});
    this.usageDirty=true;
  }
  private uncertain(lease:Lease){
    lease.state='uncertain';this.event(lease,'uncertain');
    // A poll under way may still bring a suspended session back; it is checked again before it does.
    if(this.suspended(lease))return;
    this.interruptPolls(lease.id,new NativeSessionError(409,'native-stop-unconfirmed',{sessionId:lease.sessionId,admission:this.queueView(lease)}));
  }
  /** Only a restart made this lease uncertain, and its owner can still claim it. */
  private awaitsOwner(lease:Lease){
    return lease.state==='uncertain'&&this.interrupted.has(lease.id)&&lease.deadline>this.now();
  }
  /** Until then a poll of the owner can count. */
  private claimableUntil(lease:Lease){
    return lease.deadline+(this.linkPauses.has(lease.id)?NATIVE_LINK_PAUSE_MS+LINK_PAUSE_GRACE_MS:0);
  }
  /** The term ran out without an answer, and the launcher may be holding the session suspended. */
  private suspended(lease:Lease){
    // Nothing has noticed the end of the term yet when this poll is the first thing after it.
    return (lease.state==='uncertain'||(lease.state==='active'&&lease.deadline<=this.now()))&&lease.kind==='task'&&
      this.linkPauses.has(lease.id)&&!unlockUnfinished(lease)&&this.claimableUntil(lease)>this.now();
  }
  /** Only the launcher that started exactly this process brings its session back, and only from a pause:
   * one that slept through the end of the term has let its session run. */
  private returns(lease:Lease,link:LinkPause|undefined){
    return link!==undefined&&link.suspended&&sameProcess(lease.taskProcess,link.process)&&this.suspended(lease);
  }
  private interruptPolls(leaseId:string,error:NativeSessionError){
    const watchers=this.pollingLeases.get(leaseId);
    if(!watchers)return;
    this.pollingLeases.delete(leaseId);
    for(const watcher of watchers)watcher.abort(error);
  }
  private audit(lease:Lease,event:NativeExternalAudit['event'],reason?:NativeKeptReason){
    if(!lease.externalTaskProcess)return;
    this.record({event,leaseId:lease.id,executorId:lease.executor.id,accountId:lease.executor.accountId,
      hostId:lease.executor.hostId,projectId:lease.caller.projectId,callerId:lease.caller.hostId,...(reason?{reason}:{})});
  }
  private record(fields:Omit<NativeExternalAudit,'at'>,store=true){
    const now=this.now();
    const entry:NativeExternalAudit={at:now,...fields};
    if(store){
      this.external.audit=[...this.external.audit.filter(e=>e.at>now-RETENTION_MS).slice(-(EXTERNAL_AUDIT-1)),entry];
      this.fitExternal();
    }
    try{this.onExternalAudit(structuredClone(entry));}catch{/* Diagnostics cannot alter a lease. */}
  }
  /** Size backstop: the audit trail gives way first, then the oldest acknowledgements. */
  private fitExternal(){
    this.externalDirty=true;
    const size=()=>Buffer.byteLength(JSON.stringify(this.external));
    while(this.external.audit.length&&size()>EXTERNAL_BYTES)this.external.audit=this.external.audit.slice(Math.ceil(this.external.audit.length/2));
    while(this.external.releases.length&&size()>EXTERNAL_BYTES)this.external.releases=this.external.releases.slice(Math.ceil(this.external.releases.length/8));
  }
  /** Removes a lease. An external lease leaves a record that lets its owner's
   * repeated release be acknowledged instead of refused. */
  private finish(lease:Lease,event:'released'|'cancelled'|'attested-stopped',how:'released'|'lapsed'|'recovered'|'attested-stopped'){
    if(how!=='lapsed')this.event(lease,event);
    if(event==='released'&&how==='released')this.used(lease);
    if(lease.state==='queued')this.noteLeft(lease,how==='lapsed'?'lapsed':'withdrawn');
    else this.queueTrace.gone(lease.id,event!=='cancelled');
    this.state.leases=this.state.leases.filter(l=>l!==lease);
    this.pauseOutcomes.gone(lease.id);
    const {threadId}=lease.caller;
    if(lease.kind==='task'&&lease.state!=='queued'&&threadId!==undefined){
      this.lastTerms.delete(threadId);
      if(this.lastTerms.size>=MAX_LEASES)this.lastTerms.delete(this.lastTerms.keys().next().value!);
      this.lastTerms.set(threadId,lease.deadline);
    }
    this.interruptPolls(lease.id,new NativeSessionError(403,'native-lease-denied'));
    this.guardWaiting.delete(lease.id);
    this.kept.delete(lease.id);
    this.contact.delete(lease.id);
    this.leaseGroups.delete(lease.id);
    this.liveVerdict.delete(lease.id);
    this.interrupted.delete(lease.id);
    this.stoppable.delete(lease.id);
    this.leaving.delete(lease.id);
    this.yielding.delete(lease.id);
    if(!lease.externalTaskProcess)return;
    const now=this.now();
    this.external.releases=[...this.external.releases.filter(r=>r.at>now-RETENTION_MS&&r.leaseId!==lease.id).slice(-(EXTERNAL_RELEASES-1)),
      {leaseId:lease.id,caller:structuredClone(lease.caller),at:now}];
    this.fitExternal();
    this.audit(lease,how);
  }
  private keep(lease:Lease,reason:NativeKeptReason){
    // A local host returns false both for a live process and when it cannot
    // rule one out. Treat that explicit response conservatively. A missing
    // response is host-unavailable, and a missing binding is no-binding.
    if(LIVE_KEPT_REASONS.has(reason)||reason==='stop-unconfirmed')this.liveVerdict.set(lease.id,{signal:reason as NativeLiveSignal,at:this.now()});
    if(this.kept.get(lease.id)===reason)return;
    this.kept.set(lease.id,reason);
    this.audit(lease,'kept',reason);
  }
  /** Why an unconfirmed lease still holds its slot. Classification only. */
  private keptReason(lease:Lease):NativeKeptReason{
    const now=this.now();
    if(lease.state==='queued'||(lease.state==='active'&&lease.deadline>now))return 'lease-active';
    if(lease.kind==='diagnostic'||(lease.kind==='catalog'&&!lease.catalogProcess))return 'no-binding';
    if(lease.kind==='task'){
      if(lease.unlock&&lease.unlock.state!=='completed')return 'unlock-unconfirmed';
      const bound=lease.externalTaskProcess?externalTaskScope(lease.caller,lease.executor)
        :lease.taskProcess!==undefined&&localTaskProcessScope(lease.caller,lease.executor);
      if(!bound)return 'no-binding';
      if(lease.deadline>now)return 'lease-not-expired';
    }
    return this.kept.get(lease.id)??'stop-unconfirmed';
  }
  private sweep(){
    const now=this.now();
    for(const lease of this.state.leases)if(lease.state==='active'&&lease.deadline<=now)this.uncertain(lease);
    for(const lease of this.state.leases)if(lease.state==='uncertain'&&lease.deadline<=now){
      const ranOut=this.claimableUntil(lease)<=now;
      // Pooler may see the end of the term only after the whole pause. A version before this one has reported an older pause.
      if(this.suspended(lease)||(ranOut&&this.linkPauses.has(lease.id)&&!unlockUnfinished(lease)&&
        (this.interrupted.has(lease.id)||this.claimableUntil(lease)>this.startedAt)))this.pauseOutcomes.silent(lease,lease.deadline);
      if(ranOut)this.pauseOutcomes.expired(lease.id);
    }
    for(const leaseId of this.interrupted){
      const lease=this.state.leases.find(l=>l.id===leaseId);
      if(lease&&this.awaitsOwner(lease))continue;
      // The owner did not come. From here on this is an ordinary unconfirmed stop, also in the store.
      this.interrupted.delete(leaseId);
      this.writePending=true;
    }
    for(const lease of this.state.leases){
      if(lease.state!=='queued'||lease.deadline>now)continue;
      // Nothing was admitted. An external owner may still deliver its release.
      this.finish(lease,'cancelled','lapsed');
    }
    this.state.events=this.state.events.filter(e=>e.at>now-14*86400000);
    if(this.managementAudit.some(entry=>entry.at<=now-RETENTION_MS)){
      this.managementAudit=this.managementAudit.filter(entry=>entry.at>now-RETENTION_MS);
      this.managementAuditDirty=true;
    }
    if(this.external.releases.some(r=>r.at<=now-RETENTION_MS)){
      this.external.releases=this.external.releases.filter(r=>r.at>now-RETENTION_MS);
      this.externalDirty=true;
    }
    for(const leaseId of this.kept.keys())if(!this.state.leases.some(l=>l.id===leaseId))this.kept.delete(leaseId);
    for(const map of [this.contact,this.liveVerdict,this.yielding,this.stoppable,this.leaving])for(const leaseId of map.keys())if(!this.state.leases.some(l=>l.id===leaseId))map.delete(leaseId);
  }
  private draining(accountId:string){
    const drain=this.settings.get(accountId)?.drain;
    return {drainOnce:drain!==undefined,drainAllProjects:drain?.allProjects===true};
  }
  private permitsProject(executor:Executor,projectId:string) {
    const projects=executor.projects;
    if(drainsAllProjects(this.draining(executor.accountId)))return true;
    return projects ? !projects.onlySelected || projects.rules.length===0 || projects.rules.some(rule=>rule.projectId===projectId)
      : executor.projectIds.includes(projectId);
  }
  private allowed(executor:Executor,caller:NativeCaller,kind:'task'|'catalog'|'diagnostic'='task'){
    return (kind==='diagnostic'||executor.enabled)&&this.entitled(executor,caller,kind);
  }
  /** What the caller may use, whether or not the executor takes sessions now. */
  private entitled(executor:Executor,caller:NativeCaller,kind:'task'|'catalog'|'diagnostic'){
    return caller.projectId!==null&&this.permitsProject(executor,caller.projectId)&&
      (kind==='catalog'?executor.catalogCallerIds:executor.callerIds).includes(caller.hostId)&&(!caller.purpose||executor.autopilotAllowed);
  }
  /** Permits for the measurements this server is waiting for right now, by executor. In memory only. */
  private quotaPermits=new Map<string,QuotaPermit>();
  /** Runs one measurement that Pooler has asked for itself. Only the process started for it learns the permit,
   * which buys one catalog lease of this executor, also of a switched off one. See `admits`. */
  async readQuota({accountId,executorId,hostId}:{accountId:string;executorId:string;hostId:string},collect:(reading:string)=>Promise<unknown>):Promise<unknown>{
    if(this.quotaPermits.has(executorId))throw new NativeSessionError(409,'native-executor-busy');
    const permit:QuotaPermit={reading:randomUUID(),accountId,hostId,until:this.now()+QUOTA_PERMIT_MS};
    this.quotaPermits.set(executorId,permit);
    // A launcher that does not show the permit cannot be told from one that wants the model list.
    const outdated=()=>permit.unmarked&&permit.sessionId===undefined?{failure:'launcher-outdated' as const}:undefined;
    try{
      const answer=await collect(permit.reading);
      return typeof answer==='object'&&answer!==null&&'failure' in answer?outdated()??answer:answer;
    }catch(error){
      const known=outdated();
      if(known)return known;
      throw error;
    }finally{this.quotaPermits.delete(executorId);}
  }
  /** `allowed`, and besides the one reading Pooler has asked for. Whoever shows a permit gets exactly what the
   * permit buys or nothing; key, caller and project are checked as for the model list. The executor stays off. */
  private admits(executor:Executor,caller:NativeCaller,kind:'task'|'catalog'|'diagnostic',sessionId:string,reading?:string){
    const permit=this.quotaPermits.get(executor.id);
    const valid=permit&&kind==='catalog'&&permit.accountId===executor.accountId&&permit.hostId===executor.hostId&&this.entitled(executor,caller,kind);
    if(reading!==undefined){
      if(!valid||permit.reading!==reading||this.now()>=permit.until)return false;
      // The first session takes it; the same one may only repeat a lost answer.
      return (permit.sessionId??=sessionId)===sessionId;
    }
    if(this.allowed(executor,caller,kind))return true;
    if(!valid)return false;
    if(permit.sessionId===undefined)permit.unmarked=true;
    return permit.sessionId===sessionId;
  }
  /** A task that has begun goes on when the owner changes the projects, the automation or the switch
   * of its account: only who called and where it runs are asked again. It finishes its answer that way; see `closedTo`. */
  private mayGoOn(executor:Executor,caller:NativeCaller,{kind,sessionId}:Pick<Lease,'kind'|'sessionId'>,begun:boolean,reading?:string){
    return begun&&kind==='task'&&reading===undefined?caller.projectId!==null&&executor.callerIds.includes(caller.hostId):this.admits(executor,caller,kind,sessionId,reading);
  }
  /** The account no longer serves the chat of this running session: switched off, without its project or without
   * automation. Judged anew each time, so a change back withdraws the request to stop. */
  private closedTo(lease:Lease){
    const executor=this.state.executors.find(e=>e.id===lease.executor.id);
    return lease.kind==='task'&&lease.state!=='queued'&&executor!==undefined&&!this.allowed(executor,lease.caller);
  }
  /** Sessions still open on an account that is closed to them. `lasting`: nobody can ask these to stop. */
  private closedChats(accountId:string){
    const open=this.state.leases.filter(l=>l.executor.accountId===accountId&&this.closedTo(l));
    return open.length?{closedChats:{open:open.length,lasting:open.filter(l=>this.stoppable.get(l.id)===false||
      l.caller.threadId===undefined||l.caller.projectId===null).length}}:{};
  }
  async available(caller:NativeCaller){return this.serial(()=>this.state.managed&&this.state.executors.some(e=>this.allowed(e,caller)));}
  async executorFor(caller:NativeCaller){return (await this.launchFor(caller))?.executorId??null;}
  /** The executor for the next launch of this caller, with its account. A chat that has begun stays where its history
   * is; only a new one is given to whichever permitted account can start it now. */
  async launchFor(caller:NativeCaller):Promise<NativeLaunch|null>{
    const [home,asking]=await Promise.all([this.threadHome(caller),this.asking(caller)]);
    return this.serial(()=>{
      const {threadId}=caller;
      const held=threadId===undefined?undefined:this.state.leases.filter(l=>l.kind==='task'&&l.state!=='queued'&&
        l.caller.hostId===caller.hostId&&l.caller.projectId===caller.projectId&&l.caller.threadId===threadId).at(-1);
      if(held&&!this.leftBehind(home,held.executor.accountId))return launchOf(held.executor);
      // Also when it is switched off: the launch is then refused with that reason, not moved.
      if(home)return launchOf(this.homeExecutor(home,caller));
      const permitted=this.state.executors.filter(e=>this.allowed(e,caller)),open=permitted.filter(e=>!this.paused(e));
      // With all of them paused the launch still names an account: it is then told about the pause.
      const matches=open.length?open:permitted;
      const now=this.now();
      for(const [key,plan] of this.plans)if(plan.until<=now)this.plans.delete(key);
      const plan=this.plans.get(planKey(caller));
      const planned=plan&&matches.find(e=>e.id===plan.executorId);
      if(planned)return launchOf(planned);
      const executor=this.choose(matches,asking);
      if(executor&&threadId!==undefined&&this.plans.size<MAX_LEASES)
        this.plans.set(planKey(caller),{threadId,executorId:executor.id,accountId:executor.accountId,until:now+PLAN_MS});
      return executor?launchOf(executor):null;
    });
  }
  /** Executors whose quota can be read. On the server's own machine also the ones that are switched off:
   * taking chats and knowing the quota are separate things. */
  async quotaTargets(serverHostId:string|null=null){
    await this.tail;
    if(!this.state.managed)return [];
    return this.state.executors.filter(executor =>
      (executor.enabled || executor.hostId === serverHostId) && !executor.execution && executor.catalogCallerIds.length > 0,
    ).map(executor => ({
      accountId:executor.accountId,hostId:executor.hostId,executorId:executor.id,...(executor.enabled?{}:{paused:true}),
      label:(Object.hasOwn(this.state.accountRouting,executor.accountId)
        ? this.state.accountRouting[executor.accountId]?.label : undefined) ?? executor.label,
    }));
  }
  async catalogExecutorFor(hostId:string,projectId:string|null=null){return (await this.catalogLaunchFor(hostId,projectId))?.executorId??null;}
  async catalogLaunchFor(hostId:string,projectId:string|null=null):Promise<NativeLaunch|null>{return this.serial(()=>{
    const matches=this.state.executors.filter(e=>e.enabled&&e.hostId===hostId&&e.catalogCallerIds.length>0&&
      (projectId===null||this.permitsProject(e,projectId)));
    // A model list spends no quota, so the account's state does not matter.
    const picked=this.pick(matches,projectId),executor=matches.find(e=>e.id===picked)??this.first(matches,projectId,hostId);
    return executor?launchOf(executor):null;
  });}
  private routing(executor:Executor) {
    return Object.hasOwn(this.state.accountRouting,executor.accountId)?this.state.accountRouting[executor.accountId]:{role:'primary' as const,priority:this.state.preferredExecutors[executor.hostId]===executor.id?0:10};
  }
  private quotaReading:(accountId:string)=>NativeQuotaView|undefined=()=>undefined;
  private workWeek:(now:number)=>WorkWeek=()=>CALENDAR_WEEK;
  private poolRules:()=>NativePoolRules=()=>NO_POOL_RULES;
  setQuotaSource(reading:(accountId:string)=>NativeQuotaView|undefined,week:(now:number)=>WorkWeek=()=>CALENDAR_WEEK,pool:()=>NativePoolRules=()=>NO_POOL_RULES){
    this.quotaReading=reading;this.workWeek=week;this.poolRules=pool;}
  /** The account as such, or for one chat: `projectId` decides whether it is a reserve there, as for other
   * providers. The pool's own reserve cap is about new chats. Other providers move a begun one to the next
   * account; here its history is on this one, so it goes on until the quota or a limit of the owner ends it.
   * The machines of one account may have different project rules: `executor` is the one that would run the chat.
   * `group` is what the chat spends. Without it the verdict knows no model and goes by both groups. */
  private quotaVerdict(accountId:string,chat?:{executor:Executor;projectId:string|null;begun:boolean;group?:NativeModelGroup|null},group=chat?.group){
    const now=this.now(),settings=this.settings.get(accountId)??{},cap=this.caps.get(accountId)??null;
    const executor=chat?.executor??this.state.executors.find(e=>e.accountId===accountId);
    const reserve=!chat?.begun&&executor!==undefined&&projectRole({projects:executor.projects,role:this.routing(executor).role},chat?.projectId??null)==='reserve';
    return assessNativeQuota(this.quotaReading(accountId),{cap,reserveCap:reserve?DEFAULT_RESERVE_CAP:null,policy:settings.policy,weeklyBudget:nativeWeeklyBudget(settings,cap,this.poolRules().weeklyRule),
      drain:settings.drain!==undefined},now,this.workWeek(now),group);
  }
  /** The groups of models that the last reading of this account tells apart. */
  private groupsOf(accountId:string):readonly NativeModelGroup[]{return groupsRecognized(this.quotaReading(accountId)?.rows??[])?NATIVE_MODEL_GROUPS:[];}
  /** The chat with the group of models it uses. A model that cannot be told never holds a chat back by itself. */
  private async asking<T extends NativeCaller&{model?:string|null}>({model,...scope}:T,declared?:string):Promise<Omit<T,'model'>&{group:NativeModelGroup|null}>{
    const {threadId}=scope;
    if(threadId!==undefined&&model){
      this.sentModels.delete(threadId);
      if(this.sentModels.size>=4*MAX_LEASES)this.sentModels.delete(this.sentModels.keys().next().value!);
      this.sentModels.set(threadId,model);
    }
    let known=model??null;
    if(threadId!==undefined&&!known){
      const timeout=AbortSignal.timeout(MODEL_READ_MS);
      known=await Promise.race([Promise.resolve().then(()=>this.readModel(threadId,timeout)).catch(()=>null),
        new Promise<null>(resolve=>timeout.addEventListener('abort',()=>resolve(null),{once:true}))])??this.sentModels.get(threadId)??null;
    }
    known??=declared??null;
    const group=modelGroupOf(known);
    if(!group&&threadId!==undefined&&!this.groupless.has(threadId)){
      if(this.groupless.size>=4*MAX_LEASES)this.groupless.clear();
      this.groupless.add(threadId);
      try{this.onModelUnknown({threadId,model:known});}catch{/* Diagnostics cannot change admission. */}
    }
    return {...scope,group};
  }
  private async askingAll<T extends NativeThreadScope>(scopes:readonly T[]){
    const found:Array<Omit<T,'model'>&{group:NativeModelGroup|null}>=[];
    let index=0;
    await Promise.all(Array.from({length:Math.min(8,scopes.length)},async()=>{while(index<scopes.length){const at=index++;found[at]=await this.asking(scopes[at]!);}}));
    return found;
  }
  /** "Until used up" ends with the quota, like for other providers. Called after each measurement. */
  async settleDrains(){
    await this.tail;
    const spent=(accountId:string)=>this.settings.get(accountId)?.drain!==undefined&&this.quotaVerdict(accountId).state==='exhausted';
    if(![...this.settings.keys()].some(spent))return;
    await this.serial(()=>{for(const accountId of [...this.settings.keys()])if(spent(accountId))this.patchSettings(accountId,{drain:undefined});this.writePending=true;});
  }
  /** Why this session may not start now. A model list and an owner's probe spend no reserve;
   * a process that already runs is not a start. */
  private quotaRefusal(lease:Pick<Lease,'kind'|'executor'|'taskProcess'>&{id?:string;caller:Asking},
    chat=this.chat(lease.caller,lease.executor,lease.id===undefined?lease.caller.group:this.leaseGroups.get(lease.id))):Refusal|null{
    if(lease.kind!=='task'||this.isResting(lease))return null;
    const {accountId}=lease.executor,{group}=chat,verdict=this.quotaVerdict(accountId,chat);
    const models=group&&this.groupsOf(accountId).includes(group)?{group,
      ...(this.quotaVerdict(accountId,{...chat,group:otherModelGroup(group)}).state==='open'?{otherFree:true as const}:{})}:{};
    if(verdict.state==='schedule')return {reason:'schedule' as const,opensAt:this.isPriority(lease)?verdict.priorityOpensAt:verdict.opensAt};
    if(verdict.state==='exhausted')return {reason:'exhausted' as const,opensAt:this.isPriority(lease)?verdict.priorityOpensAt:verdict.opensAt,...models};
    return verdict.state==='reserve-only'&&!this.isPriority(lease)?{reason:'reserve-only' as const,opensAt:verdict.opensAt,...models}:null;
  }
  private chat({threadId,projectId}:NativeCaller,executor:Executor,group?:NativeModelGroup|null){
    return {executor,projectId,group,begun:threadId!==undefined&&this.begunOn.get(threadId)===executor.accountId};
  }
  /** The home of a chat is read from the store; its quota is judged where nothing can be read. */
  private noteHome({threadId}:NativeCaller,home:ThreadHome|undefined){
    if(threadId===undefined)return;
    this.begunOn.delete(threadId);
    if(!home)return;
    if(this.begunOn.size>=4*MAX_LEASES)this.begunOn.delete(this.begunOn.keys().next().value!);
    this.begunOn.set(threadId,home.accountId);
  }
  private isResting({caller,executor,taskProcess}:Pick<Lease,'executor'|'caller'|'taskProcess'>){
    const entry=caller.threadId===undefined?undefined:this.resting.get(caller.threadId);
    return entry!==undefined&&taskProcess!==undefined&&entry.executorId===executor.id&&sameProcess(entry.process,taskProcess);
  }
  private assertQuota(lease:Pick<Lease,'kind'|'executor'|'taskProcess'>&{id?:string;caller:Asking},sessionId:string){
    const refusal=this.quotaRefusal(lease);
    if(!refusal)return;
    this.noteRefusal(lease.caller,lease.executor.accountId,refusal);
    throw new NativeSessionError(409,refusal.reason==='schedule'?'native-account-schedule':refusal.reason==='exhausted'?'native-quota-exhausted':'native-quota-reserved',{sessionId,opensAt:refusal.opensAt});
  }
  private noteRefusal(caller:NativeCaller,accountId:string,refusal:Omit<NonNullable<NativeThreadAccount['refused']>,'at'>){
    const {threadId}=caller;
    if(threadId===undefined)return;
    // The next attempt of a new chat chooses again.
    this.plans.delete(planKey(caller));
    this.refusals.delete(threadId);
    if(this.refusals.size>=MAX_LEASES)this.refusals.delete(this.refusals.keys().next().value!);
    this.refusals.set(threadId,{...refusal,at:this.now(),accountId});
  }
  /** The last refusal of this thread while its reason still holds, with the opening time as of now. */
  private refusalInForce(scope:NativeThreadScope&Asking){
    const noted=this.refusals.get(scope.threadId);
    if(!noted)return undefined;
    const executors=this.state.executors.filter(e=>e.accountId===noted.accountId&&e.callerIds.includes(scope.hostId));
    if(noted.reason==='account-unavailable')return executors.some(e=>this.allowed(e,scope))?undefined:noted;
    const executor=executors.find(e=>this.allowed(e,scope))??executors[0];
    const current=executor&&this.quotaRefusal({kind:'task',executor,caller:scope});
    return current?{at:noted.at,accountId:noted.accountId,...current}:undefined;
  }
  /** A slot is free for this caller, counting those who wait and those just sent here. */
  private hasRoom(executor:Executor,caller:NativeCaller,ahead=true){
    const now=this.now(),accountId=executor.accountId;
    const lane=this.state.leases.filter(l=>l.executor.accountId===accountId&&l.kind!=='catalog'&&(l.state!=='queued'||l.deadline>now))
      .map(l=>({...l,state:this.effectiveState(l,now)}));
    if(exclusiveHold({kind:'task',executor},lane))return false;
    const {used,capacity}=this.occupancy({kind:'task',executor,caller},lane);
    if(!ahead)return used<capacity;
    const planned=[...this.plans.values()].filter(plan=>plan.accountId===accountId&&plan.until>now&&plan.threadId!==caller.threadId&&
      !lane.some(l=>l.caller.threadId===plan.threadId)).length;
    return used+lane.filter(l=>l.state==='queued'&&!exclusiveHold(l,lane)).length+planned<capacity;
  }
  /** One answer for an ordinary session, for the owner and the interface. */
  private accountAdmission(executor:Executor,chat?:{projectId:string|null;begun:boolean},group?:NativeModelGroup|null):NativeAccountAdmission{
    const {accountId}=executor,judge=(group?:NativeModelGroup|null)=>this.quotaVerdict(accountId,chat&&{...chat,executor},group);
    const each=this.groupsOf(accountId).map(id=>({id,verdict:judge(id)}));
    const groups=each.some(({verdict})=>verdict.known)?{groups:each.map(({id,verdict:{state,opensAt}})=>({group:id,state,opensAt}))}:{};
    // The account as such takes chats while one of its groups does. Closed, it opens with the first of them.
    const best=group!==undefined||!('groups' in groups)?undefined:each.reduce((a,b)=>closedRank(b.verdict)<closedRank(a.verdict)?b:a);
    const {state,opensAt,closedBy}=best?.verdict??judge(group),models={...(group&&each.length?{group}:{}),...groups};
    if(state==='exhausted'||state==='reserve-only'||state==='schedule')return {state,opensAt,closedBy,...models};
    // An unconfirmed diagnostic holds the whole account and counts as a full one.
    if(!this.hasRoom(executor,{hostId:executor.hostId,projectId:null},false))return {state:'slots-full',opensAt:null,closedBy:null,...models};
    return {state,opensAt:null,closedBy:null,...models};
  }
  /** What a new chat of this project would meet, whatever machine it runs on. Null while nothing is managed here. */
  async newChats(projectId:string|null):Promise<NativeNewChats|null>{
    return this.tail.then(()=>{
      if(!this.state.managed)return null;
      const enabled=this.state.executors.filter(e=>e.enabled);
      const permitted=this.failed?[]:enabled.filter(e=>projectId===null||this.permitsProject(e,projectId)),open=permitted.filter(e=>!this.paused(e));
      return {enabled:enabled.length>0,...(permitted.length&&!open.length?{paused:true as const}:{}),accounts:open
        .map(executor=>this.accountAdmission(executor,{projectId,begun:false}))};
    });
  }
  /** Callers pass only executors already permitted for the project: this reorders, never widens.
   * Within the best group the usual order of role and priority decides. */
  private choose(all:Executor[],caller:Asking):Executor|undefined{
    const {projectId,group}=caller;
    const judged=all.map(executor=>{
      const {state,known,nearlySpent,opensAt,priorityOpensAt,partly}=this.quotaVerdict(executor.accountId,this.chat(caller,executor,caller.group));
      const priority=this.isPriority({kind:'task',executor,caller});
      const closed=state==='exhausted'||state==='schedule'||(state==='reserve-only'&&!priority);
      return {executor,known,nearlySpent,closed,until:(priority?priorityOpensAt:opensAt)??Infinity,
        reserve:[2,5].includes(this.tier(executor,projectId,group)),
        room:!closed&&this.hasRoom(executor,caller),rank:!known?nearlySpent?4:3:state==='reserve-only'?2:partly?1:0};
    });
    const usable=judged.filter(j=>!j.closed);
    // Fresh quota goes before unknown quota, but a reserve does not stand in for a primary account that can work.
    // One that was nearly spent when last seen, in a window that still runs, is not taken for such an account.
    const ready=usable.filter(j=>j.room&&(j.known||!usable.some(o=>o.known&&(o.room?!o.reserve||j.reserve||j.nearlySpent:j.reserve&&!o.reserve))));
    let matches:Executor[];
    if(ready.length){
      const leading=this.leadingTier(ready.map(j=>j.executor),projectId,group);
      const tier=ready.filter(j=>leading.includes(j.executor)),best=Math.min(...tier.map(j=>j.rank));
      matches=tier.filter(j=>j.rank===best).map(j=>j.executor);
    }else if(usable.length)matches=usable.filter(j=>!j.room).map(j=>j.executor);
    else{
      // Nobody can start it: name the account that opens first, its refusal carries the time.
      const soonest=Math.min(...judged.map(j=>j.until));
      matches=judged.filter(j=>j.until===soonest).map(j=>j.executor);
    }
    const picked=this.pick(matches,projectId,group);
    return matches.find(e=>e.id===picked)??this.first(matches,projectId,caller.hostId,group);
  }
  /** Accounts with equal role and priority go in the order they were added, like those of other
   * providers. Only on one machine: a launcher cannot use the profile of another one. */
  private first(matches:Executor[],projectId:string|null,hostId:string,group?:NativeModelGroup|null):Executor|undefined{
    const best=this.leading(matches,projectId,group);
    return best.every(e=>e.hostId===hostId)?best[0]:undefined;
  }
  private tier(executor:Executor,projectId:string|null,group?:NativeModelGroup|null){
    const {accountId}=executor,tier=projectTier({...executor,...this.routing(executor),...this.draining(accountId)},projectId)??Infinity;
    if(tier!==2&&tier!==5)return tier;
    // Some hours before its weekly reset a reserve joins the primary accounts, so that the rest is not lost.
    const hours=reserveHours({policy:this.settings.get(accountId)?.policy},this.poolRules().reserveDrainHours);
    const now=this.now(),opens=drainOpensAt(nativeAccountQuota(accountId,this.quotaVerdict(accountId,undefined,group).windows),now,hours*3_600_000,this.workWeek(now));
    return opens!==null&&opens<=now?tier-1:tier;
  }
  /** The executors whose role comes first for this project. */
  private leadingTier(matches:Executor[],projectId:string|null,group?:NativeModelGroup|null){
    if(!Object.keys(this.state.accountRouting).length){
      const drained=matches.filter(e=>this.draining(e.accountId).drainOnce);
      return drained.length?drained:matches;
    }
    const first=Math.min(...matches.map(e=>this.tier(e,projectId,group)));
    return matches.filter(e=>this.tier(e,projectId,group)===first);
  }
  /** The executors of the first role and priority; all of them while no account has either. */
  private leading(matches:Executor[],projectId:string|null,group?:NativeModelGroup|null){
    if(!Object.keys(this.state.accountRouting).length||!matches.length)return this.leadingTier(matches,projectId,group);
    const first=this.leadingTier(matches,projectId,group),priority=Math.min(...first.map(e=>this.routing(e).priority));
    return first.filter(e=>this.routing(e).priority===priority);
  }
  private pick(matches:Executor[],projectId:string|null,group?:NativeModelGroup|null){
    const best=this.leading(matches,projectId,group);
    if(best.length===1)return best[0].id;
    const preferred=best.filter(e=>this.state.preferredExecutors[e.hostId]===e.id);
    return preferred.length===1?preferred[0].id:null;
  }
  private selectionRevision(){return createHash('sha256').update(JSON.stringify([this.state.executors,this.state.preferredExecutors,this.state.accountRouting,this.state.accountConcurrency??{},
    ...(this.caps.size?[Object.fromEntries(this.caps)]:[])])).digest('hex');}
  async prefer(executorId:string,expectedRevision:string){return this.serial(()=>{
    if(this.selectionRevision()!==expectedRevision)throw new NativeSessionError(409,'native-selection-changed');
    const executor=this.state.executors.find(e=>e.id===executorId&&e.enabled);
    if(!executor)throw new NativeSessionError(404,'native-executor-not-found');
    this.state.preferredExecutors=Object.fromEntries(Object.entries(this.state.preferredExecutors)
      .filter(([hostId,id])=>this.state.executors.some(e=>e.id===id&&e.hostId===hostId)));
    this.state.preferredExecutors={...this.state.preferredExecutors,[executor.hostId]:executor.id};
    if(Object.keys(this.state.accountRouting).length){
      const priority=Math.max(-10000,Math.min(...this.state.executors.map(e=>this.routing(e).priority))-1);
      this.state.accountRouting={...this.state.accountRouting,[executor.accountId]:{...this.routing(executor),priority}};
    }
    return null;
  });}
  async configure(value:unknown,by?:NativeManagementActor){const executor=nativeExecutorSchema.parse(value);return this.serial(()=>{
    if(executor.unlock&&!executor.execution)throw new NativeSessionError(400,'native-unlock-unprepared');
    this.validateExecution(executor);
    if(executor.enabled&&this.unchecked(executor.accountId,executor.hostId))throw new NativeSessionError(409,'native-machine-unchecked');
    const existing=this.state.executors.findIndex(e=>e.id===executor.id);
    if(this.state.leases.some(l=>l.executor.id===executor.id))throw new NativeSessionError(409,'native-executor-busy');
    if(existing<0&&this.state.executors.length>=32)throw new NativeSessionError(409,'native-executor-limit');
    this.recordSwitches(this.state.executors[existing],executor,by);
    if(existing<0)this.state.executors.push(executor);
    else this.state.executors[existing]=executor;
    this.pruneSlots();
    return executor;
  });}
  /** A new subscription on one machine: switched off, without automation, open to every project like other accounts.
   * `projects` decides; the older `projectIds` must hold one entry, or an earlier version could not read the registry. */
  async addAccount(label:string,hostId:string,anyProjectId:string,{email,priority=100}:{email?:string;priority?:number}={}):Promise<NativeAddAccountResult>{
    return this.serial<NativeAddAccountResult>(()=>{
      const checked=nativePriority(priority);
      const same=(value?:string)=>value?.trim().toLowerCase()===label.trim().toLowerCase();
      if(summarizeNativeAccounts(this.state).accounts.some(a=>same(a.label)))return {state:'refused',code:'label-exists'};
      if(this.state.executors.length>=32)return {state:'refused',code:'executor-limit'};
      const suffix=randomUUID().slice(0,8),accountId='native-account-'+suffix;
      this.state.executors.push(nativeExecutorSchema.parse({id:'native-'+suffix,accountId,hostId,label:label.trim(),callerIds:[hostId],
        catalogCallerIds:[],projectIds:[anyProjectId],projects:{onlySelected:false,rules:[]},enabled:false,autopilotAllowed:false}));
      this.routeNew(accountId,checked);
      if(email)this.patchSettings(accountId,{email});
      this.writePending=true;
      return {state:'added',accountId};
    });
  }
  /** The first stored routing entry switches the older selection rules off for every account, so
   * it is written only where such entries are in use already or there is nobody else to affect. */
  private routeNew(accountId:string,priority:number){
    if(Object.keys(this.state.accountRouting).length||this.state.executors.every(e=>e.accountId===accountId))
      this.state.accountRouting={...this.state.accountRouting,[accountId]:{role:'primary',priority}};
  }
  /** Puts an account on these machines, each switched off and without automation. An account that is here already keeps
   * its settings and gets only the machines it lacks. */
  async addMachines(accountId:string,hostIds:readonly string[],label:string,anyProjectId:string):Promise<'saved'|'executor-limit'>{
    return this.serial<'saved'|'executor-limit'>(()=>{
      const group=this.state.executors.filter(e=>e.accountId===accountId),missing=hostIds.filter(hostId=>!group.some(e=>e.hostId===hostId));
      if(!missing.length)return 'saved';
      if(this.state.executors.length+missing.length>32)return 'executor-limit';
      const like=group[0]??{label,projectIds:[anyProjectId],projects:{onlySelected:false,rules:[]}};
      this.state.executors=[...this.state.executors,...missing.map(hostId=>nativeExecutorSchema.parse({id:'native-'+randomUUID().slice(0,8),accountId,hostId,
        label:like.label,projectIds:like.projectIds,projects:structuredClone(like.projects),callerIds:[hostId],catalogCallerIds:[hostId],enabled:false,autopilotAllowed:false}))];
      if(!group.length)this.routeNew(accountId,100);
      this.writePending=true;
      return 'saved';
    });
  }
  /** The first good check of a machine: it takes chats from now on. The email replaces the name that the account got at its start.
   * With the first account of all, Pooler begins to hand out Antigravity accounts. */
  async acceptMachine(accountId:string,hostId:string,name:string,email:string){
    return this.serial(()=>{
      const next=this.state.executors.map(e=>e.accountId!==accountId?e:{...e,...(e.label===name?{label:email.slice(0,120)}:{}),...(e.hostId===hostId?{enabled:true}:{})});
      this.state.executors.forEach((before,index)=>this.recordSwitches(before,next[index]!));
      this.state.executors=next;
      if(next.every(e=>e.accountId===accountId))this.state.managed=true;
      if(this.settings.get(accountId)?.email===undefined)this.patchSettings(accountId,{email});
      this.writePending=true;
      return null;
    });
  }
  /** The machines of the account are signed in with another email now. A name that the owner gave stays. */
  async renewEmail(accountId:string,was:string|null,email:string){
    return this.serial(()=>{
      const renamed=(label?:string)=>was!==null&&label?.toLowerCase()===was.toLowerCase()?{label:email.slice(0,120)}:{};
      this.state.executors=this.state.executors.map(e=>e.accountId!==accountId?e:{...e,...renamed(e.label)});
      const routing=Object.hasOwn(this.state.accountRouting,accountId)?this.state.accountRouting[accountId]:undefined;
      if(routing)this.state.accountRouting={...this.state.accountRouting,[accountId]:{...routing,...renamed(routing.label)}};
      this.patchSettings(accountId,{email});
      this.writePending=true;
      return null;
    });
  }
  /** Machines that have not passed their first check. No switch turns them on. */
  private unchecked:(accountId:string,hostId:string)=>boolean=()=>false;
  /** Accounts whose machines give them their exit. */
  hasOwnExit:(accountId:string)=>boolean=()=>false;
  setConnections(source:{unchecked:(accountId:string,hostId:string)=>boolean;ownExit:(accountId:string)=>boolean}){
    this.unchecked=(accountId,hostId)=>source.unchecked(accountId,hostId);
    this.hasOwnExit=accountId=>source.ownExit(accountId);
  }
  async setManaged(managed:boolean){return this.serial(()=>{this.state.managed=managed;return {managed};});}
  /** Removes a disabled account without leases: its executors and every setting that names it or them.
   * Lease events and audit trails stay as history. */
  async removeAccount(accountId:string){
    const removed=await this.serial(()=>{
      const group=this.state.executors.filter(e=>e.accountId===accountId);
      if(!group.length)throw new NativeSessionError(404,'native-account-not-found');
      if(group.some(e=>e.enabled))throw new NativeSessionError(409,'native-account-enabled');
      if(this.state.leases.some(l=>l.executor.accountId===accountId))throw new NativeSessionError(409,'native-executor-busy');
      const executorIds=group.map(e=>e.id);
      const without=<T>(entries:Record<string,T>,gone:(key:string,value:T)=>boolean)=>
        Object.fromEntries(Object.entries(entries).filter(([key,value])=>!gone(key,value)));
      const executors=this.state.executors.filter(e=>e.accountId!==accountId);
      const preferredExecutors=without(this.state.preferredExecutors,(_,executorId)=>executorIds.includes(executorId));
      const accountRouting=without(this.state.accountRouting,key=>key===accountId);
      // An empty record switches the selection to its older rules, which ignore project
      // rules. Write down one default the other accounts already have, so their choice stays.
      if(executors.length&&Object.keys(this.state.accountRouting).length&&!Object.keys(accountRouting).length){
        // The default depends on the host, a stored priority does not: take an account whose executors share one.
        // If none does, the lowest keeps every choice; only a tie that had no choice can get one.
        const priorities=(account:string)=>new Set(executors.filter(e=>e.accountId===account).map(e=>this.routing(e).priority));
        const {accountId:kept}=executors.find(e=>priorities(e.accountId).size===1)??executors[0]!;
        accountRouting[kept]={role:'primary',priority:Math.min(...priorities(kept))};
      }
      Object.assign(this.state,{executors,preferredExecutors,accountRouting});
      this.pruneSlots();
      this.slotsLast=true;
      return {accountId,executorIds};
    });
    // The account is gone at this point. Leftover quota data is dropped again at the next start.
    try{await this.onAccountRemoved(accountId);return {...removed,quota:'cleared' as const};}
    catch{return {...removed,quota:'pending' as const};}
  }
  /** Every registered account, switched off or not. */
  async accountIds(){await this.tail;return new Set(this.state.executors.map(e=>e.accountId));}
  async setProjects(accountId:string, projects:AccountProjects, expectedRevision:string){
    const parsed=nativeProjectsSchema.parse(projects);
    if(parsed.rules.some(r=>r.role!=='inherit'))throw new NativeSessionError(400,'native-use-account-settings');
    return this.serial(()=>{
      const account=summarizeNativeAccounts(this.state).accounts.find(a=>a.accountId===accountId);
      if(!account)throw new NativeSessionError(404,'native-account-not-found');
      if(account.projectsRevision!==expectedRevision)throw new NativeSessionError(409,'native-projects-changed');
      if(this.state.leases.some(l=>l.executor.accountId===accountId))throw new NativeSessionError(409,'native-executor-busy');
      const next=this.state.executors.map(e=>e.accountId===accountId?{...e,projects:structuredClone(parsed)}:e);
      const scope=(e:Executor)=>e.projects ? (!e.projects.onlySelected||e.projects.rules.length===0?null:e.projects.rules.map(r=>r.projectId)) : e.projectIds;
      if(!Object.keys(this.state.accountRouting).length)for(let i=0;i<next.length;i++)for(let j=i+1;j<next.length;j++){
        const a=next[i],b=next[j];
        if(!a.enabled||!b.enabled||(a.accountId!==accountId&&b.accountId!==accountId))continue;
        if(!a.callerIds.some(id=>b.callerIds.includes(id))&&!a.catalogCallerIds.some(id=>b.catalogCallerIds.includes(id)))continue;
        const as=scope(a),bs=scope(b);
        if(as===null||bs===null||as.some(id=>bs.includes(id))){
          const preferred=next.find(e=>e.id===this.state.preferredExecutors[a.hostId]);
          if(a.hostId!==b.hostId||!preferred?.enabled||preferred.hostId!==a.hostId)throw new NativeSessionError(409,'native-projects-ambiguous');
          const ps=scope(preferred), overlap=as===null?bs:bs===null?as:as.filter(id=>bs.includes(id));
          if((overlap===null&&ps!==null)||(overlap!==null&&ps!==null&&overlap.some(id=>!ps.includes(id)))
            ||a.callerIds.some(id=>b.callerIds.includes(id)&&!preferred.callerIds.includes(id))
            ||a.catalogCallerIds.some(id=>b.catalogCallerIds.includes(id)&&!preferred.catalogCallerIds.includes(id))
            ||a.autopilotAllowed&&b.autopilotAllowed&&!preferred.autopilotAllowed)throw new NativeSessionError(409,'native-projects-ambiguous');
        }
      }
      this.state.executors=next;
      return null;
    });
  }
  async updateAccount(value:NativeAccountUpdate,by?:NativeManagementActor){
    const input=nativeAccountUpdateSchema.parse(value);
    return this.serial(()=>{
      if(input.expectedRevision!==this.selectionRevision())throw new NativeSessionError(409,'native-selection-changed');
      return this.applyUpdate(input,by);
    });
  }
  /** `machines` changes every executor of the account at once, as one switch does for other providers. */
  private applyUpdate(input:Omit<NativeAccountUpdate,'expectedRevision'>&{machines?:{enabled?:boolean;autopilotAllowed?:boolean}},by?:NativeManagementActor){
      const group=this.state.executors.filter(e=>e.accountId===input.accountId);
      if(!group.length)throw new NativeSessionError(404,'native-account-not-found');
      if(input.executor&&!group.some(e=>e.id===input.executor!.id))throw new NativeSessionError(403,'native-executor-denied');
      const waits=(e:Executor)=>!e.enabled&&this.unchecked(e.accountId,e.hostId);
      if(input.executor?.enabled?waits(group.find(e=>e.id===input.executor!.id)!):input.machines?.enabled===true&&group.every(waits))
        throw new NativeSessionError(409,'native-machine-unchecked');
      const reducesCapacity=input.maxConcurrentSessions!==undefined&&input.maxConcurrentSessions<this.accountCapacity(input.accountId);
      // Never shrink a promised reserve silently: the owner reduces it first.
      if(reducesCapacity&&input.maxConcurrentSessions!<=(this.reserve.get(input.accountId)?.reservedSlots??0))throw new NativeSessionError(409,'native-reserve-exceeds-capacity');
      if(reducesCapacity&&this.state.leases.some(l=>l.executor.accountId===input.accountId))throw new NativeSessionError(409,'native-executor-busy');
      const previous=this.routing(group.find(e=>this.state.preferredExecutors[e.hostId]===e.id)??group[0]);
      const routing={...previous,role:input.role??previous.role,priority:input.priority??previous.priority,...(input.label?{label:input.label}:{})};
      const next=this.state.executors.map(e=>e.accountId!==input.accountId?e:{...e,
        ...(input.projects?{projects:structuredClone(input.projects)}:{}),
        ...(input.executor?.id===e.id?{
          ...(input.executor.enabled!==undefined?{enabled:input.executor.enabled}:{}),
          ...(input.executor.autopilotAllowed!==undefined?{autopilotAllowed:input.executor.autopilotAllowed}:{}),
        }:{}),
        ...input.machines,
        ...(input.machines?.enabled&&waits(e)?{enabled:false}:{}),
      });
      if((input.maxConcurrentSessions===undefined&&input.cap===undefined&&!input.machines)||input.role!==undefined||input.priority!==undefined||input.label!==undefined||input.projects||input.executor){
        this.state.accountRouting={...this.state.accountRouting,[input.accountId]:routing};
      }
      if(input.maxConcurrentSessions!==undefined){
        const concurrency={...this.state.accountConcurrency,[input.accountId]:input.maxConcurrentSessions};
        if(input.maxConcurrentSessions===1)delete concurrency[input.accountId];
        this.storeConcurrency(concurrency);
      }
      // Busy or not: a running session goes on, the next start meets the new cap.
      if(input.cap)this.caps.set(input.accountId,{...input.cap});
      else if(input.cap===null)this.caps.delete(input.accountId);
      group.forEach(before=>this.recordSwitches(before,next.find(e=>e.id===before.id)!,by));
      this.state.executors=next;
      // A session keeps a copy of its executor. It goes on under the new settings; the next start meets them.
      for(const lease of this.state.leases)if(lease.executor.accountId===input.accountId)
        lease.executor=structuredClone(next.find(e=>e.id===lease.executor.id)??lease.executor);
      this.writePending=true;
      return null;
  }
  private patchSettings(accountId:string,patch:NativeSettings){
    const next=Object.fromEntries(Object.entries({...this.settings.get(accountId),...patch}).filter(([,value])=>value!==undefined)) as NativeSettings;
    if(Object.keys(next).length)this.settings.set(accountId,next);else this.settings.delete(accountId);
  }
  hasAccount(accountId:string){return this.registered(accountId);}
  /** Everything below changes one account and answers with it, the way the calls for other providers do. */
  private change(accountId:string,apply:(account:NativeAccountSummary)=>void):Promise<Account|null>{
    return this.serial(()=>{
      if(!this.registered(accountId))return null;
      apply(this.summary(accountId));
      this.writePending=true;
      return this.asAccount(accountId);
    });
  }
  private summary(accountId:string){return this.accountsView().accounts.find(account=>account.accountId===accountId)!.summary!;}
  private asAccount(accountId:string):Account{
    const {id,provider,kind,label,email,accountUuid,subscriptionType,rateLimitTier,enabled,autopilotAllowed,priority,createdAt,lastUsedAt,lastUsedHostId,role,cap,policy,
      weeklyBudget,projects,drainOnce,drainAllProjects}=this.summary(accountId);
    return {id,provider,kind,label,email,accountUuid,subscriptionType,rateLimitTier,enabled,autopilotAllowed,priority,createdAt,lastUsedAt,lastUsedHostId,role,cap,projects,drainOnce,
      ...(policy?{policy}:{}),...(weeklyBudget?{weeklyBudget}:{}),...(drainAllProjects?{drainAllProjects}:{})};
  }
  account(accountId:string){return this.serial(()=>this.registered(accountId)?this.asAccount(accountId):null);}
  /** An account that is on already stays as it is: a machine that the owner switched off on its own is not switched on. */
  setEnabled(accountId:string,enabled:boolean,by?:NativeManagementActor){return this.change(accountId,account=>{
    if(account.enabled!==enabled)this.applyUpdate({accountId,machines:{enabled}},by);
  });}
  setRole(accountId:string,role:Account['role']){return this.change(accountId,()=>{this.applyUpdate({accountId,role});});}
  setPriority(accountId:string,priority:number){return this.change(accountId,()=>{this.applyUpdate({accountId,priority:nativePriority(priority)});});}
  setCap(accountId:string,cap:Account['cap']){return this.change(accountId,()=>{this.applyUpdate({accountId,cap});});}
  setAutopilotAllowed(accountId:string,autopilotAllowed:boolean,expected:boolean){return this.change(accountId,account=>{
    if(account.autopilotAllowed!==expected)throw new NativeSessionError(409,'native-selection-changed');
    this.applyUpdate({accountId,machines:{autopilotAllowed}});
  });}
  setAccountProjects(accountId:string,projects:AccountProjects,expected?:AccountProjects|null){
    const parsed=nativeProjectsSchema.parse(projects);
    return this.change(accountId,account=>{
      if(expected!==undefined&&JSON.stringify(account.projects??null)!==JSON.stringify(expected))throw new NativeSessionError(409,'native-projects-changed');
      this.applyUpdate({accountId,projects:parsed});
    });
  }
  setPolicy(accountId:string,policy:AccountPolicy|undefined){
    const parsed=accountPolicySchema.optional().parse(policy);
    return this.change(accountId,()=>{this.patchSettings(accountId,{policy:parsed});});
  }
  setWeeklyBudget(input:WeeklyBudgetChange){return this.change(input.accountId,account=>{
    const {windows}=this.quotaVerdict(input.accountId);
    this.patchSettings(input.accountId,{weeklyBudget:changeWeeklyBudget({...this.asAccount(account.id),weeklyBudget:this.settings.get(account.id)?.weeklyBudget},
      nativeAccountQuota(account.id,windows),input,this.now())});
  });}
  setDrainOnce(accountId:string,enabled:boolean,allProjects=false){return this.change(accountId,()=>{this.patchSettings(accountId,{drain:enabled?{allProjects}:undefined});});}
  /** The official client never tells the address of its account, so the owner writes it down. */
  setEmail(accountId:string,email:string|null,expected?:string|null){
    const parsed=z.string().trim().email().max(254).nullable().parse(email);
    return this.change(accountId,account=>{
      if(expected!==undefined&&account.email!==expected)throw new NativeSessionError(409,'native-selection-changed');
      this.patchSettings(accountId,{email:parsed});
    });
  }
  reorder(accountIds:string[]){return this.serial(()=>{
    const accounts=new Set(this.state.executors.map(e=>e.accountId));
    if(new Set(accountIds).size!==accountIds.length||accounts.size!==accountIds.length||accountIds.some(accountId=>!accounts.has(accountId)))
      throw new Error('Include every account for this provider exactly once. Refresh the account list and try again.');
    accountIds.forEach((accountId,index)=>{this.applyUpdate({accountId,priority:index+1});});
  });}
  /** Who switched a registered executor or its automation on or off, and when. */
  private recordSwitches(before:Executor|undefined,after:Executor,by:NativeManagementActor={origin:'bb-client'}){
    if(!before)return;
    const about={accountId:after.accountId,executorId:after.id,hostId:after.hostId,...(by.threadId?{threadId:by.threadId}:{})};
    if(before.enabled!==after.enabled)
      this.announce.push(this.recordManagement({action:'executor-enabled-update',...about,enabled:{from:before.enabled,to:after.enabled}},by.origin));
    if(before.autopilotAllowed!==after.autopilotAllowed)
      this.announce.push(this.recordManagement({action:'executor-autopilot-update',...about,allowed:{from:before.autopilotAllowed,to:after.autopilotAllowed}},by.origin));
  }
  private storeConcurrency(value:Record<string,number>){
    if(Object.keys(value).length)this.state.accountConcurrency=value;
    else delete this.state.accountConcurrency;
  }
  /** Slot settings and the cap last as long as some executor uses the account. */
  private pruneSlots(){
    const used=(accountId:string)=>this.state.executors.some(e=>e.accountId===accountId);
    this.storeConcurrency(Object.fromEntries(Object.entries(this.state.accountConcurrency??{}).filter(([accountId])=>used(accountId))));
    for(const map of [this.reserve,this.caps,this.settings,this.usage])for(const accountId of map.keys())if(!used(accountId))map.delete(accountId);
  }
  private accountCapacity(accountId:string){
    const concurrency=this.state.accountConcurrency;
    return concurrency&&Object.hasOwn(concurrency,accountId)?concurrency[accountId]!:1;
  }
  /** Slots of an account that ordinary leases never take. At least one always remains for them. */
  private reservedSlots(accountId:string){
    const policy=this.reserve.get(accountId);
    return policy?.priorityThreadIds.length?Math.min(policy.reservedSlots,this.accountCapacity(accountId)-1):0;
  }
  /** Read from the identity the pool token proved and the stored list, on every
   * decision. Nothing a client sends can claim it, and a caller without a thread,
   * an autopilot run, a catalog read and a diagnostic never have it. */
  private isPriority(lease:Pick<Lease,'kind'|'executor'|'caller'>){
    return lease.kind==='task'&&lease.caller.purpose===undefined&&lease.caller.threadId!==undefined&&
      this.reserve.get(lease.executor.accountId)?.priorityThreadIds.includes(lease.caller.threadId)===true;
  }
  /** The limit this lease meets in its lane: the whole account for a priority
   * thread, otherwise the share without the reserve. Ordinary leases never grow past
   * that share, so priority leases that hold a slot and free slots together are at least the
   * reserve: while fewer priority leases than that hold one, the next one finds a slot.
   * `used` counts an unconfirmed session too: nobody knows that its process has ended. */
  private occupancy(lease:Pick<Lease,'kind'|'executor'|'caller'>,lane:readonly Held[]){
    const holding=lane.filter(l=>l.state!=='queued');
    const count=(leases:readonly Held[],capacity:number)=>({used:leases.length,active:leases.filter(l=>l.state==='active').length,capacity});
    if(lease.kind==='catalog')return count(holding,1);
    const {accountId}=lease.executor;
    const total=this.accountCapacity(accountId),reserved=this.reservedSlots(accountId);
    if(!reserved||holding.length>=total||this.isPriority(lease))return count(holding,total);
    return count(holding.filter(l=>!this.isPriority(l)),total-reserved);
  }
  /** Places in the lease table kept for reserved slots that priority threads can
   * still claim, one per thread: a full queue of ordinary waiters must not turn them away. */
  private unclaimedReserve(){
    let places=0;
    for(const [accountId,{priorityThreadIds}] of this.reserve){
      const claimed=this.state.leases.filter(l=>l.executor.accountId===accountId&&this.isPriority(l)).length;
      places+=Math.max(0,Math.min(this.reservedSlots(accountId),priorityThreadIds.length)-claimed);
    }
    return Math.min(places,MAX_LEASES/2);
  }
  /** Bounded, classification-only view of why a lease is not active.
   * Mirrors the admission lane logic; never includes host, thread or caller data. */
  private queueView(lease:Pick<Lease,'kind'|'executor'|'caller'>&Partial<Pick<Lease,'state'|'createdAt'>>,leases:readonly Held[]=this.state.leases):NativeAdmissionView{
    const same=leases.filter(l=>l.executor.accountId===lease.executor.accountId);
    const catalog=lease.kind==='catalog';
    const lane=same.filter(l=>(l.kind==='catalog')===catalog);
    const {used,active,capacity}=this.occupancy(lease,lane);
    const uncertain=same.filter(l=>l.state==='uncertain').length;
    const diagnostic=same.filter(l=>l.kind==='diagnostic'&&l.state==='active').length;
    // An exclusive hold blocks even with free capacity; a full lane blocks before queue
    // order matters. Without a running session in it, only a confirmed stop makes room.
    const stopUnconfirmed=lease.state==='uncertain'||lane.some(l=>l.state==='uncertain'&&sameChat(l,lease))||(used>=capacity&&active===0);
    const reason:NativeWaitReason=exclusiveHold(lease,same)??(stopUnconfirmed?'uncertain':used>=capacity?'account-capacity':'queued-ahead');
    const {state,createdAt}=lease,pause=state!==undefined&&createdAt!==undefined&&this.pausedLease({...lease,state,createdAt})?this.pauses.active(lease.executor.hostId):null;
    return {reason:pause?'paused':reason,active,capacity,uncertain,diagnostic,...(pause?{pausedUntil:pause.until}:{})};
  }
  async accounts(includeWaitReasons=false,projectId?:string){
    return this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      return this.accountsView(includeWaitReasons,projectId);
    });
  }
  /** Runs a change that must not meet a starting session: no lease is admitted until it ends.
   * The callback must not call this class again, because it already holds the queue. */
  holdAdmission<T>(run:(accounts:NativeAccounts)=>Promise<T>):Promise<T>{
    return this.enqueue(()=>run(this.accountsView()));
  }
  // Read-only: project the post-sweep view without sweeping or persisting.
  // An expired active lease is already a blocker (uncertain), an expired
  // waiter is already gone.
  private accountsView(includeWaitReasons=false,projectId?:string):NativeAccounts&{selectionRevision:string}{
    const now=this.now();
    // Check each executor before grouping: one account may have several
    // machines with different legacy project lists or project rules.
    const executors=projectId===undefined?this.state.executors:this.state.executors.filter(e=>
      this.state.managed&&e.enabled&&this.permitsProject(e,projectId));
    const projected=this.state.leases
      .filter(lease=>lease.state!=='queued'||lease.deadline>now)
      .map(lease=>({id:lease.id,sessionId:lease.sessionId,executorId:lease.executor.id,kind:lease.kind,
        state:lease.state==='active'&&lease.deadline<=now?'uncertain' as const:lease.state,
        createdAt:lease.createdAt,executor:lease.executor,caller:lease.caller,unlock:lease.unlock}));
    // Only a reason may reflect shared blockers. Never count or serialize
    // the other projects' leases, even when they occupy the same account.
    const leases=projectId===undefined?projected:projected.filter(l=>
      l.caller.projectId===projectId&&executors.some(e=>e.id===l.executor.id&&e.accountId===l.executor.accountId));
    const view=summarizeNativeAccounts({
      managed:this.state.managed,preferredExecutors:this.state.preferredExecutors,accountRouting:this.state.accountRouting,
      ...(this.state.accountConcurrency?{accountConcurrency:this.state.accountConcurrency}:{}),
      reservedSlots:accountId=>this.reservedSlots(accountId),
      executors,leases:includeWaitReasons?leases.map(lease=>lease.state==='queued'
        ? {...lease,waitReason:this.guardWaiting.has(lease.id)?'guard-unavailable' as const:this.queueView(lease,projected).reason} : lease):leases,
    },()=>now);
    const accounts=view.accounts.map(account=>{
      const {accountId}=account,held=projectId===undefined&&this.heldByStop(accountId,projected);
      const row={...account,...(held?{heldByStop:true as const}:{}),...this.budgetView(accountId,undefined,projectId)};
      return {...row,summary:{...projectId===undefined?this.closedChats(accountId):{},...nativeSummary({row,settings:this.settings.get(accountId)??{},usage:this.usage.get(accountId),pool:this.poolRules(),
        proxy:this.poolHost!==null&&!this.hasOwnExit(accountId)&&executors.some(e=>e.accountId===accountId&&e.hostId===this.poolHost),now,week:this.workWeek(now)})}};
    });
    markReserves(accounts.map(({summary})=>summary),now);
    const pauses=projectId===undefined?this.pausedMachines():[];
    return {...view,accounts,...(pauses.length?{pauses}:{}),selectionRevision:this.selectionRevision()};
  }
  /** An unconfirmed diagnostic or unlock is in the way of every new chat. On a machine that unlocks by itself, any
   * unconfirmed session is, so the account stands still when all its machines are of that kind. */
  private heldByStop(accountId:string,leases:readonly Held[]){
    const own=this.state.executors.filter(e=>e.accountId===accountId),on=own.filter(e=>e.enabled),same=leases.filter(l=>l.executor.accountId===accountId);
    return (on.length?on:own).every(executor=>exclusiveHold({kind:'task',executor},same)==='uncertain');
  }
  /** With a project: as a new chat of that project meets the account, on the machine where it has the better role. */
  private budgetView(accountId:string,group?:NativeModelGroup|null,projectId?:string){
    const own=this.state.executors.filter(e=>e.accountId===accountId),permitted=projectId===undefined?[]:own.filter(e=>e.enabled&&this.permitsProject(e,projectId));
    const primary=permitted.find(e=>projectRole({projects:e.projects,role:this.routing(e).role},projectId!)==='primary');
    const executor=primary??permitted[0]??own[0]!,chat=permitted.length?{executor,projectId:projectId!,begun:false}:undefined;
    return {quotaWindows:this.quotaVerdict(accountId,chat).windows,cap:this.caps.get(accountId)??null,admission:this.accountAdmission(executor,chat,group)};
  }
  async uncertainLeases() {
    await this.tail;
    const now = this.now();
    // Reading status must not write storage. An expired active lease is already
    // a blocker and attestStopped will sweep it before applying confirmation.
    return this.state.leases.filter(lease => lease.state === 'uncertain' ||
      (lease.state === 'active' && lease.deadline <= now)).map(lease => ({
      leaseId: lease.id, executorId: lease.executor.id, kind: lease.kind,
      ageMs: Math.max(0, Math.floor(now - lease.createdAt)),
      reason: this.keptReason(lease),
    }));
  }
  // The verifier must survive a normal release, which removes the process
  // binding. Keep one bounded operation in memory, never export host PIDs.
  private warm?: {owner:string; leases:Map<string,Lease>};
  async warmStatus(owner:string, verify:NativeStopVerifier) {
    const {leases,missing}=await this.enqueue(async()=>{
      if (this.warm?.owner!==owner) this.warm={owner,leases:new Map()};
      const saved=this.warm.leases;
      const leases=this.state.leases.map(lease=>{
        const {id,caller,executor,sessionId}=lease;
        if (lease.kind!=='task' || lease.state!=='active' || lease.deadline<=this.now() ||
            !localTaskProcessScope(caller,executor) || !lease.taskProcess ||
            this.inspectThread({hostId:caller.hostId,projectId:caller.projectId!,threadId:caller.threadId!}).state!=='active')
          throw Error('Native task is busy or lacks a verifiable binding');
        const prior=saved.get(id);
        if (prior && (prior.sessionId!==sessionId || !sameCaller(prior.caller,caller) ||
            prior.executor.id!==executor.id || !sameProcess(prior.taskProcess,lease.taskProcess)))
          throw Error('Native task changed');
        if (!prior) {
          if (saved.size>=128) throw Error('Unexpected native admission');
          saved.set(id,structuredClone(lease));
        }
        return {id,sessionId,executorId:executor.id,hostId:executor.hostId,
          threadId:caller.threadId!,projectId:caller.projectId!,state:lease.state};
      });
      return {leases,missing:[...saved.values()].filter(old=>!leases.some(l=>l.id===old.id))};
    });
    const verified:string[]=[];
    for (const old of missing) {
      if (await verify(old.executor.hostId,old.taskProcess!)) verified.push(old.id);
    }
    return {leases,verified};
  }

  // Operator-only drain inventory. Match running BB turns without exporting
  // account configuration or treating a diagnostic as an idle task.
  drainStatus() {
    return this.serial(()=>({leases:this.state.leases.map(({state,kind,caller})=>({
      state,kind,threadId:caller.threadId,
    }))}));
  }

  async snapshot(){return this.serial(()=>({managed:this.state.managed,preferredExecutors:this.state.preferredExecutors,executors:this.state.executors,
    ...(this.state.accountConcurrency?{accountConcurrency:this.state.accountConcurrency}:{}),
    ...(this.reserve.size?{priorityReserve:Object.fromEntries(this.reserve)}:{}),
    leases:this.state.leases.map(({id,executor,caller,kind,state,deadline,createdAt})=>({id,executorId:executor.id,accountId:executor.accountId,hostId:executor.hostId,projectId:caller.projectId,kind,state,deadline,createdAt})),
    events:this.state.events,...(this.external.audit.length?{externalAudit:structuredClone(this.external.audit)}:{}),
    ...(this.managementAudit.length?{managementAudit:structuredClone(this.managementAudit)}:{}),budget:'unknown' as const}));}
  async attestStopped(leaseId:string){return this.serial(()=>{
    const lease=this.state.leases.find(l=>l.id===leaseId);
    if(!lease||lease.state!=='uncertain')throw new NativeSessionError(409,'native-not-uncertain');
    this.finish(lease,'attested-stopped','attested-stopped');return {released:true};
  });}
  private effectiveState(lease:Lease,now:number){
    return lease.state==='active'&&lease.deadline<=now?'uncertain' as const:lease.state;
  }
  /** Digest of the stored record as it stands after expiry. Signs of life and
   * the kept reason are not part of it: they are evaluated again on every write. */
  private leaseRevision(lease:Lease,now:number){
    return createHash('sha256').update(JSON.stringify(['native-lease/1',{...lease,state:this.effectiveState(lease,now)}])).digest('hex');
  }
  /** A positive sign that the process may still run. Absence proves nothing. */
  private liveSignal(lease:Lease,now:number):NativeLiveSignal|undefined{
    if(this.effectiveState(lease,now)!=='uncertain')return 'lease-active';
    if(lease.deadline>now)return 'lease-not-expired';
    if(lease.kind==='diagnostic'&&[...this.diagnostics.values()].some(r=>r.sessionId===lease.sessionId&&!r.finished))return 'probe-running';
    if(this.unlockJobs.has(lease.id))return 'unlock-running';
    const seen=this.contact.get(lease.id);
    if(seen!==undefined&&now-seen<NATIVE_OWNER_QUIET_MS)return 'owner-contact';
    // The latest verdict counts for as long as it is the latest; an earlier one
    // outlives a later answer that merely failed to see the process.
    const reason=this.kept.get(lease.id);
    if(reason!==undefined&&LIVE_KEPT_REASONS.has(reason))return reason as NativeLiveSignal;
    const verdict=this.liveVerdict.get(lease.id);
    if(verdict&&now-verdict.at<NATIVE_LIVE_VERDICT_HOLD_MS)return verdict.signal;
    // Contact is kept in memory only: after a restart a running owner needs a moment to show up.
    return now-this.startedAt<NATIVE_OWNER_QUIET_MS?'restart-grace':undefined;
  }
  private recordManagement(fields:DistributiveOmit<NativeManagementAudit,'at'|'origin'>,origin:NativeManagementAudit['origin']='bb-client'){
    const now=this.now();
    const entry=nativeManagementAuditSchema.parse({...fields,at:now,origin});
    let entries=[...this.managementAudit.filter(e=>e.at>now-RETENTION_MS).slice(-(NATIVE_MANAGEMENT_AUDIT-1)),entry];
    // The oldest entries give way; the entry being recorded always fits on its own.
    while(entries.length>1&&Buffer.byteLength(JSON.stringify({entries}))>NATIVE_MANAGEMENT_AUDIT_BYTES)entries=entries.slice(1);
    this.managementAudit=entries;
    this.managementAuditDirty=true;
    return entry;
  }
  private accountLabel(executor:Executor){
    return (Object.hasOwn(this.state.accountRouting,executor.accountId)?this.state.accountRouting[executor.accountId]?.label:undefined)??executor.label;
  }
  private describeLease(lease:Lease,now:number):NativeLeaseDetail{
    const label=this.accountLabel(lease.executor),live=this.liveSignal(lease,now);
    return {leaseId:lease.id,accountId:lease.executor.accountId,...(label?{accountLabel:label}:{}),executorId:lease.executor.id,
      executorHostId:lease.executor.hostId,kind:lease.kind,phase:this.effectiveState(lease,now),caller:structuredClone(lease.caller),
      ageMs:Math.max(0,Math.floor(now-lease.createdAt)),reason:this.keptReason(lease),...(live?{live}:{}),revision:this.leaseRevision(lease,now)};
  }
  /** Read-only view of one lease for the release dialog. Never sweeps or writes. */
  async leaseDetail(leaseId:string):Promise<NativeLeaseDetail|null>{
    return this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      const now=this.now();
      const lease=this.state.leases.find(l=>l.id===leaseId&&(l.state!=='queued'||l.deadline>now));
      return lease?this.describeLease(lease,now):null;
    });
  }
  /** Releases exactly one uncertain lease on the owner's word. The ordinary host
   * check runs first; a stop it proves is reported as verified. Nothing here
   * stops a process, and no request can name more than one lease. */
  async releaseUncertain(value:unknown,verify:NativeStopVerifier):Promise<NativeReleaseUncertainResult>{
    const input=nativeReleaseUncertainInputSchema.parse(value);
    const refusal=(now:number):NativeReleaseUncertainResult|{lease:Lease}=>{
      const lease=this.state.leases.find(l=>l.id===input.leaseId&&(l.state!=='queued'||l.deadline>now));
      if(!lease)return {state:'refused',code:'lease-gone'};
      if(lease.executor.accountId!==input.accountId||lease.executor.id!==input.executorId)return {state:'refused',code:'lease-mismatch'};
      if(this.leaseRevision(lease,now)!==input.expectedRevision)return {state:'refused',code:'lease-changed'};
      if(this.effectiveState(lease,now)!=='uncertain')return {state:'refused',code:'not-uncertain',live:'lease-active'};
      return {lease};
    };
    // A wrong or stale request is refused before any host is asked anything.
    const early=await this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      return refusal(this.now());
    });
    if('state' in early)return early;
    const checked=await this.checkStopped(input.leaseId,verify);
    if(checked.state==='released')return {state:'released',mode:'verified'};
    return this.serial<NativeReleaseUncertainResult>(()=>{
      // Identity, state and signs of life are decided again inside the write lane.
      const now=this.now();
      const current=refusal(now);
      if('state' in current)return current;
      const {lease}=current;
      const live=this.liveSignal(lease,now);
      if(live)return {state:'refused',code:'process-alive',live};
      // Another check of this lease has not answered yet and may still show a running process.
      if(this.reconcileClosed||this.checking.get(lease.id))return {state:'refused',code:'check-running'};
      const entry=this.recordManagement({action:'lease-emergency-release',leaseId:lease.id,accountId:lease.executor.accountId,
        executorId:lease.executor.id,hostId:lease.executor.hostId,callerId:lease.caller.hostId,projectId:lease.caller.projectId,
        kind:lease.kind,ageMs:Math.max(0,Math.floor(now-lease.createdAt)),reason:this.keptReason(lease)});
      this.finish(lease,'attested-stopped','attested-stopped');
      this.announce.push(entry);
      return {state:'released',mode:'emergency'};
    });
  }
  // Flush inside the write lane after the store accepted the change.
  private announce:NativeManagementAudit[]=[];
  private flushAnnouncements(){
    const entries=this.announce.splice(0);
    for(const entry of entries){try{this.onManagementAudit(structuredClone(entry));}catch{/* Diagnostics cannot alter a lease. */}}
  }
  /** Caller and project combinations in which several executors match and the
   * real selection picks none. Evaluated with the selection itself, not a model of it. */
  private ambiguousChoices(executors:Executor[],callers:Iterable<string>,hostId:string){
    const projects=new Set<string>([ANY_PROJECT]);
    for(const e of executors){for(const p of e.projectIds)projects.add(p);for(const r of e.projects?.rules??[])projects.add(r.projectId);}
    const found=new Set<string>();
    const judge=(key:string,matches:Executor[],projectId:string|null)=>{if(matches.length>1&&this.pick(matches,projectId)===null)found.add(key);};
    const catalog=executors.filter(e=>e.enabled&&e.hostId===hostId&&e.catalogCallerIds.length>0);
    judge('catalog',catalog,null);
    for(const projectId of projects){
      judge(`catalog ${projectId}`,catalog.filter(e=>this.permitsProject(e,projectId)),projectId);
      for(const callerId of callers)for(const purpose of [undefined,'autopilot'] as const)
        judge(`task ${callerId} ${projectId} ${purpose??''}`,executors.filter(e=>this.allowed(e,{hostId:callerId,projectId,...(purpose?{purpose}:{})})),projectId);
    }
    return found;
  }
  private callersRevision(executor:Executor){
    return createHash('sha256').update(JSON.stringify(['native-executor-callers/1',executor])).digest('hex');
  }
  private describeCallers(executor:Executor,now:number):NativeExecutorCallers{
    const leases={active:0,queued:0,uncertain:0};
    for(const lease of this.state.leases){
      if(lease.executor.id!==executor.id||(lease.state==='queued'&&lease.deadline<=now))continue;
      leases[this.effectiveState(lease,now)]++;
    }
    return {accountId:executor.accountId,executorId:executor.id,hostId:executor.hostId,callerIds:[...executor.callerIds],
      catalogCallerIds:[...executor.catalogCallerIds],leases,revision:this.callersRevision(executor)};
  }
  /** Read-only: the two caller lists of one executor and nothing else of it. */
  async executorCallers(accountId:string,executorId:string):Promise<NativeExecutorCallers|null>{
    return this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      const executor=this.state.executors.find(e=>e.id===executorId&&e.accountId===accountId);
      return executor?this.describeCallers(executor,this.now()):null;
    });
  }
  /** Replaces the two caller lists of one executor. Every other setting of the
   * executor, every other executor and all routing rules stay as stored. */
  async updateCallers(value:unknown):Promise<NativeCallersUpdateResult>{
    const input=nativeCallersUpdateInputSchema.parse(value);
    return this.serial<NativeCallersUpdateResult>(()=>{
      const index=this.state.executors.findIndex(e=>e.id===input.executorId&&e.accountId===input.accountId);
      const executor=this.state.executors[index];
      if(!executor)return {state:'refused',code:'executor-not-found'};
      if(this.callersRevision(executor)!==input.expectedRevision)return {state:'refused',code:'executor-changed'};
      // A lease carries a copy of its executor; changing the record under it would strand the session.
      const {leases}=this.describeCallers(executor,this.now());
      if(leases.active+leases.queued+leases.uncertain>0)return {state:'refused',code:'executor-busy',leases};
      const task=diffCallers(executor.callerIds,input.callerIds),catalog=diffCallers(executor.catalogCallerIds,input.catalogCallerIds);
      const added={callerIds:task.added,catalogCallerIds:catalog.added},removed={callerIds:task.removed,catalogCallerIds:catalog.removed};
      if(!task.added.length&&!task.removed.length&&!catalog.added.length&&!catalog.removed.length)return {state:'refused',code:'unchanged'};
      const next=nativeExecutorSchema.parse({...executor,callerIds:[...input.callerIds],catalogCallerIds:[...input.catalogCallerIds]});
      const executors=this.state.executors.map((e,i)=>i===index?next:e);
      // The same aim as the project invariant in setProjects, for either routing
      // mode: a caller that had one executor must not end up with none because
      // two now match and neither wins. Ambiguity that existed before is not judged.
      const callers=new Set([...executor.callerIds,...next.callerIds]);
      const before=this.ambiguousChoices(this.state.executors,callers,executor.hostId);
      for(const choice of this.ambiguousChoices(executors,callers,executor.hostId))
        if(!before.has(choice))return {state:'refused',code:'callers-ambiguous'};
      this.state.executors=executors;
      this.announce.push(this.recordManagement({action:'executor-callers-update',accountId:next.accountId,executorId:next.id,added,removed}));
      // The stored record changed without a lease event; make the lane persist it.
      this.writePending=true;
      return {state:'saved',callers:this.describeCallers(next,this.now()),added,removed};
    });
  }
  private reserveRevision(accountId:string){
    return createHash('sha256').update(JSON.stringify(['native-priority-reserve/1',accountId,this.accountCapacity(accountId),this.reserve.get(accountId)??null])).digest('hex');
  }
  private describeReserve(accountId:string):NativePriorityReserve{
    return {accountId,maxConcurrentSessions:this.accountCapacity(accountId),reservedSlots:this.reservedSlots(accountId),
      priorityThreadIds:[...this.reserve.get(accountId)?.priorityThreadIds??[]],revision:this.reserveRevision(accountId)};
  }
  /** Read-only: the reserve of one account, with the thread list no summary carries. */
  async priorityReserve(accountId:string):Promise<NativePriorityReserve|null>{
    return this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      return this.state.executors.some(e=>e.accountId===accountId)?this.describeReserve(accountId):null;
    });
  }
  /** Which rule of the account keeps a thread from its sessions. A disabled executor may be enabled again, so it counts. */
  async threadRule(accountId:string):Promise<(projectId:string,hostId:string|null)=>'project'|'machine'|null>{
    return this.tail.then(()=>{
      const executors=this.state.executors.filter(e=>e.accountId===accountId);
      return (projectId,hostId)=>{
        const permitted=executors.filter(e=>this.permitsProject(e,projectId));
        return !permitted.length?'project':hostId===null||permitted.some(e=>e.callerIds.includes(hostId))?null:'machine';
      };
    });
  }
  /** Replaces the reserve of one account, busy or not. No session is stopped:
   * every waiting or new one meets the new limits at its next request. */
  async updatePriorityReserve(value:unknown,origin:NativeManagementAudit['origin']):Promise<NativePriorityReserveUpdateResult>{
    const {accountId,expectedRevision,reservedSlots,priorityThreadIds}=nativePriorityReserveUpdateInputSchema.parse(value);
    return this.serial<NativePriorityReserveUpdateResult>(()=>{
      if(!this.state.executors.some(e=>e.accountId===accountId))return {state:'refused',code:'account-not-found'};
      if(this.reserveRevision(accountId)!==expectedRevision)return {state:'refused',code:'reserve-changed'};
      if(reservedSlots>=this.accountCapacity(accountId))return {state:'refused',code:'reserve-exceeds-capacity'};
      const before=this.reserve.get(accountId)??{reservedSlots:0,priorityThreadIds:[]};
      const {added,removed}=diffCallers(before.priorityThreadIds,priorityThreadIds);
      if(before.reservedSlots===reservedSlots&&!added.length&&!removed.length)return {state:'refused',code:'unchanged'};
      if(priorityThreadIds.length)this.reserve.set(accountId,{reservedSlots,priorityThreadIds:[...priorityThreadIds]});
      else this.reserve.delete(accountId);
      this.announce.push(this.recordManagement({action:'priority-reserve-update',accountId,
        reservedSlots:{from:before.reservedSlots,to:reservedSlots},added,removed},origin));
      // The stored record changed without a lease event; make the lane persist it.
      this.writePending=true;
      return {state:'saved',reserve:this.describeReserve(accountId),added,removed};
    });
  }
  private inspectThread(scope:NativeThreadScope) {
    const now = this.now();
    const candidates = this.state.leases.filter(({kind,caller,state,deadline}) =>
      kind === 'task' && caller.hostId === scope.hostId &&
      (caller.projectId === null || caller.projectId === scope.projectId) &&
      (caller.threadId === undefined || caller.threadId === scope.threadId) &&
      (state !== 'queued' || deadline > now));
    if (!candidates.length) return {state:'absent' as const};
    const [lease] = candidates;
    if (candidates.length !== 1 || !lease.caller.threadId || !lease.caller.projectId ||
        lease.executor.hostId !== scope.hostId || lease.state === 'queued')
      return {state:'ambiguous' as const};
    const state = lease.state === 'uncertain' || lease.deadline <= now ? 'uncertain' : 'active';
    return {state, leaseId:lease.id} as const;
  }
  /** The account of exactly this thread, project and machine: from its lease, or
   * the last one it had. The account id is for the server and stays out of the view. */
  async threadAccount(scope:NativeThreadScope):Promise<{accountId:string;view:NativeThreadAccount}|null>{
    const [home,asking]=await Promise.all([this.storedHome(scope).catch(()=>undefined),this.asking(scope)]);
    return this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      const now=this.now(),{hostId,projectId}=scope;
      const leases=this.state.leases.filter(l=>l.state!=='queued'||l.deadline>now).map(l=>({...l,state:this.effectiveState(l,now)}));
      const order=['active','uncertain','queued'];
      const [lease]=leases.filter(({kind,caller})=>kind==='task'&&caller.hostId===hostId&&caller.projectId===projectId&&caller.threadId===scope.threadId)
        .sort((a,b)=>order.indexOf(a.state)-order.indexOf(b.state)||b.createdAt-a.createdAt);
      const last=lease?undefined:this.lastAccount(scope);
      const refusal=lease?undefined:this.refusalInForce(asking);
      const accountId=lease?.executor.accountId??refusal?.accountId??home?.accountId??last?.accountId;
      if(accountId===undefined)return null;
      // The lease, the home or the list proves that a session began: its history is with that account.
      const begun=home!==undefined&&this.registered(home.accountId);
      const pinned=lease?lease.state!=='queued'||begun||this.lastAccount(scope)!==undefined:begun||last!==undefined;
      const closed=home&&begun&&home.accountId===accountId?this.closedReason(scope,home):undefined;
      const target=home?.moved&&lease&&lease.executor.accountId!==home.accountId?
        this.state.executors.find(e=>e.accountId===home.accountId):undefined;
      const to=target&&((this.routing(target) as {label?:string}).label??target.label);
      const lost=!home?undefined:!begun?{reason:'account-removed' as const,at:home.at,pending:true}:
        home.moved?{reason:'moved' as const,at:home.moved.at,pending:true,...(to?{to}:{}),...this.movedBy(home.moved.auto)}:
        home.lost?{reason:home.lost.reason,at:home.lost.at,pending:false,...this.movedBy(home.lost.auto)}:undefined;
      const autoMove=home&&begun&&home.accountId===accountId?this.autoMoveOf(asking,home):undefined;
      const executors=this.state.executors.filter(e=>e.accountId===accountId);
      const [summary]=summarizeNativeAccounts({managed:this.state.managed,accountRouting:this.state.accountRouting,executors,leases:[]}).accounts;
      const serving=executors.find(e=>lease?e.id===lease.executor.id:this.permitsProject(e,projectId)&&e.callerIds.includes(hostId));
      const reservedSlots=this.reservedSlots(accountId),budget=summary?this.budgetView(accountId,asking.group):undefined;
      return {accountId,view:{
        phase:lease?.state??'ended',since:lease?.createdAt??last?.at??home?.at??refusal!.at,
        ...(refusal?{refused:{reason:refusal.reason,opensAt:refusal.opensAt,at:refusal.at,...(refusal.group?{group:refusal.group}:{}),...(refusal.otherFree?{otherFree:refusal.otherFree}:{})}}:{}),...(closed?{closed}:{}),...(autoMove?{autoMove:{...autoMove,...(autoMove.to?{to:{...(autoMove.to.label?{label:autoMove.to.label}:{})}}:{})}}:{}),...(pinned?{pinned}:{}),...(lost?{historyLost:lost}:{}),
        ...(lease?.state==='queued'?{waitReason:this.guardWaiting.has(lease.id)?'guard-unavailable' as const:this.queueView(lease,leases).reason}:{}),
        account:summary?{...(summary.label?{label:summary.label}:{}),
          role:serving?projectRole({projects:serving.projects,role:summary.role??'primary'},projectId):null,
          // An unconfirmed stop still holds its slot.
          used:leases.filter(l=>l.executor.accountId===accountId&&l.state!=='queued'&&l.kind!=='catalog').length,
          capacity:this.accountCapacity(accountId),...(reservedSlots?{reservedSlots}:{}),
          quotaWindows:budget!.quotaWindows,admission:budget!.admission}:null,
      }};
    });
  }
  threadRecovery(scope:NativeThreadScope) {
    return this.enqueue(async () => this.inspectThread(scope));
  }
  async checkThreadStopped(scope:NativeThreadScope, leaseId:string, verify:NativeStopVerifier) {
    const current = await this.threadRecovery(scope);
    if (current.state === 'absent') return {state:'absent' as const};
    if (current.state !== 'uncertain' || current.leaseId !== leaseId) return {state:'kept' as const};
    // Installed thread clients compare this reply as a whole; the reason stays on the operator path.
    return {state:(await this.checkStopped(leaseId, verify, scope)).state};
  }

  /** A restart cut these sessions off and nobody has claimed them since: the machines that can tell about them. */
  private unclaimed(lease:Lease){return this.awaitsOwner(lease)&&!this.contact.has(lease.id);}
  /** Asks each machine about the sessions that the restart interrupted, without waiting for their terms to end.
   * A machine that has not answered yet is not asked twice, and holds up none of the others.
   * Resolves to the number of released places; `left` is false once nothing is to be asked any more. */
  checkInterrupted(verify:NativeStopVerifier):{left:boolean;done:Promise<number>}{
    const now=this.now();
    const hosts=new Set(this.state.leases.filter(l=>this.unclaimed(l)&&reconcileBinding(l,now,true)).map(l=>l.executor.hostId));
    if(this.reconcileClosed||!hosts.size)return {left:false,done:Promise.resolve(0)};
    const asked=[...hosts].filter(hostId=>!this.askingHosts.has(hostId)).map(async hostId=>{
      this.askingHosts.add(hostId);
      try{return await this.reconcile(verify,lease=>lease.executor.hostId===hostId&&this.unclaimed(lease));}
      finally{this.askingHosts.delete(hostId);}
    });
    return {left:true,done:Promise.all(asked).then(counts=>counts.reduce((sum,count)=>sum+count,0))};
  }
  private askingHosts=new Set<string>();
  async reconcileNativeProcesses(verify:NativeStopVerifier,leaseId?:string,scope?:NativeThreadScope){
    return this.reconcile(verify,lease=>leaseId===undefined||lease.id===leaseId,leaseId,scope);
  }
  private async reconcile(verify:NativeStopVerifier,wanted:(lease:Lease)=>boolean,leaseId?:string,scope?:NativeThreadScope){
    const scopeMatches = () => {
      if (!scope) return true;
      const current = this.inspectThread(scope);
      return current.state === 'uncertain' && current.leaseId === leaseId;
    };
    const needsCheck=await this.enqueue(async()=>{
      const now=this.now();
      return scopeMatches() && this.state.leases.some(lease=>
        wanted(lease)&&
        (lease.state==='uncertain'||(lease.state==='active'&&lease.deadline<=now))&&reconcileBinding(lease,now,this.unclaimed(lease)));
    });
    if(!needsCheck||this.reconcileClosed)return 0;
    // Persist the expiry transition before taking evidence from the assigned host.
    const candidates=await this.serial(()=>{
      if (!scopeMatches()) return [];
      const now=this.now();
      return this.state.leases.flatMap(lease=>{
        const early=this.unclaimed(lease);
        const target=lease.state==='uncertain'&&wanted(lease)?reconcileBinding(lease,now,early):undefined;
        return target?[{id:lease.id,early,kind:lease.kind,sessionId:lease.sessionId,deadline:lease.deadline,
          hostId:lease.executor.hostId,binding:structuredClone(target.binding),external:target.external,
          caller:structuredClone(lease.caller),poolScope:poolScope(lease.executor)}]:[];
      });
    });
    if(this.reconcileClosed)return 0;
    // Counted until the answer is applied, so a release without proof cannot overtake it.
    for(const {id} of candidates)this.checking.set(id,(this.checking.get(id)??0)+1);
    try{
      const results=await Promise.allSettled(candidates.map(async(candidate):Promise<NativeKeptReason|null>=>{
        if(!candidate.external)return await verify(candidate.hostId,{...candidate.binding})===true?null:'stop-unconfirmed';
        if(!('unit' in candidate.binding))return 'no-binding';
        // Only a well-formed verdict from the assigned host counts.
        const verdict=nativeExternalTaskVerdictSchema.safeParse(await this.verifyExternalTask(candidate.hostId,
          {...candidate.binding,leaseId:candidate.id,sessionId:candidate.sessionId,poolScope:candidate.poolScope}));
        if(!verdict.success)return 'host-unavailable';
        return verdict.data.verdict==='kept'?verdict.data.reason:null;
      }));
      const outcomes=new Map(candidates.map((candidate,index)=>{
        const result=results[index];
        return [candidate.id,{candidate,reason:result.status==='fulfilled'?result.value:'host-unavailable' as const}] as const;
      }));
      if(!outcomes.size||this.reconcileClosed)return 0;
      const apply=()=>{
        if(this.reconcileClosed || !scopeMatches())return 0;
        let released=0;
        const now=this.now();
        for(const lease of [...this.state.leases]){
          const outcome=outcomes.get(lease.id);
          if(!outcome)continue;
          const {candidate:evidence,reason}=outcome;
          // Before the end of its term only a proven stop counts, and only while the owner stays silent: any other
          // answer changes nothing. A claim need not move the deadline, so the deadline alone would not show it.
          if(evidence.early&&(reason!==null||this.contact.has(lease.id)))continue;
          // The lease must still be the one the host was asked about.
          const target=reconcileBinding(lease,now,evidence.early);
          if(lease.state!=='uncertain'||lease.kind!==evidence.kind||lease.sessionId!==evidence.sessionId||
            lease.deadline!==evidence.deadline||lease.executor.hostId!==evidence.hostId||!sameCaller(lease.caller,evidence.caller)||
            poolScope(lease.executor)!==evidence.poolScope||!target||target.external!==evidence.external||
            !sameProcess(target.binding,evidence.binding)){this.keep(lease,'lease-changed');continue;}
          if(reason!==null){this.keep(lease,reason);continue;}
          this.finish(lease,'released',evidence.external?'recovered':'released');
          released++;
        }
        return released;
      };
      // Only a release needs the store; a kept lease records its reason in memory.
      return await ([...outcomes.values()].some(outcome=>outcome.reason===null)?this.serial(apply):this.enqueue(async()=>apply()));
    }finally{
      for(const {id} of candidates){
        const left=(this.checking.get(id)??1)-1;
        if(left>0)this.checking.set(id,left);else this.checking.delete(id);
      }
    }
  }

  async checkStopped(leaseId:string,verify:NativeStopVerifier,scope?:NativeThreadScope){
    if(await this.reconcileNativeProcesses(verify,leaseId,scope))return {state:'released' as const};
    return this.enqueue(async():Promise<{state:'kept';reason?:NativeKeptReason}|{state:'absent'}>=>{
      const lease=this.state.leases.find(candidate=>candidate.id===leaseId);
      const present = scope ? this.inspectThread(scope).state !== 'absent' : lease!==undefined;
      if(!present)return {state:'absent'};
      return {state:'kept',...(lease?{reason:this.keptReason(lease)}:{})};
    });
  }

  private async noteStaleLaunch(caller:NativeCaller,input:{kind:string;executorId:string},error:unknown){
    const {threadId}=caller;
    if(threadId===undefined||input.kind!=='task'||!(error instanceof NativeSessionError)||
      !['native-chat-account-moved','native-executor-denied'].includes(error.code))return;
    const current=await this.executorFor(caller).catch(()=>null);
    if(current!==null&&current!==input.executorId)this.onStaleLaunch(threadId);
  }
  admissionCheck: (activePoll?:()=>boolean) => void = () => {};
  async request(caller:NativeCaller,raw:unknown,diagnosticToken?:string,taskProcess?:NativeTaskProcess,
    http?:{signal:AbortSignal;started:number;onCheck:(checkId:string)=>void;stopsIfIdle?:boolean;longLease?:boolean;
      linkPause?:LinkPause;quotaReading?:string;model?:string}):Promise<NativeReply>{
    const input=nativeRequestSchema.parse(raw);
    const run=(budget?:PollBudget)=>this.handleRequest(caller,input,diagnosticToken,true,taskProcess,budget,http?.quotaReading,http?.model,http?.linkPause);
    if(input.action==='acquire')return run().then(reply=>this.noteQueue(reply),error=>{void this.noteStaleLaunch(caller,input,error);throw error;});
    if(input.action!=='poll')return run();
    const lease=this.owned(caller,input.leaseId);
    this.stoppable.set(lease.id,http?.stopsIfIdle===true);
    const active=lease.kind==='task'&&((lease.state==='active'&&lease.deadline>this.now())||this.awaitsOwner(lease)||
      this.returns(lease,http?.linkPause))&&!diagnosticToken;
    // A check must not outlive the lease it is for: the answer would be about a lease that is gone.
    const deadline=Math.min((http?.started??performance.now())+(active?NATIVE_POLL_MS:NATIVE_REQUEST_MS),
      active?performance.now()+this.claimableUntil(lease)-this.now():Infinity);
    const pausable=this.linkPauses.has(lease.id),term=lease.deadline,late=term<=this.now();
    const suspended=http?.linkPause?.suspended===true&&sameProcess(lease.taskProcess,http.linkPause.process);
    const revoked=new AbortController();
    const watchers=this.pollingLeases.get(lease.id)??new Set<AbortController>();
    watchers.add(revoked);this.pollingLeases.set(lease.id,watchers);
    try{
      const signal=http?AbortSignal.any([http.signal,revoked.signal]):revoked.signal;
      const reply=await withNativeDeadline(deadline,signal,
        ()=>revoked.signal.reason??new GuardRequiredError('agy',true,'timeout'),
        budget=>run({...budget,active,renews:active&&lease.state==='active'&&lease.deadline>this.now(),longLease:http?.longLease,onCheck:http?.onCheck}));
      if(pausable&&reply.state==='active')this.pauseOutcomes.confirmed(lease,term,suspended);
      return this.noteQueue(reply);
    }catch(error){
      if(lease.state==='queued'&&error instanceof NativeSessionError)this.queueTrace.refused(lease.id,error.code);
      if(pausable&&active&&suspended&&error instanceof GuardRequiredError&&error.code==='VPN_GUARD_BLOCKED')this.pauseOutcomes.refused(lease,term);
      if(late&&!suspended&&error instanceof NativeSessionError&&error.code==='native-stop-unconfirmed')this.pauseOutcomes.notSuspended(lease.id);
      throw error;
    }finally{
      watchers.delete(revoked);
      if(!watchers.size&&this.pollingLeases.get(lease.id)===watchers)this.pollingLeases.delete(lease.id);
    }
  }
  private async handleRequest(caller:NativeCaller,input:z.infer<typeof nativeRequestSchema>,diagnosticToken:string|undefined,allowDrainPoll:boolean,taskProcess?:NativeTaskProcess,budget?:PollBudget,quotaReading?:string,model?:string,linkPause?:LinkPause):Promise<NativeReply>{
    if(taskProcess&&(input.action!=='acquire'||input.kind!=='task'||diagnosticToken))
      throw new NativeSessionError(403,'native-task-process-denied');
    if(input.action==='acquire'&&input.catalogProcess&&input.kind!=='catalog')
      throw new NativeSessionError(400,'native-catalog-process-only');
    // A client that still polls its own lease is running, whatever the lease state.
    if(input.action==='poll'||input.action==='unlock-start'){
      const own=this.state.leases.find(l=>l.id===input.leaseId&&sameCaller(l.caller,caller));
      if(own)this.contact.set(own.id,this.now());
    }else if(input.action==='acquire'){
      // An idempotent retry may be waiting on admission I/O during a release.
      const own=this.state.leases.find(l=>l.sessionId===input.sessionId&&sameCaller(l.caller,caller));
      if(own)this.contact.set(own.id,this.now());
    }
    const activePoll=allowDrainPoll&&input.action==='poll'?()=>{
      const lease=this.owned(caller,input.leaseId);
      return (lease.state==='active'&&lease.deadline>this.now())||this.awaitsOwner(lease)||this.returns(lease,linkPause);
    }:undefined;
    if(input.action!=='release'&&input.action!=='unlock-cancel')this.admissionCheck(activePoll);
    if(diagnosticToken&&(input.action==='unlock-start'||input.action==='unlock-cancel'))throw new NativeSessionError(403,'native-diagnostic-only');
    if(input.action==='unlock-start')return this.startUnlock(caller,input.leaseId);
    if(input.action==='unlock-cancel')return this.cancelUnlock(caller,input.leaseId);
    const diagnostic=input.action==='acquire'?input.kind==='diagnostic':('leaseId' in input&&this.state.leases.some(l=>l.id===input.leaseId&&l.kind==='diagnostic'));
    const reservation=diagnosticToken?this.diagnostics.get(createHash('sha256').update(diagnosticToken).digest('hex')):undefined;
    if(diagnostic&&(!reservation||!sameCaller(reservation.caller,caller)||
      (input.action!=='release'&&reservation.deadline<=this.now())))throw new NativeSessionError(403,'native-diagnostic-denied');
    if(diagnostic&&'leaseId' in input&&this.owned(caller,input.leaseId).sessionId!==reservation?.sessionId)throw new NativeSessionError(403,'native-diagnostic-denied');
    if(reservation&&!diagnostic)throw new NativeSessionError(403,'native-diagnostic-only');
    let checkedHost:string|undefined;
    let guardPending:GuardRequiredError|undefined;
    let startsOn:string|undefined;
    let group:NativeModelGroup|null|undefined;
    // A session that waits has not begun, also when its client repeats the acquire.
    const begun=()=>this.state.leases.some(l=>l.state!=='queued'&&sameCaller(l.caller,caller)&&
      (input.action==='acquire'?l.sessionId===input.sessionId:l.id===input.leaseId));
    if(input.action!=='release'){
      if(!this.state.managed)throw new NativeSessionError(503,'native-not-managed');
      const previous=input.action==='poll'?this.owned(caller,input.leaseId):undefined;
      const executor=input.action==='acquire'?this.state.executors.find(e=>e.id===input.executorId):previous!.executor;
      if((input.action==='acquire'?input.kind:previous!.kind)==='task'&&!begun()&&executor){
        const home=await this.threadHome(caller);
        if(!this.allowed(executor,caller)&&home?.accountId===executor.accountId){
          this.noteRefusal(caller,executor.accountId,{reason:'account-unavailable',opensAt:null});
          throw new NativeSessionError(403,'native-chat-account-unavailable');
        }
        this.assertNotMoved(home,executor.accountId);
        startsOn=executor.accountId;
        if(!previous||!this.leaseGroups.has(previous.id))({group}=await this.asking(caller,model));
      }
      if(!executor||!this.mayGoOn(executor,caller,input.action==='acquire'?input:previous!,begun(),input.action==='acquire'?quotaReading:undefined))throw new NativeSessionError(403,'native-executor-denied');
      if(taskProcess&&!localTaskProcessScope(caller,executor)&&!(externalTaskScope(caller,executor)&&'unit' in taskProcess))
        throw new NativeSessionError(403,'native-task-process-denied');
      checkedHost=executor.hostId;
      // Do network I/O outside the serialization lane, then repeat policy below.
      try{await this.admit(checkedHost,caller,budget);}
      catch(error){
        if(!allowDrainPoll||diagnostic||!(error instanceof GuardRequiredError)||error.code!=='VPN_GUARD_UNAVAILABLE')throw error;
        budget?.check();
        guardPending=error;
      }
    }
    budget?.check();
    // Asked last, right before the lane: the answer must be as fresh as it can be.
    // A lease that ended meanwhile is refused in the lane, after the admission check.
    const polled=input.action==='poll'?this.state.leases.find(l=>l.id===input.leaseId&&sameCaller(l.caller,caller)):undefined;
    const idle=polled!==undefined&&(this.yielding.has(polled.id)||this.mustEnd(polled))&&await this.turnFinished(polled,budget);
    budget?.check();
    return this.serial<NativeReply>(async()=>{
    // Once more inside the lane: the owner can move the chat while the checks above wait.
    if(startsOn!==undefined&&!begun()){
      const home=await this.threadHome(caller);
      this.assertNotMoved(home,startsOn);
      this.noteHome(caller,home);
    }
    if(input.action==='release'){
      if(!this.state.leases.some(l=>l.id===input.leaseId)){
        // The lease is gone. Its owner, and nobody else, gets the same
        // acknowledgement again; the reply is lost often enough to matter.
        const done=this.external.releases.find(r=>r.leaseId===input.leaseId);
        if(!done||!sameCaller(done.caller,caller))throw new NativeSessionError(403,'native-lease-denied');
        // Repeats go to the log only: a retry storm must not push real events out.
        this.record({event:'release-replayed',leaseId:done.leaseId,projectId:done.caller.projectId,callerId:done.caller.hostId},false);
        return {released:true};
      }
      const lease=this.owned(caller,input.leaseId);
      if(lease.unlock&&lease.unlock.state!=='completed')throw new NativeSessionError(409,'native-unlock-stop-unconfirmed');
      // A completion that met the restart counts as it did for the active lease.
      if(lease.state==='uncertain'&&!input.stopped&&!this.awaitsOwner(lease))throw new NativeSessionError(409,'native-stop-unconfirmed');
      this.noteResting(lease,input.completed===true);
      this.pauseOutcomes.released(lease.id,input.completed===true);
      this.finish(lease,lease.state==='queued'?'cancelled':'released','released');
      if(reservation?.finished&&diagnosticToken)this.diagnostics.delete(createHash('sha256').update(diagnosticToken).digest('hex'));
      return {released:true};
    }
    this.admissionCheck(activePoll);
    if(!this.state.managed)throw new NativeSessionError(503,'native-not-managed');
    let lease:Lease;
    if(input.action==='acquire'){
      const executor=this.state.executors.find(e=>e.id===input.executorId);
      if(!executor||!this.mayGoOn(executor,caller,input,begun(),quotaReading))throw new NativeSessionError(403,'native-executor-denied');
      const externalProcess=taskProcess&&'unit' in taskProcess&&externalTaskScope(caller,executor)?taskProcess:undefined;
      const localProcess=externalProcess?undefined:taskProcess;
      if(taskProcess&&(executor.hostId!==checkedHost||(!externalProcess&&!localTaskProcessScope(caller,executor))))
        throw new NativeSessionError(403,'native-task-process-denied');
      if(input.kind==='diagnostic'){
        if(reservation&&reservation.deadline<=this.now())throw new NativeSessionError(403,'native-diagnostic-expired');
        if(!reservation||reservation.sessionId||executor.id!==reservation.input.executorId||executor.accountId!==reservation.input.accountId||executor.hostId!==reservation.input.hostId)
          throw new NativeSessionError(403,'native-diagnostic-consumed');
        if(this.state.leases.some(l=>l.executor.accountId===executor.accountId)){
          throw new NativeSessionError(409,'native-diagnostic-busy',{admission:this.queueView({kind:'diagnostic',executor,caller})});
        }
        reservation.sessionId=input.sessionId;
      }
      // Idempotent acquisition prevents losing a slot on an uncertain response.
      const existing=this.state.leases.find(l=>l.sessionId===input.sessionId&&sameCaller(l.caller,caller));
      if(existing&&(existing.executor.id!==executor.id||existing.kind!==input.kind||
        !sameProcess(existing.catalogProcess,input.catalogProcess)||!sameProcess(existing.taskProcess,localProcess)||
        !sameProcess(existing.externalTaskProcess,externalProcess)))throw new NativeSessionError(409,'native-session-bound');
      if(existing){lease=existing;this.contact.set(existing.id,this.now());}
      else{
        if(input.kind==='task'&&caller.threadId!==undefined&&this.accountCapacity(executor.accountId)>1&&
            this.state.leases.some(l=>l.kind==='task'&&l.executor.accountId===executor.accountId&&l.caller.threadId===caller.threadId)){
          const blocker=this.state.leases.find(l=>l.kind==='task'&&l.executor.accountId===executor.accountId&&l.caller.threadId===caller.threadId);
          throw new NativeSessionError(409,'native-thread-already-bound',blocker?{admission:this.queueView(blocker)}:undefined);
        }
        // One unit is one launch. A second lease cannot borrow its evidence.
        if(externalProcess&&this.state.leases.some(l=>[l.taskProcess,l.externalTaskProcess].some(p=>p&&'unit' in p&&p.unit===externalProcess.unit)))
          throw new NativeSessionError(403,'native-task-process-denied');
        const pause=input.kind==='task'&&caller.threadId!==undefined&&!this.passes(caller.threadId)?this.pauses.active(executor.hostId):null;
        if(pause){
          // Its message went out past the queue of BB. The note tells Pooler to put the turn back there.
          // While a session of the chat runs, this start belongs to no message.
          if(!this.state.leases.some(l=>l.state==='active'&&l.caller.threadId===caller.threadId))await this.pauses.refuse(caller.threadId!);
          // Installed launchers know this code as a pause.
          throw new NativeSessionError(503,'POOL_MAINTENANCE',{sessionId:input.sessionId,opensAt:pause.until});
        }
        this.assertQuota({kind:input.kind,executor,caller:{...caller,group},taskProcess},input.sessionId);
        const places=MAX_LEASES-(this.isPriority({kind:input.kind,executor,caller})?0:this.unclaimedReserve());
        if(this.state.leases.length>=places)throw new NativeSessionError(429,'native-queue-full');
        const now=this.now();
        lease={id:randomUUID(),sessionId:input.sessionId,executor:structuredClone(executor),caller:structuredClone(caller),kind:input.kind,state:'queued',createdAt:now,deadline:now+NATIVE_LEASE_MS,
          ...(input.catalogProcess?{catalogProcess:input.catalogProcess}:{}),...(localProcess?{taskProcess:structuredClone(localProcess)}:{}),
          ...(externalProcess?{externalTaskProcess:structuredClone(externalProcess)}:{})};
        this.state.leases.push(lease);this.event(lease,'queued');this.audit(lease,'claimed');
      }
    }else lease=this.owned(caller,input.leaseId);
    if(group!==undefined&&!this.leaseGroups.has(lease.id))this.leaseGroups.set(lease.id,group);
    if(lease.kind==='diagnostic'&&lease.sessionId!==reservation?.sessionId)throw new NativeSessionError(403,'native-diagnostic-denied');
    const restarted=this.awaitsOwner(lease);
    const interrupted=restarted||(input.action==='poll'&&this.returns(lease,linkPause));
    if(lease.state==='uncertain'&&!interrupted)throw new NativeSessionError(409,'native-stop-unconfirmed',{sessionId:lease.sessionId,admission:this.queueView(lease)});
    const executor=this.state.executors.find(e=>e.id===lease.executor.id);
    if(!executor||executor.hostId!==checkedHost||!this.mayGoOn(executor,caller,lease,lease.state!=='queued'))throw new NativeSessionError(403,'native-executor-denied');
    this.validateExecution(lease.executor);
    if(JSON.stringify(executor)!==JSON.stringify(lease.executor))throw new NativeSessionError(409,'native-executor-changed');
    // The quota can run out while a session waits. Its owner then gives the place back.
    if(lease.state==='queued')this.assertQuota(lease,lease.sessionId);
    // Keep an unstarted lease queued; an active lease must never gain time
    // without permission. Its client can retry within the existing TTL.
    budget?.check();
    if(guardPending&&(lease.state==='active'||interrupted))throw guardPending;
    if(budget){
      const {state,deadline}=lease;
      const events=this.state.events;
      const waiting=this.guardWaiting.has(lease.id);
      budget.undo=()=>{
        lease.state=state;
        lease.deadline=deadline;
        if(restarted)this.interrupted.add(lease.id);
        this.state.events=events;
        if(waiting)this.guardWaiting.add(lease.id);
        else this.guardWaiting.delete(lease.id);
      };
    }
    // The lease kept its slot all the time, so no limit or queue is asked again.
    if(interrupted&&input.action==='poll'){
      lease.state='active';this.interrupted.delete(lease.id);this.event(lease,'active');
    }
    if(guardPending)this.guardWaiting.add(lease.id);
    else this.guardWaiting.delete(lease.id);
    const same=this.state.leases.filter(l=>l.executor.accountId===lease.executor.accountId);
    const catalog=lease.kind==='catalog';
    const lane=same.filter(l=>(l.kind==='catalog')===catalog);
    const {used,capacity}=this.occupancy(lease,lane);
    // An unconfirmed catalog process must not block model work, nor an unconfirmed task
    // the other places. Its own place stays taken, and discovery waits for its own stop.
    const exclusive=exclusiveHold(lease,same)!==undefined;
    // Waiters created at capacity 1 may already share a thread with a task that holds a place.
    // One that must run alone keeps nobody behind it while an unconfirmed stop is in its way.
    const ready=lane.filter(l=>l.state==='queued'&&!exclusiveHold(l,same)&&!this.guardWaiting.has(l.id)&&!this.pausedLease(l)&&!this.quotaRefusal(l)&&(
      l.kind!=='task'||l.caller.threadId===undefined||
      !lane.some(task=>task.state!=='queued'&&task.kind==='task'&&sameChat(task,l))
    ));
    // Priority threads go first, in their own order. Without any this is plain FIFO.
    const next=ready.find(l=>this.isPriority(l))??ready[0];
    // Without a process binding nobody can later prove that a catalog launch never
    // happened. So acquire only queues it: its reply may be lost, and the client then
    // leaves without a lease to release. A poll proves that the client knows the lease.
    // Until then nothing may start, and the waiter lapses like any other.
    const confirmed=lease.kind!=='catalog'||lease.catalogProcess!==undefined||input.action==='poll';
    if(lease.state==='queued'&&confirmed&&!guardPending&&!exclusive&&used<capacity&&next===lease){
      lease.state='active';this.event(lease,'active');this.used(lease);
    }
    if(lease.state==='active'&&caller.threadId!==undefined){this.passed.delete(caller.threadId);this.pauses.forget(caller.threadId);}
    // A repeated acquire after a restart learns its lease as queued: only a poll makes it active.
    const state=lease.state==='active'?'active' as const:'queued' as const;
    const ttlMs=lease.kind==='task'&&budget?.renews&&budget.longLease&&budget.direct&&await this.promiseLongTerm(lease.id)?NATIVE_LONG_LEASE_MS:NATIVE_LEASE_MS;
    // A reply with a shorter term can get lost. The slot is then held as long as the launcher may still run.
    if(lease.state!=='uncertain')lease.deadline=Math.max(lease.deadline,this.now()+ttlMs);
    // Bounded queue diagnostics for waiting callers only: classification and
    // counts, never another session's host, thread or identifier.
    const wait=state==='queued'&&lease.kind!=='diagnostic'
      ? {wait:{...this.queueView(lease),...(guardPending?{reason:'guard-unavailable' as const}:{})}}
      : {};
    if(wait.wait?.reason==='account-capacity')this.searchIdle(lease.executor.accountId);
    const stop=input.action==='poll'&&this.askToStop(lease,idle)?{stopIfIdle:true as const}:{};
    const pause=state==='active'&&linkPause&&lease.kind==='task'&&!this.longTerms.has(lease.id)&&!unlockUnfinished(lease)&&
      localTaskProcessScope(lease.caller,lease.executor)&&sameProcess(lease.taskProcess,linkPause.process)&&
      await this.promiseLinkPause(lease.id)?{pauseMs:NATIVE_LINK_PAUSE_MS}:{};
    const guard=guardPending?.nativeDenial?{guardPending:guardPending.nativeDenial}:{};
    return {...(lease.kind==='diagnostic'?{diagnostic:{...reservation!.input,reservationId:reservation!.reservationId,sessionId:lease.sessionId}}:{}),leaseId:lease.id,state,ttlMs,heartbeatMs:5000,accountId:lease.executor.accountId,hostId:lease.executor.hostId,
      ...wait,...guard,...stop,...pause,
      ...(lease.executor.unlock?{unlock:{mode:'automatic' as const,state:lease.unlock?.state??'idle',...(lease.unlock?{requestId:lease.unlock.requestId,deadline:lease.unlock.deadline}:{})}}:{}),
      ...(lease.executor.execution?{binding:{schema:'bb-account-pool/native-execution/1' as const,
        leaseId:lease.id,sessionId:lease.sessionId,executorId:lease.executor.id,accountId:lease.executor.accountId,
        hostId:lease.executor.hostId,kind:lease.kind,caller:structuredClone(lease.caller),...structuredClone(lease.executor.execution)}}:{})};
  },input.action==='poll'&&!diagnostic?result=>result.state==='active':undefined,budget);}
  /** Stored once per session, before the first reply with the long term. Without the record it gets the usual one. */
  private async promiseLongTerm(leaseId:string){
    if(this.longTerms.has(leaseId))return true;
    const leases=[...this.longTerms].filter(id=>this.state.leases.some(lease=>lease.id===id)).concat(leaseId);
    try{await this.storage.set(LONG_TERMS_KEY,{leases});}catch{return false;}
    this.longTerms=new Set(leases);
    return true;
  }
  linkPauseCounts(from:number,to:number){return this.pauseOutcomes.counts(from,to,this.startedAt);}
  /** Stored once per session, before the launcher is told. Without the record it ends its turn as before. */
  private async promiseLinkPause(leaseId:string){
    if(this.linkPauses.has(leaseId))return true;
    const leases=[...this.linkPauses].filter(id=>this.state.leases.some(lease=>lease.id===id)).concat(leaseId);
    try{await this.storage.set(LINK_PAUSES_KEY,{leases});}catch{return false;}
    this.linkPauses=new Set(leases);
    return true;
  }
  private noteResting({caller:{threadId},executor,taskProcess}:Lease,completed:boolean){
    if(threadId===undefined)return;
    this.resting.delete(threadId);
    if(!completed||!taskProcess||!('groupId' in taskProcess))return;
    if(this.resting.size>=MAX_LEASES)this.resting.delete(this.resting.keys().next().value!);
    this.resting.set(threadId,{executorId:executor.id,process:taskProcess});
  }
  /** Waiting sessions of an account that only a freed slot can start. */
  private waitingForRoom(accountId:string){
    const now=this.now();
    const same=this.state.leases.filter(l=>l.executor.accountId===accountId);
    const lane=same.filter(l=>l.kind!=='catalog').map(l=>({...l,state:this.effectiveState(l,now)}));
    const held=[...this.heldForRoom.values()].filter(entry=>entry.executor.accountId===accountId&&!this.paused(entry.executor)&&this.stillHeld(entry)).filter(({executor})=>{
      // Where something holds the whole account, another free slot would not help.
      if(exclusiveHold({kind:'task',executor},lane))return false;
      const {used,capacity}=this.occupancy({kind:'task',executor,caller:{hostId:executor.hostId,projectId:null}},lane);
      return used>=capacity;
    }).length;
    return held+lane.filter(l=>{
      if(l.state!=='queued'||l.kind!=='task'||l.deadline<=now||this.guardWaiting.has(l.id)||this.pausedLease(l)||this.quotaRefusal(l))return false;
      // Another session of the same chat is in its way, not a missing slot.
      if(exclusiveHold(l,lane)||lane.some(o=>o!==l&&o.state!=='queued'&&sameChat(o,l)))return false;
      const {used,capacity}=this.occupancy(l,lane);
      return used>=capacity;
    }).length;
  }
  /** Can this session be asked at all? Never without a BB turn to ask about, never one whose launcher
   * cannot refuse when a prompt has just arrived. */
  private canStop(lease:Lease){
    return lease.kind==='task'&&lease.state==='active'&&lease.deadline>this.now()&&this.stoppable.get(lease.id)===true&&
      lease.caller.threadId!==undefined&&lease.caller.projectId!==null;
  }
  /** Could it make room for others? Never a priority thread. */
  private canYield(lease:Lease){return this.canStop(lease)&&lease.caller.purpose===undefined&&!this.isPriority(lease);}
  queueTraceReport(from:number,to:number){return this.queueTrace.report(from,to);}
  private noteQueue(reply:NativeReply){
    if(reply.leaseId===undefined)return reply;
    if(reply.state==='active')this.queueTrace.started(reply.leaseId);
    else if(reply.state==='queued'){
      const lease=this.state.leases.find(l=>l.id===reply.leaseId);
      if(lease?.kind==='task'&&lease.state==='queued')this.queueTrace.waiting(lease.id,lease.executor.accountId,reply.wait?.reason??'queued-ahead');
    }
    return reply;
  }
  /** A waiting session goes without a place. Counted at once; BB is asked about the others outside the lane. */
  private noteLeft(lease:Lease,outcome:'withdrawn'|'lapsed'){
    if(lease.kind!=='task')return;
    const now=this.now(),{accountId,hostId}=lease.executor;
    const same=this.state.leases.filter(l=>l.executor.accountId===accountId).map(l=>({...l,state:this.effectiveState(l,now)}));
    const lane=same.filter(l=>l.kind!=='catalog'),{used,capacity:limit}=this.occupancy(lease,lane),holders=lane.filter(l=>l.state!=='queued');
    const fixed=new Map<string,NativeHolderKind|undefined>(holders.map(l=>[l.id,this.fixedHolder(l)]));
    const asked=new Set(holders.filter(l=>this.yielding.get(l.id)?.asked).map(l=>l.id));
    const view={accountId,hostId,leaseId:lease.id,session:lease.caller.purpose??(lease.caller.threadId===undefined?'no-chat':this.isPriority(lease)?'priority':'chat'),
      waitedMs:Math.max(0,Math.round(now-lease.createdAt)),used,limit,held:holders.length,total:this.accountCapacity(accountId),reserved:this.reservedSlots(accountId),
      unconfirmed:holders.filter(l=>l.state==='uncertain').length};
    const reason=this.guardWaiting.has(lease.id)?'guard-unavailable':this.queueView(lease).reason;
    this.queueTrace.left(lease.id,async wait=>{
      const turns=await this.holderTurns(accountId,holders);
      const kinds:Partial<Record<NativeHolderKind,number>>={};
      let idle=0,longest:number|null=null;
      for(const holder of holders){
        const turn=turns.get(holder.id);
        // An unconfirmed stop is counted on its own: nobody knows whether anything still runs there.
        if(holder.state!=='uncertain'&&turn&&(turn.finished||turn.failed||turn.held)){idle++;longest=Math.max(longest??0,now-turn.since);}
        const kind=fixed.get(holder.id)??(turn?.finished?asked.has(holder.id)?'asked':'can-be-asked':
          turn?.failed?'failed-turn':turn?.held?'queued-message':turn?.running?'running':'no-answer');
        kinds[kind]=(kinds[kind]??0)+1;
      }
      const record:NativeQueueRecord={at:now,...view,reason:wait?.reason||reason,outcome:wait?.code?'refused':outcome,...(wait?.code?{code:wait.code}:{}),
        idle,longestIdleMs:longest===null?null:Math.round(longest),asked:wait?.asked??0,yielded:wait?.yielded??0,holders:kinds};
      try{this.onQueueLeft({...record,threadId:lease.caller.threadId??null});}catch{/* Diagnostics cannot alter a lease. */}
      return record;
    });
  }
  /** Why this session cannot be asked, whatever its chat does. */
  private fixedHolder(lease:Lease):NativeHolderKind|undefined {
    if(lease.state==='uncertain')return 'stop-unconfirmed';
    if(lease.caller.purpose!==undefined)return 'autopilot';
    if(lease.kind!=='task'||lease.caller.threadId===undefined||lease.caller.projectId===null)return 'no-chat';
    if(this.isPriority(lease))return 'priority';
    return this.stoppable.get(lease.id)===true?undefined:'launcher';
  }
  /** Several that give up together share one look. */
  private holderTurns(accountId:string,holders:readonly Lease[]){
    const now=this.now(),known=this.holderLooks.get(accountId);
    if(known&&now-known.at<NATIVE_IDLE_SEARCH_MS)return known.turns;
    const turns=Promise.all(holders.map(async lease=>[lease.id,await this.askTurn(lease)] as const)).then(found=>new Map(found));
    this.holderLooks.set(accountId,{at:now,turns});
    return turns;
  }
  private async askTurn(lease:Lease,budget?:NativeDeadline):Promise<NativeTurnState>{
    const {hostId,projectId,threadId}=lease.caller;
    const left=budget?Math.min(IDLE_CHECK_MS,budget.deadline-performance.now()-1_000):IDLE_CHECK_MS;
    const unknown={finished:false,since:0};
    if(left<=0||threadId===undefined||projectId===null)return unknown;
    // No answer means no proof, and the session stays.
    const timeout=AbortSignal.timeout(Math.ceil(left));
    const signal=budget?AbortSignal.any([budget.signal,timeout]):timeout;
    return Promise.race([
      Promise.resolve().then(()=>this.turnState({hostId,projectId,threadId},signal)).catch(()=>unknown),
      new Promise<NativeTurnState>(resolve=>signal.addEventListener('abort',()=>resolve(unknown),{once:true})),
    ]);
  }
  private async turnFinished(lease:Lease,budget?:NativeDeadline){
    if(!this.canStop(lease))return false;
    const {finished,failed,held}=await this.askTurn(lease,budget);
    // A chat is often moved because its last turn failed on this account. While the account is closed, nothing in the queue goes here.
    return finished||(failed===true&&this.mustEnd(lease))||(held===true&&(this.closedTo(lease)||this.rests(lease)));
  }
  /** Shall this session end after its answer, whether or not anybody waits for its slot? */
  private mustEnd(lease:Lease){return this.leaving.has(lease.id)||this.closedTo(lease)||this.rests(lease);}
  /** Its machine is paused. A chat keeps its history, so after the pause it goes on where it was. */
  private rests(lease:Lease){return lease.kind==='task'&&lease.state!=='queued'&&lease.caller.threadId!==undefined&&!this.passes(lease.caller.threadId)&&this.paused(lease.executor);}
  /** Looks for finished chats while others wait. Only chooses; nothing is stopped or released here. */
  private searchIdle(accountId:string){
    const now=this.now();
    if(this.reconcileClosed||now-(this.idleSearch.get(accountId)??Number.NEGATIVE_INFINITY)<NATIVE_IDLE_SEARCH_MS)return;
    const own=()=>this.state.leases.filter(l=>l.executor.accountId===accountId);
    const missing=()=>this.waitingForRoom(accountId)-own().filter(l=>this.yielding.has(l.id)).length;
    const candidates=own().filter(l=>!this.yielding.has(l.id)&&this.canYield(l));
    if(!candidates.length||missing()<=0)return;
    this.idleSearch.set(accountId,now);
    void (async()=>{
      const turns=await Promise.all(candidates.map(async lease=>({lease,...await this.askTurn(lease)})));
      const finished=turns.filter(t=>t.finished).sort((a,b)=>a.since-b.since);
      await this.enqueue(async()=>{
        for(const {lease} of finished){
          if(missing()<=0)return;
          if(this.state.leases.includes(lease)&&this.canYield(lease))this.yielding.set(lease.id,{asked:false});
        }
      });
    })().catch(()=>{/* The next waiting poll asks again. */});
  }
  /** Decided inside the lane, after BB confirmed the finished turn once more. The slot is freed only by the
   * launcher's own report of the stop, so a chat that goes on at this very moment loses nothing. */
  private askToStop(lease:Lease,idle:boolean){
    const mark=this.yielding.get(lease.id),ends=this.mustEnd(lease);
    if(!mark&&!ends)return false;
    const others=this.state.leases.filter(l=>l!==lease&&l.executor.accountId===lease.executor.accountId&&this.yielding.get(l.id)?.asked).length;
    const wanted=ends?this.canStop(lease):this.canYield(lease)&&this.waitingForRoom(lease.executor.accountId)>others;
    if(!idle||!wanted){this.yielding.delete(lease.id);this.queueTrace.keepsPlace(lease.id);return false;}
    if(!ends)this.queueTrace.askedToYield(lease.id,lease.executor.accountId);
    if(!mark?.asked){
      this.yielding.set(lease.id,{asked:true});
      try{this.onIdleStopAsked({accountId:lease.executor.accountId,threadId:lease.caller.threadId!,reason:this.leaving.has(lease.id)?'moved':this.closedTo(lease)?'closed':ends?'paused':'waiting'});}catch{/* Diagnostics cannot alter a lease. */}
    }
    return true;
  }
  private currentUnlock(requestId:string){
    const lease=this.state.leases.find(l=>l.unlock?.requestId===requestId);
    const executor=lease&&this.state.executors.find(e=>e.id===lease.executor.id);
    if(!this.state.managed||!lease||lease.state!=='active'||lease.kind!=='task'||!lease.executor.execution||!lease.executor.unlock||
      !executor||!this.allowed(executor,lease.caller)||JSON.stringify(executor)!==JSON.stringify(lease.executor)||lease.unlock!.deadline<=this.now())
      throw new NativeSessionError(403,'native-unlock-denied');
    this.validateExecution(executor);return lease;
  }
  private async startUnlock(caller:NativeCaller,leaseId:string){
    await this.handleRequest(caller,{action:'poll',leaseId},undefined,false); // Check Guard without the drain exception.
    const issued=await this.serial(()=>{
      this.admissionCheck();
      const lease=this.owned(caller,leaseId);
      if(!this.state.managed||lease.state!=='active'||lease.kind!=='task'||!lease.executor.execution||!lease.executor.unlock)
        throw new NativeSessionError(403,'native-unlock-denied');
      const executor=this.state.executors.find(e=>e.id===lease.executor.id);
      if(!executor||!this.allowed(executor,caller)||JSON.stringify(executor)!==JSON.stringify(lease.executor))
        throw new NativeSessionError(403,'native-unlock-denied');
      this.validateExecution(executor);
      if(lease.unlock)throw new NativeSessionError(409,'native-unlock-already-issued');
      if(exclusiveHold(lease,this.state.leases.filter(l=>l!==lease&&l.executor.accountId===lease.executor.accountId)))
        throw new NativeSessionError(409,'native-stop-unconfirmed',{sessionId:lease.sessionId,admission:this.queueView(lease)});
      lease.unlock={requestId:randomUUID(),deadline:Math.min(lease.deadline,this.now()+25_000),state:'issued'};
      return structuredClone(lease.unlock);
    });
    const abort=new AbortController();
    const timer=setTimeout(()=>abort.abort(),Math.max(1,issued.deadline-this.now()));
    const done=(async()=>{
      let completed=false;
      try{
        this.admissionCheck();
        await Promise.race([this.launchUnlock(issued.requestId,abort.signal),new Promise<never>((_,reject)=>{
          abort.signal.addEventListener('abort',()=>reject(new Error('native-unlock-cancelled')),{once:true});
        })]);completed=!abort.signal.aborted;
      }catch{/* No raw operation errors or credentials enter storage. */}
      finally{
        clearTimeout(timer);
        await this.serial(()=>{
          const lease=this.state.leases.find(l=>l.id===leaseId);
          if(!lease?.unlock)return;
          if(completed&&lease.state==='active'&&lease.unlock.state==='consumed'&&lease.unlock.deadline>this.now())lease.unlock.state='completed';
          else{lease.unlock.state='uncertain';if(lease.state!=='uncertain')this.uncertain(lease);}
        });
        this.unlockJobs.delete(leaseId);
      }
    })();
    this.unlockJobs.set(leaseId,{abort,done});void done.catch(()=>{});
    return {requestId:issued.requestId,deadline:issued.deadline};
  }
  /** Called only through the verified Oxi Op plugin RPC; locators are not authorization. */
  async claimUnlock(requestId:string){
    const before=this.currentUnlock(requestId);await this.admit(before.executor.hostId,before.caller);
    return this.serial(()=>{
      this.admissionCheck();
      const lease=this.currentUnlock(requestId);
      if(lease.unlock!.state!=='issued')throw new NativeSessionError(409,'native-unlock-consumed');
      lease.unlock!.state='consumed';
      return {requestId,deadline:lease.unlock!.deadline,profile:lease.executor.unlock!.profile,operation:lease.executor.unlock!.operation,
        binding:{schema:'bb-account-pool/native-execution/1' as const,leaseId:lease.id,sessionId:lease.sessionId,
          executorId:lease.executor.id,accountId:lease.executor.accountId,hostId:lease.executor.hostId,kind:'task' as const,
          caller:structuredClone(lease.caller),...structuredClone(lease.executor.execution!)}};
    });
  }
  private async cancelUnlock(caller:NativeCaller,leaseId:string){
    this.owned(caller,leaseId);
    const job=this.unlockJobs.get(leaseId);job?.abort.abort();
    if(job)await this.waitJobs([job.done]);
    return this.serial(()=>({stopped:this.owned(caller,leaseId).unlock?.state==='completed'}));
  }
  async preflight(input:NativeProbeInput,host:()=>Promise<{protocol:number}>){
    // Wait for pending transactions, then copy without sweep or storage writes.
    // Expired/queued/uncertain leases remain blockers until normal recovery.
    const state=await this.tail.then(()=>{
      if(this.failed)throw new NativeSessionError(503,'native-storage-unavailable');
      return structuredClone(this.state);
    });
    const target=state.executors.find(e=>e.id===input.executorId);
    const caller={hostId:input.hostId,projectId:input.projectId};
    const checks={managed:state.managed,target:!!target&&target.accountId===input.accountId&&target.hostId===input.hostId,
      policy:!!target&&this.allowed(target,caller,'diagnostic'),idle:!state.leases.some(l=>l.executor.accountId===input.accountId),
      maintenance:true,network:false,protocol:false,runtime:false};
    if(target){try{this.validateDiagnosticRuntime(target);checks.runtime=true;}catch{}}
    try{this.admissionCheck();}catch{checks.maintenance=false;}
    if(checks.target&&checks.policy&&checks.maintenance){try{await this.admit(input.hostId,caller);checks.network=true;}catch{}}
    if(checks.target){try{checks.protocol=(await host()).protocol===1;}catch{}}
    return {status:Object.values(checks).every(Boolean)?'ready':'blocked',providerInference:false,checks,
      preferredExecutors:state.preferredExecutors,target:input,
      leases:state.leases.filter(l=>l.executor.accountId===input.accountId).map(l=>({state:l.state,expired:l.deadline<=this.now()}))};
  }
  private validateDiagnosticRuntime(executor:Executor){
    if(executor.execution||executor.unlock)throw new NativeSessionError(503,'native-diagnostic-runtime-unavailable');
    this.validateExecution(executor);
  }
  async probe(input:NativeProbeInput,capable:()=>Promise<boolean>,launch:(request:NativeProbeLaunch)=>Promise<NativeProbeResult>):Promise<NativeProbeResult>{
    const result=(status:NativeProbeResult['status']):NativeProbeResult=>({...input,status,verified:false,observedAt:this.now(),catalog:[]});
    const caller:NativeCaller={hostId:input.hostId,projectId:input.projectId};
    const check=()=>{
      this.admissionCheck();
      const executor=this.state.executors.find(e=>e.id===input.executorId);
      if(!this.state.managed||!executor||executor.accountId!==input.accountId||executor.hostId!==input.hostId||!this.allowed(executor,caller,'diagnostic'))throw new NativeSessionError(403,'native-diagnostic-denied');
      // This implementation supports the fixed Linux host profile only. Prepared
      // Secret Service bindings must never be silently downgraded to this path.
      this.validateDiagnosticRuntime(executor);
      if(this.state.leases.some(l=>l.executor.accountId===input.accountId))
        throw new NativeSessionError(409,'native-diagnostic-busy',{admission:this.queueView({kind:'diagnostic',executor,caller})});
    };
    if(this.diagnostics.size>=32)return result('not-started');
    try{await this.serial(check);}catch(error){if(error instanceof NativeSessionError&&error.code==='native-diagnostic-runtime-unavailable')return result('runtime-unavailable');throw error;}
    await this.admit(input.hostId,caller);
    if(!await capable())return result('runtime-unavailable');
    const token=randomBytes(32).toString('base64url'),key=createHash('sha256').update(token).digest('hex');
    const deadline=this.now()+120_000,reservationId=randomUUID();
    await this.serial(()=>{check();this.diagnostics.set(key,{input:structuredClone(input),caller,deadline,reservationId});});
    try{
      const response=nativeProbeResultSchema.parse(await launch({...input,protocol:1,token,reservationId,deadline}));
      if(['accountId','executorId','hostId','projectId','model'].some(k=>response[k as keyof NativeProbeResult]!==input[k as keyof NativeProbeInput]))throw Error('native-diagnostic-binding-changed');
      if(response.observedAt<deadline-120_000||response.observedAt>this.now()+5000)throw Error('native-diagnostic-stale');
      const reservation=this.diagnostics.get(key);
      if(!reservation?.sessionId)return result('not-started');
      if(this.state.leases.some(l=>l.sessionId===reservation.sessionId))return result('stop-unconfirmed');
      return response;
    }catch{return result(this.diagnostics.get(key)?.sessionId?'stop-unconfirmed':'not-started');}
    finally{
      // Retain authority solely to permit cleanup of an uncertain own lease;
      // an expired reservation cannot acquire, poll or start another process.
      const r=this.diagnostics.get(key);
      if(!r?.sessionId||!this.state.leases.some(l=>l.sessionId===r.sessionId))this.diagnostics.delete(key);
      else r.finished=true;
    }
  }
  diagnosticCaller(token:string){const r=this.diagnostics.get(createHash('sha256').update(token).digest('hex'));return r?.caller??null;}
  async close(){
    this.stopping=true;
    this.pauses.close();
    this.reconcileClosed=true;
    const jobs=[...this.unlockJobs.values()];for(const job of jobs)job.abort.abort();
    await this.waitJobs(jobs.map(j=>j.done));
    this.queueTrace.stopTimer();
    // An expiry seen but not stored yet goes first. Without the record of deadlines
    // the next start gives every owner a full term instead.
    await this.waitJobs([this.serial(()=>true,Boolean).then(()=>this.enqueue(async()=>{
      const held=this.state.leases.filter(l=>l.state==='active'||this.interrupted.has(l.id));
      await this.storage.set(CLOSING_KEY,{deadlines:Object.fromEntries(held.map(l=>[l.id,l.deadline]))});
      // A new stop, even if nothing was renewed since the last one and the deadlines are the same.
      if(await this.storage.get(CLOSING_USED_KEY)!=null)await this.storage.set(CLOSING_USED_KEY,{deadlines:{}});
      const processes=[...this.resting].map(([threadId,entry])=>({threadId,...entry}));
      if(processes.length||await this.storage.get(RESTING_KEY)!=null)await this.storage.set(RESTING_KEY,{processes});
    })).finally(()=>this.queueTrace.close())]); // Last: the lane above may still find a waiting session that asks no more.
  }
  private async waitJobs(jobs:Promise<void>[]){
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{await Promise.race([Promise.allSettled(jobs),new Promise(resolve=>{timer=setTimeout(resolve,3000);})]);}
    finally{clearTimeout(timer);}
  }
  private owned(caller:NativeCaller,leaseId:string){
    const lease=this.state.leases.find(l=>l.id===leaseId);
    if(!lease||!sameCaller(lease.caller,caller))throw new NativeSessionError(403,'native-lease-denied');
    return lease;
  }
}

function parseTaskProcessHeaders(headers:Headers){
  const header=headers.get('x-bb-native-task-process');
  const linuxHeader=headers.get('x-bb-native-linux-task-process');
  if(linuxHeader!==null){
    if(header!==null)throw new NativeSessionError(400,'native-invalid-request');
    const linux=/^linux-systemd\/([a-f0-9-]{36})\/([1-9][0-9]{0,9})\/(pid:\[[1-9][0-9]{0,19}\])\/(oxi-agy-[a-f0-9]{32}\.service)$/.exec(linuxHeader);
    if(!linux)throw new NativeSessionError(400,'native-invalid-request');
    return nativeLinuxTaskProcessSchema.parse({bootId:linux[1],controllerPid:Number(linux[2]),pidNamespace:linux[3],unit:linux[4]});
  }
  if(header===null)return undefined;
  const match=/^([a-f0-9-]{36})\/([1-9][0-9]{0,9})$/.exec(header);
  if(!match)throw new NativeSessionError(400,'native-invalid-request');
  return nativeCatalogProcessSchema.parse({bootId:match[1],groupId:Number(match[2])});
}

/** A launcher that can suspend its session names the process that it would suspend, and says when it has done so. Anything else is no announcement. */
function parseLinkPauseHeader(header:string|null){
  const match=/^180000\/([a-f0-9-]{36})\/([1-9][0-9]{0,9})(\/suspended)?$/.exec(header??'');
  const process=match&&nativeCatalogProcessSchema.safeParse({bootId:match[1],groupId:Number(match[2])}).data;
  return process?{process,suspended:match[3]!==undefined}:undefined;
}

export async function nativeHttp(
  request:Request,
  sessions:NativeSessions,
  authenticate:(token:string|null,signal:AbortSignal)=>Promise<NativeCaller|null>,
  observe?:(event:NativeHttpRejection)=>void,
){
  const started=performance.now();
  const deadline=started+NATIVE_REQUEST_MS;
  // A canonical lowercase UUID is validated and echoed; anything else gets a
  // server-generated correlation id so every rejection is attributable.
  const correlation=request.headers.get('x-request-id');
  const requestId=correlation?.length===36&&correlation===correlation.toLowerCase()&&nativeRequestIdSchema.safeParse(correlation).success?correlation:randomUUID();
  const headers={'x-request-id':requestId};
  let callerHostId:string|null=null;
  let action:string|null=null;
  let correlationSessionId:string|undefined;
  let checkId:string|undefined;
  const emit=(status:number,code:string,detail?:NativeRejectionDetail)=>{
    const correlatedSessionId=detail?.sessionId??correlationSessionId;
    try{observe?.({status,code,action,hostId:callerHostId,requestId,
      ...(checkId===undefined?{}:{checkId}),
      ...(detail?.durationMs===undefined?{}:{durationMs:detail.durationMs}),
      ...(correlatedSessionId!==undefined?{sessionId:correlatedSessionId}:{}),
      ...(detail?.admission?{admission:detail.admission}:{}),
      ...(detail?.guard?{guard:detail.guard}:{}),...(detail?.opensAt?{opensAt:detail.opensAt}:{}),
      ...(detail?.guardDecision?{guardDecision:detail.guardDecision}:{}),
    });}catch{/* Diagnostics cannot alter admission. */}
  };
  try{
    const bearer=request.headers.get('authorization');
    // The remote machine proxy owns Authorization. Only an absent pool header
    // permits legacy Bearer authentication, including for diagnostic callers.
    const token=request.headers.get(POOL_TOKEN_HEADER) ??
      (bearer?.startsWith('Bearer ')?bearer.slice(7):null);
    const diagnosticCaller=token?sessions.diagnosticCaller(token):null;
    const timeout=()=>new NativeSessionError(408,'native-request-timeout');
    let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
    const {caller,parsed}=await withNativeDeadline(deadline,request.signal,timeout,async({signal,check})=>{
      const caller=diagnosticCaller??await authenticate(token,signal);
      check();
      if(!caller)throw new NativeSessionError(401,'native-unauthorized');
      callerHostId=caller.hostId;
      reader=request.body?.getReader();
      if(!reader)throw new NativeSessionError(400,'native-invalid-request');
      // Bound the actual stream regardless of Content-Length or chunking.
      const chunks:Uint8Array[]=[];
      let length=0;
      while(true){
        const part=await reader.read();
        check();
        if(part.done)break;
        length+=part.value.byteLength;
        if(length>4096)throw new NativeSessionError(413,'native-request-too-large');
        chunks.push(part.value);
      }
      return {caller,parsed:JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown};
    }).finally(()=>{
      // Cleanup belongs to the race winner. Neither read nor cancel has to settle.
      const stream=reader??request.body;
      if(stream)void stream.cancel().catch(()=>{});
    });
    if(parsed&&typeof parsed==='object'&&typeof (parsed as {action?:unknown}).action==='string'&&NATIVE_ACTIONS.has((parsed as {action:string}).action)){
      action=(parsed as {action:string}).action;
    }
    // Correlate acquire rejections with the caller's own session identifier;
    // only a canonical UUID shape is recorded, never arbitrary body text.
    const sessionCandidate=parsed&&typeof parsed==='object'&&action==='acquire'?(parsed as {sessionId?:unknown}).sessionId:undefined;
    if(typeof sessionCandidate==='string'&&sessionCandidate.length===36&&nativeRequestIdSchema.safeParse(sessionCandidate).success)correlationSessionId=sessionCandidate;
    const taskProcess=parseTaskProcessHeaders(request.headers);
    // Check once more at handoff. Only a poll remains cancellable after dispatch.
    if(request.signal.aborted||performance.now()>=deadline)throw timeout();
    const {guardPending,...reply}=await sessions.request(caller,parsed,diagnosticCaller?token!:undefined,taskProcess,{signal:request.signal,started,
      stopsIfIdle:request.headers.get('x-bb-native-stop-if-idle')==='1',
      quotaReading:request.headers.get('x-bb-native-quota-reading')??undefined,
      model:declaredModel(request.headers.get('x-bb-native-model')),
      linkPause:parseLinkPauseHeader(request.headers.get('x-bb-native-link-pause')),
      longLease:request.headers.get('x-bb-native-max-lease-ms')===String(NATIVE_LONG_LEASE_MS),onCheck:value=>{checkId=value;}});
    if(guardPending)emit(200,'native-guard-pending',{guardDecision:guardPending});
    else if(checkId!==undefined)emit(200,'native-guard-check',{durationMs:Math.max(0,Math.round(performance.now()-started))});
    return Response.json(reply,{headers});
  }catch(error){
    let status=400,code='native-invalid-request';
    let detail:NativeRejectionDetail|undefined;
    if(error instanceof NativeSessionError){status=error.status;code=error.code;detail=error.detail;}
    else if(error instanceof GuardRequiredError){
      if(error.code==='VPN_GUARD_BLOCKED'){status=403;code='native-guard-blocked';}
      else{status=503;code='native-guard-unavailable';}
      detail={guard:error.failureReason,guardDecision:error.nativeDenial};
    }
    // This version is being replaced and could not finish a check. A definite refusal
    // stays; for the rest 502 is the status that installed launchers repeat for every action.
    if(sessions.stopping&&status===503){status=502;code='POOL_SHUTTING_DOWN';}
    emit(status,code,detail);
    // Error bodies stay exactly {"error":code} for installed clients; the
    // bounded Guard classification travels in a separate response header.
    const guardFailure:Record<string,string>=code==='native-guard-unavailable'&&detail?.guard!==undefined?{'x-bb-native-guard-failure':detail.guard}:{};
    // Why Guard refused, so that a VPN that dropped does not read like an account that was switched off.
    const hard=code==='native-guard-blocked'?hardReasons.safeParse(detail?.guardDecision?.reason).data:undefined;
    const guardReason:Record<string,string>=hard?{'x-bb-native-guard-reason':hard}:{};
    const opens:Record<string,string>=detail?.opensAt?{'x-bb-native-opens-at':new Date(detail.opensAt).toISOString()}:{};
    return Response.json({error:code},{status,headers:{...headers,...guardFailure,...guardReason,...opens}});
  }
}
