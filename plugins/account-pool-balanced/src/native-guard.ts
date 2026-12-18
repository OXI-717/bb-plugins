import {z} from 'zod';
import {GuardRequiredError} from './network-errors.js';
import type {GuardRead} from './guard-network.js';

const allowReasons=z.enum(['outside_scope','observe','connected','direct']);
const hardReasons=z.enum(['manual_block','vpn_unavailable','restore_required','pool_policy_denied','no_route','no_core','probe_failed']);
const temporaryReasons=z.enum([
  'pool_policy_unavailable','host_unavailable','host_rpc_failed','timeout','cancelled',
  'invalid_evidence','file_stale_or_schema','probe_unverified','probe_stale',
  'healing','epoch_changed','sleep_gap','starting',
]);
const identity={schema:z.literal('bb-vpn-guard/network-decision/3'),hostId:z.string().min(1),checkId:z.uuid()};
export const nativeGuardDecisionSchema=z.union([
  z.strictObject({...identity,allowed:z.literal(true),temporary:z.literal(false),reason:allowReasons}),
  z.strictObject({...identity,allowed:z.literal(false),temporary:z.literal(false),reason:hardReasons}),
  z.strictObject({...identity,allowed:z.literal(false),temporary:z.literal(true),reason:temporaryReasons}),
]);
const timingMs=z.number().nonnegative().finite().nullable();
// Diagnostics only. Never consulted for admission.
export const nativeGuardTimingsSchema=z.strictObject({
  totalMs:z.number().nonnegative().finite(),poolPolicyMs:timingMs,hostsListMs:timingMs,
  readStateRpcMs:timingMs,readStateHostMs:timingMs,hostsListJoined:z.boolean(),readStateJoined:z.boolean(),
  stageAtTimeout:z.enum(['pool_policy','hosts_list','read_state']).nullable().optional(),stageElapsedMs:timingMs.optional(),
});
export type NativeGuardTimings=z.infer<typeof nativeGuardTimingsSchema>;
const identityV4={schema:z.literal('bb-vpn-guard/network-decision/4'),hostId:z.string().min(1),checkId:z.uuid(),
  hostConfirmed:z.literal(true).optional(),timings:nativeGuardTimingsSchema.optional()};
export const nativeGuardDecisionV4Schema=z.union([
  z.strictObject({...identityV4,allowed:z.literal(true),temporary:z.literal(false),reason:allowReasons}),
  z.strictObject({...identityV4,allowed:z.literal(false),temporary:z.literal(false),reason:hardReasons}),
  z.strictObject({...identityV4,allowed:z.literal(false),temporary:z.literal(true),reason:temporaryReasons}),
]);
// Guard decides these before it reads the host catalog, so they can never carry a host confirmation.
const decidedBeforeCatalog=new Set(['outside_scope','observe','restore_required','manual_block','pool_policy_denied','pool_policy_unavailable']);
/**
 * Validate a V4 reply for this host and check. Guard's host confirmation is
 * honoured only where Guard's own catalog read in this check could have produced it.
 */
export function readNativeGuardDecisionV4(value:unknown,hostId:string,checkId:string) {
  const result=nativeGuardDecisionV4Schema.safeParse(value);
  if(!result.success||result.data.hostId!==hostId||result.data.checkId!==checkId)
    throw new GuardRequiredError('agy',true,'invalid_decision',{checkId,reason:'invalid_decision'});
  const {hostConfirmed,timings,...decision}=result.data;
  const confirmed=hostConfirmed===true&&!decidedBeforeCatalog.has(decision.reason)&&
    (!decision.allowed||decision.reason==='connected'||decision.reason==='direct');
  return {decision:{...decision,schema:'bb-vpn-guard/network-decision/3' as const},hostConfirmed:confirmed,timings:timings??null};
}
export type NativeGuardDenial={
  checkId:string;
  reason:z.infer<typeof hardReasons>|z.infer<typeof temporaryReasons>|'invalid_decision'|'rpc_failed';
};

export function acceptNativeGuardDecision(value:unknown,hostId:string,checkId:string) {
  const result=nativeGuardDecisionSchema.safeParse(value);
  if(!result.success||result.data.hostId!==hostId||result.data.checkId!==checkId)
    throw new GuardRequiredError('agy',true,'invalid_decision',{checkId,reason:'invalid_decision'});
  const decision=result.data;
  if(!decision.allowed)
    throw new GuardRequiredError('agy',decision.temporary,decision.temporary
      ? decision.reason==='timeout'?'timeout':'rpc_failed' : undefined,{checkId,reason:decision.reason});
  return {schema:'bb-vpn-guard/network-decision/2' as const,hostId,allowed:true,reason:decision.reason};
}

const unknownMethodSchema=z.object({status:z.literal(404),code:z.literal('unknown_method')});
export const NATIVE_GUARD_V4_RETRY_MS=60_000;
export interface NativeGuardAccess {
  /** Enrolled hosts. Callers may share one in-flight read; completed lists are never reused. */
  listHosts:(signal:AbortSignal)=>Promise<readonly {id:string}[]>;
  callGuard:(method:'networkDecisionV4'|'networkDecisionV3'|'networkDecisionV2',input:Record<string,string>,signal:AbortSignal)=>Promise<unknown>;
  /** Remembers only that V4 is absent, briefly; never a permission. */
  v4:{available:()=>boolean;markMissing:()=>void};
}
/**
 * Native Guard read. A current Guard (V4) confirms the host from its own fresh
 * catalog read in the same check, so Pooler skips its duplicate lookup.
 * A V4 timeout is already a refusal. Every unconfirmed allow, other denial
 * or older Guard still requires Pooler's own enrollment check.
 */
export function nativeGuardRead(hostId:string,access:NativeGuardAccess):GuardRead {
  return async(provider,signal,trace)=>{
    trace.host(hostId);
    const enrolled=async()=>{
      if(!(await access.listHosts(signal)).some(host=>host.id===hostId))
        throw new GuardRequiredError('agy',true,'rpc_failed',{checkId:trace.checkId,reason:'host_unavailable'});
    };
    if(access.v4.available()) {
      trace.stage('guard-rpc');
      let reply:unknown;
      let current=true;
      try {
        reply=await access.callGuard('networkDecisionV4',{hostId,provider,checkId:trace.checkId},signal);
      } catch(error) {
        if(!unknownMethodSchema.safeParse(error).success)throw error;
        signal.throwIfAborted();trace.checkDeadline?.();
        access.v4.markMissing();current=false;
      }
      if(current) {
        trace.stage('validate-host');
        const {decision,hostConfirmed,timings}=readNativeGuardDecisionV4(reply,hostId,trace.checkId);
        // Enrollment cannot turn a timed-out decision into a permission.
        // Preserve the retryable failure without queuing a second catalog RPC.
        if(!decision.allowed&&decision.reason==='timeout'){
          trace.detail?.({guardTimings:timings,hostLookup:'guard'});
          return acceptNativeGuardDecision(decision,hostId,trace.checkId);
        }
        trace.detail?.({guardTimings:timings,hostLookup:hostConfirmed?'guard':'pooler'});
        if(!hostConfirmed) {
          trace.stage('server-host-recheck');
          await enrolled();
          trace.stage('validate-host');
        }
        return acceptNativeGuardDecision(decision,hostId,trace.checkId);
      }
    }
    trace.detail?.({hostLookup:'pooler'});
    trace.stage('server-host');
    await enrolled();
    trace.stage('guard-rpc');
    let decision:unknown;
    try {
      decision=await access.callGuard('networkDecisionV3',{hostId,provider,checkId:trace.checkId},signal);
    } catch(error) {
      // Older Guard versions lack V3. Its explicit denials stay hard,
      // and failures from a registered V3 never fall back.
      if(!unknownMethodSchema.safeParse(error).success)throw error;
      signal.throwIfAborted();trace.checkDeadline?.();
      const legacy=await access.callGuard('networkDecisionV2',{hostId,provider},signal) as Record<string,unknown>;
      decision={...legacy,schema:'bb-vpn-guard/network-decision/3',checkId:trace.checkId,temporary:false};
    }
    trace.stage('validate-host');
    return acceptNativeGuardDecision(decision,hostId,trace.checkId);
  };
}
