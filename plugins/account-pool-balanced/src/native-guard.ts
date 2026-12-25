import {z} from 'zod';
import {GuardRequiredError} from './network-errors.js';
import {guardDecisionV5Schema,hostGuardDecisionSchema,type GuardRead} from './guard-network.js';

const allowReasons=z.enum(['outside_scope','observe','connected','direct']);
export const hardReasons=z.enum(['manual_block','vpn_unavailable','restore_required','pool_policy_denied','no_route','no_core','probe_failed']);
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
export const unknownGuardMethod=(error:unknown)=>unknownMethodSchema.safeParse(error).success;
const invalidOutputSchema=z.union([z.object({code:z.literal('invalid_output')}),z.object({body:z.object({code:z.literal('invalid_output')})})]);
const goneSchema=z.object({status:z.union([z.literal(404),z.literal(410)])});
export const NATIVE_GUARD_V4_RETRY_MS=60_000;
const activeHost=z.object({id:z.string().min(1),status:z.literal('connected'),lifecycle:z.object({phase:z.literal('active')})});
export const confirmsNativeHost=(value:unknown,hostId:string)=>activeHost.safeParse(value).data?.id===hostId;
type Availability={available:()=>boolean;markMissing:()=>void};
export interface NativeGuardAccess {
  getHost:(hostId:string,signal:AbortSignal)=>Promise<unknown>;
  callGuard:(method:'networkDecisionV5'|'networkDecisionV4Poll'|'networkDecisionV4'|'networkDecisionV3'|'networkDecisionV2',input:Record<string,string|number>,signal:AbortSignal)=>Promise<unknown>;
  v4:Availability;
  poll:Availability;
  v5:Availability;
}
export function nativeGuardRead(hostId:string,access:NativeGuardAccess):GuardRead {
  return async(provider,signal,trace)=>{
    trace.host(hostId);
    const accept=async(decision:unknown,hostConfirmed=false,timings:NativeGuardTimings|null=null)=>{
      const allowed=acceptNativeGuardDecision(decision,hostId,trace.checkId);
      trace.detail?.({guardTimings:timings,hostLookup:hostConfirmed?'guard':'pooler'});
      if(hostConfirmed)return allowed;
      trace.stage('server-host-recheck');
      // A machine that is gone is an answer about it. A call that failed is not.
      const host=await access.getHost(hostId,signal).catch(error=>{
        if(goneSchema.safeParse(error).success)return null;
        throw error;
      });
      if(!confirmsNativeHost(host,hostId))
        throw new GuardRequiredError('agy',true,'rpc_failed',{checkId:trace.checkId,reason:'host_unavailable'});
      trace.stage('validate-host');
      return allowed;
    };
    const methods=[
      {method:'networkDecisionV4Poll' as const,support:access.poll,deadlineAt:trace.pollDeadlineAt},
      {method:'networkDecisionV4' as const,support:access.v4},
    ];
    for(const {method,support,deadlineAt} of methods) {
      if((method==='networkDecisionV4Poll'&&deadlineAt===undefined)||!support.available())continue;
      trace.stage('guard-rpc');
      let reply:unknown;
      try {
        reply=await access.callGuard(method,{hostId,provider,checkId:trace.checkId,...(deadlineAt===undefined?{}:{deadlineAt})},signal);
      } catch(error) {
        if(!unknownGuardMethod(error))throw error;
        signal.throwIfAborted();trace.checkDeadline?.();
        support.markMissing();continue;
      }
      const {decision,hostConfirmed,timings}=readNativeGuardDecisionV4(reply,hostId,trace.checkId);
      const confirmed=hostConfirmed&&(method==='networkDecisionV4Poll'||decision.reason!=='direct');
      trace.detail?.({guardTimings:timings,hostLookup:confirmed||!decision.allowed?'guard':'pooler'});
      return accept(decision,confirmed,timings);
    }
    trace.stage('guard-rpc');
    let decision:unknown;
    try {
      decision=await access.callGuard('networkDecisionV3',{hostId,provider,checkId:trace.checkId},signal);
    } catch(error) {
      // Older Guard versions lack V3. Its explicit denials stay hard,
      // and failures from a registered V3 never fall back.
      if(!unknownGuardMethod(error))throw error;
      signal.throwIfAborted();trace.checkDeadline?.();
      const legacy=hostGuardDecisionSchema.safeParse(await access.callGuard('networkDecisionV2',{hostId,provider},signal));
      if(!legacy.success)throw new GuardRequiredError('agy',true,'invalid_decision',{checkId:trace.checkId,reason:'invalid_decision'});
      decision={...legacy.data,schema:'bb-vpn-guard/network-decision/3',checkId:trace.checkId,temporary:false};
    }
    return accept(decision);
  };
}
/**
 * The check behind the renewal of a session on a direct machine. Only V5 says that a late check
 * was one of a direct machine. A Guard without it is asked in the ordinary way.
 */
export function nativeDirectGuardRead(hostId:string,access:NativeGuardAccess):GuardRead {
  const ordinary=nativeGuardRead(hostId,access);
  return async(provider,signal,trace)=>{
    if(!access.v5.available())return ordinary(provider,signal,trace);
    trace.host(hostId);trace.stage('guard-rpc');
    const {checkId}=trace;
    let reply:unknown;
    try{reply=await access.callGuard('networkDecisionV5',{hostId,provider},signal);}
    catch(error){
      // An answer nobody can read is not a late one.
      if(invalidOutputSchema.safeParse(error).success)throw new GuardRequiredError('agy',true,'invalid_decision',{checkId,reason:'invalid_decision'});
      if(!unknownGuardMethod(error))throw error;
      signal.throwIfAborted();trace.checkDeadline?.();
      access.v5.markMissing();
      return ordinary(provider,signal,trace);
    }
    const decision=guardDecisionV5Schema.safeParse(reply).data;
    if(decision?.hostId!==hostId)throw new GuardRequiredError('agy',true,'invalid_decision',{checkId,reason:'invalid_decision'});
    if(decision.allowed)return decision;
    if(!decision.temporary)throw new GuardRequiredError('agy',false,undefined,{checkId,reason:decision.reason});
    const reason=decision.reason==='check_failed'?'rpc_failed':decision.reason;
    throw new GuardRequiredError('agy',true,reason==='timeout'?'timeout':'rpc_failed',{checkId,reason});
  };
}
