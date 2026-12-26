import {setImmediate as endOfTurn,setTimeout as wait} from 'node:timers/promises';
import {z} from 'zod';
import {providerSchema,type PoolProvider} from './contracts.js';
import {GuardRequiredError} from './network-errors.js';
import {sharedFlight} from './shared-flight.js';
import {NATIVE_GUARD_V4_RETRY_MS,unknownGuardMethod} from './native-guard.js';
import {bindGuardNetworkDecision,createGuardNetworkCheck,guardStageSchema,GuardHostLostError,type GuardRead,type GuardDiagnostic} from './guard-network.js';

export interface GuardServerAccess {
  serverHost:(signal:AbortSignal)=>Promise<string|null>;
  decision:(hostId:string,provider:z.infer<typeof providerSchema>,signal:AbortSignal)=>Promise<unknown>;
}
type GuardDecision=GuardServerAccess['decision'];
/**
 * Asks for the V5 decision, which keeps an unanswered check apart from a refusal. A Guard
 * without it is asked for V2, whose refusals all stay hard, and for V5 again a minute later.
 */
export function guardDecision(v5:GuardDecision,v2:GuardDecision):GuardDecision {
  let missingUntil=-Infinity;
  return async(hostId,provider,signal)=>{
    if(performance.now()>=missingUntil){
      try{return await v5(hostId,provider,signal);}
      catch(error){
        if(!unknownGuardMethod(error))throw error;
        missingUntil=performance.now()+NATIVE_GUARD_V4_RETRY_MS;
        signal.throwIfAborted();
      }
    }
    return v2(hostId,provider,signal);
  };
}
type GuardServerStage='server-host'|'guard-rpc'|'server-host-recheck';
type BeforeGuardStage=(stage:GuardServerStage,signal:AbortSignal,attempt:1|2)=>Promise<void>|undefined;
const absent=z.object({status:z.union([z.literal(404),z.literal(410)])});
/**
 * Guard has no name for Kimi, Z.ai and OpenDesign. For OpenCode Go it judges the machine alone, without the pool's
 * list of VPN-only providers, and the pool applies that list itself after the answer.
 */
const guardName=(provider:PoolProvider):PoolProvider=>provider==='kimi'||provider==='zai'||provider==='opendesign'?'opencode-go':provider;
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
  const bindings=sharedFlight<'primary',string|null>(async(_key,signal)=>{
    await endOfTurn(undefined,{signal});
    batch++;
    signal.throwIfAborted();
    return access.serverHost(signal);
  });
  async function lookup(signal:AbortSignal) {
    const sequence=++nextLookup;
    const {value:hostId}=await bindings.run('primary',{generation:batch,signal}).catch(error=>{
      throw absent.safeParse(error).success?new GuardHostLostError('Pool server machine removed'):error;
    });
    signal.throwIfAborted();
    if(sequence>lastObserved){
      hint=seen=hostId;
      lastObserved=sequence;
    }else if(seen!==hostId){
      throw new GuardHostLostError('Pool server machine changed');
    }
    return hostId;
  }
  return async(provider,signal,trace)=>{
    let hostId=hint;
    if(!hostId){
      trace.stage('server-host');
      if(beforeStage)await beforeStage('server-host',signal,trace.attempt);
      signal.throwIfAborted();
      hostId=await lookup(signal);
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
    if(!bound.allowed)return bound;
    trace.checkDeadline?.();
    trace.stage('server-host-recheck');
    if(beforeStage)await beforeStage('server-host-recheck',signal,trace.attempt);
    signal.throwIfAborted();
    const current=await lookup(signal);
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
