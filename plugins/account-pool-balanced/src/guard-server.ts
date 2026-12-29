import {setImmediate as endOfTurn,setTimeout as wait} from 'node:timers/promises';
import {z} from 'zod';
import {providerSchema,type PoolProvider} from './contracts.js';
import {GuardRequiredError} from './network-errors.js';
import {sharedFlight,SharedReadTimeoutError} from './shared-flight.js';
import {NATIVE_GUARD_V4_RETRY_MS,unknownGuardMethod} from './native-guard.js';
import type {HostProblem} from './server-host.js';
import {bindGuardNetworkDecision,createGuardNetworkCheck,guardStageSchema,GuardHostLostError,type GuardRead,type GuardDiagnostic} from './guard-network.js';

export interface GuardServerAccess {
  serverHost:(signal:AbortSignal,note:(hostId:string,problem:HostProblem)=>void)=>Promise<string|null>;
  decision:(hostId:string,provider:z.infer<typeof providerSchema>,signal:AbortSignal)=>Promise<unknown>;
}
type GuardDecision=GuardServerAccess['decision'];
/**
 * Asks for the newest decision Guard has, given newest first. A version it does not know is
 * skipped for a minute. V6 leaves the read of a direct machine to the pool, V5 keeps an
 * unanswered check apart from a refusal, and the refusals of V2 all stay hard.
 */
export function guardDecision(...versions:GuardDecision[]):GuardDecision {
  const missingUntil=versions.map(()=>-Infinity),oldest=versions.length-1;
  return async(hostId,provider,signal)=>{
    for(let at=0;at<oldest;at++){
      if(performance.now()<missingUntil[at]!)continue;
      try{return await versions[at]!(hostId,provider,signal);}
      catch(error){
        if(!unknownGuardMethod(error))throw error;
        missingUntil[at]=performance.now()+NATIVE_GUARD_V4_RETRY_MS;
        signal.throwIfAborted();
      }
    }
    return versions[oldest]!(hostId,provider,signal);
  };
}
type GuardServerStage='server-host'|'guard-rpc'|'server-host-recheck';
type BeforeGuardStage=(stage:GuardServerStage,signal:AbortSignal,attempt:1|2)=>Promise<void>|undefined;
const absent=z.object({status:z.union([z.literal(404),z.literal(410)])});
/**
 * Guard has no name for Kimi and Z.ai. For OpenCode Go it judges the machine alone, without the pool's
 * list of VPN-only providers, and the pool applies that list itself after the answer.
 */
const guardName=(provider:PoolProvider):PoolProvider=>provider==='kimi'||provider==='zai'?'opencode-go':provider;
/** Guard's own limit for the read of a direct machine. The limit of the whole check still ends it earlier. */
export const DIRECT_READ_TIMEOUT_MS=3500;
/** What Guard itself would have answered about a machine it did not confirm. */
const unconfirmed={
  refused:{allowed:false,temporary:false,reason:'vpn_unavailable'},
  late:{allowed:false,temporary:true,reason:'timeout'},
  failed:{allowed:false,temporary:true,reason:'check_failed'},
  offline:{allowed:false,temporary:true,reason:'host_unavailable'},
} as const;
export function serverGuardRead(access:GuardServerAccess,beforeStage?:BeforeGuardStage):GuardRead {
  // A routing hint only. The authoritative read still happens after each
  // decision, even on a direct host, and no permission is cached here.
  let hint:string|null=null;
  // The latest observation. Unlike the hint it is not dropped after a failed call.
  let seen:string|null=null;
  let nextLookup=0,lastObserved=0;
  // Close the batch BEFORE issuing system.config. In particular a decision
  // arriving during an older lookup needs a new, post-decision observation.
  let batch=0;
  const bindings=sharedFlight<'primary',{hostId:string|null;found?:{hostId:string;problem:HostProblem};error?:unknown}>(async(_key,signal)=>{
    await endOfTurn(undefined,{signal});
    batch++;
    signal.throwIfAborted();
    let found:{hostId:string;problem:HostProblem}|undefined;
    try{
      const hostId=await access.serverHost(signal,(asked,problem)=>{found={hostId:asked,problem};});
      return {hostId,found};
    }catch(error){return {hostId:null,found,error};}
  });
  /** `about`: learn why this machine was not confirmed instead of getting an error. */
  async function lookup(signal:AbortSignal,about?:string):Promise<{hostId:string|null;problem?:HostProblem}> {
    const sequence=++nextLookup;
    const read=await bindings.run('primary',{generation:batch,signal,...(about===undefined?{}:{timeoutMs:DIRECT_READ_TIMEOUT_MS})})
      .then(({value})=>value,error=>{
        if(about===undefined||!(error instanceof SharedReadTimeoutError))throw error;
        return {hostId:null,found:{hostId:about,problem:'late' as const},error};
      });
    const {hostId}=read,problem=about!==undefined&&read.found?.hostId===about?read.found.problem:undefined;
    if('error' in read){
      if(problem)return {hostId:null,problem};
      throw absent.safeParse(read.error).success?new GuardHostLostError('Pool server machine removed'):read.error;
    }
    signal.throwIfAborted();
    if(sequence>lastObserved){
      hint=seen=hostId;
      lastObserved=sequence;
      // Guard stays the first to ask about a machine that did not confirm: its own refusal goes first.
      if(problem)hint=about!;
    }else if(!problem&&seen!==hostId){
      throw new GuardHostLostError('Pool server machine changed');
    }
    return problem?{hostId,problem}:{hostId};
  }
  return async(provider,signal,trace)=>{
    let hostId=hint;
    if(!hostId){
      trace.stage('server-host');
      if(beforeStage)await beforeStage('server-host',signal,trace.attempt);
      signal.throwIfAborted();
      ({hostId}=await lookup(signal));
      // A blocked event loop may resume here past the deadline. Do not ask Guard in vain.
      trace.checkDeadline?.();
    }
    if(!hostId)throw new GuardHostLostError('Pool server machine unknown');
    trace.host(hostId);trace.stage('guard-rpc');
    if(beforeStage)await beforeStage('guard-rpc',signal,trace.attempt);
    signal.throwIfAborted();
    const observed=lastObserved;
    const forgetHint=()=>{if(lastObserved===observed&&hint===hostId)hint=null;};
    let decision:unknown;
    signal.addEventListener('abort',forgetHint,{once:true});
    try{
      decision=await access.decision(hostId,guardName(provider),signal);
    }catch(error){
      // A stale target might no longer answer. Resolve it afresh next time.
      forgetHint();
      throw error;
    }finally{
      signal.removeEventListener('abort',forgetHint);
    }
    const bound=bindGuardNetworkDecision(decision,hostId);
    if('elapsedMs' in bound)trace.detail?.({guardMs:bound.elapsedMs});
    if(!bound.allowed)return bound;
    trace.checkDeadline?.();
    trace.stage('server-host-recheck');
    if(beforeStage)await beforeStage('server-host-recheck',signal,trace.attempt);
    signal.throwIfAborted();
    const unread=bound.schema==='bb-vpn-guard/network-decision/6'&&bound.reason==='direct';
    const {hostId:current,problem}=await lookup(signal,unread?hostId:undefined);
    if(problem){
      // Like Guard: a refusal counts however late it is, everything else must be in time.
      if(problem!=='refused')trace.checkDeadline?.();
      return {...bound,...unconfirmed[problem]};
    }
    trace.stage('validate-host');
    if(current!==hostId)throw new GuardHostLostError('Pool server machine changed');
    return bound;
  };
}
export const guardProbeSchema=z.object({
  provider:providerSchema,
  delayStage:guardStageSchema.exclude(['permission','validate-host']).default('guard-rpc'),
  delayMs:z.number().int().min(0).max(4500).default(0),
  delayAttempts:z.enum(['first','all']).default('first'),
}).strict();
export type GuardProbeInput=z.infer<typeof guardProbeSchema>;
/** Read-only rehearsal. Delays belong to this invocation, never the live policy. */
export async function runGuardProbe(access:GuardServerAccess,input:GuardProbeInput,timeoutMs=4000){
  const config=guardProbeSchema.parse(input),events:GuardDiagnostic[]=[];
  const read=serverGuardRead(access,(stage,signal,attempt)=>{
    if(stage===config.delayStage&&config.delayMs>0&&(attempt===1||config.delayAttempts==='all'))
      return wait(config.delayMs,undefined,{signal});
  });
  const check=createGuardNetworkCheck(read,timeoutMs,event=>events.push(event));
  try{return {schema:'bb-account-pool/guard-probe/1' as const,allowed:true,route:await check(config.provider)??'guard-allowed',events};}
  catch(error){if(!(error instanceof GuardRequiredError))throw error;
    return {schema:'bb-account-pool/guard-probe/1' as const,allowed:false,code:error.code,reason:error.failureReason??'blocked',events};}
}
