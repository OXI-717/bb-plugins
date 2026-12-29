import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {PoolProvider} from './contracts.js';
import {GuardRequiredError} from './network-errors.js';
import type {NativeGuardTimings} from './native-guard.js';

/** Kimi and Z.ai ask Guard only while the operator keeps them on VPN. */
export function requiresGuardCheck(provider:PoolProvider,vpnOnly:boolean):boolean {return vpnOnly||provider!=='kimi'&&provider!=='zai';}
export const guardDecisionSchema=z.object({
  schema:z.literal('bb-vpn-guard/network-decision/1'),allowed:z.boolean(),
  reason:z.enum(['manual_block','vpn_unavailable','outside_scope','observe','connected','restore_required']),
}).strict().refine(v=>v.allowed===['outside_scope','observe','connected'].includes(v.reason));
export const hostGuardDecisionSchema=z.object({
  schema:z.literal('bb-vpn-guard/network-decision/2'),hostId:z.string().min(1),allowed:z.boolean(),
  reason:z.enum(['manual_block','vpn_unavailable','outside_scope','observe','connected','restore_required','direct']),
}).strict().refine(v=>v.allowed===['outside_scope','observe','connected','direct'].includes(v.reason));
const temporaryDecisions=<T extends z.ZodRawShape>(identity:T)=>z.union([
  z.strictObject({...identity,allowed:z.literal(true),temporary:z.literal(false),reason:z.enum(['outside_scope','observe','connected','direct'])}),
  z.strictObject({...identity,allowed:z.literal(false),temporary:z.literal(false),reason:z.enum(['manual_block','vpn_unavailable','restore_required'])}),
  z.strictObject({...identity,allowed:z.literal(false),temporary:z.literal(true),reason:z.enum(['timeout','check_failed','host_unavailable'])}),
]);
/** V2 plus `temporary`: a direct machine whose check got no answer, or that is not connected. */
export const guardDecisionV5Schema=temporaryDecisions({schema:z.literal('bb-vpn-guard/network-decision/5'),hostId:z.string().min(1)});
/** V5, but `direct` is Guard's policy alone: Guard has not read the machine, the pool must. */
export const guardDecisionV6Schema=temporaryDecisions({schema:z.literal('bb-vpn-guard/network-decision/6'),hostId:z.string().min(1),elapsedMs:z.number().nonnegative().finite()});
export function bindGuardNetworkDecision(value:unknown,hostId:string) {
  const result=z.union([hostGuardDecisionSchema,guardDecisionV5Schema,guardDecisionV6Schema]).parse(value);
  if(result.hostId!==hostId)throw Error('Guard decision does not match server host');
  return result;
}
const anyGuardDecisionSchema=z.union([guardDecisionSchema,hostGuardDecisionSchema,guardDecisionV5Schema,guardDecisionV6Schema]);
export const guardStageSchema=z.enum(['permission','server-host','guard-rpc','server-host-recheck','validate-host']);
export type GuardStage=z.infer<typeof guardStageSchema>;
/** Diagnostics a read may attach. Never consulted for admission. */
export interface GuardReadDetail {/** Guard's own part of the `guard-rpc` stage. */guardMs?:number;guardTimings?:NativeGuardTimings|null;hostLookup?:'guard'|'pooler'}
export interface GuardReadTrace {checkId:string;attempt:1|2;stage:(value:GuardStage)=>void;host:(value:string)=>void;detail?:(value:GuardReadDetail)=>void;checkDeadline?:()=>void;pollDeadlineAt?:number;}
export interface GuardDiagnostic {
  checkId:string;provider:PoolProvider;attempt:1|2;stage:GuardStage;hostId:string|null;
  /** `superseded`: another check of the provider settled this one's callers. */
  outcome:'allowed'|'direct'|'blocked'|'timeout'|'invalid_decision'|'rpc_failed'|'superseded';
  durationMs:number;deadlineMs:number;deadlineOverrunMs:number;stageMs:Partial<Record<GuardStage,number>>;
  reason?:NonNullable<GuardRequiredError['nativeDenial']>['reason']|z.infer<typeof hostGuardDecisionSchema>['reason']|z.infer<typeof guardDecisionV5Schema>['reason'];
  guardMs?:number;guardTimings?:NativeGuardTimings|null;hostLookup?:'guard'|'pooler';
}
export type GuardRead=(provider:PoolProvider,signal:AbortSignal,trace:GuardReadTrace)=>Promise<unknown>;
/** The server machine is gone, disconnected or another one. Evidence, unlike a call that failed. */
export class GuardHostLostError extends Error {constructor(message:string,readonly removed=false){super(message);}}
/** Ties one caller to the check that answered it. Random identifier, no client data. */
export interface GuardLink {checkId:string;joined:boolean;ageMs:number;progress:()=>{attempt:1|2;stage:GuardStage}}
/** A caller joins only a check younger than this. An older one may be about to expire. */
export const GUARD_JOIN_WINDOW_MS=1000;
/** Checks of one provider that may run at a time. At the limit callers join the latest. */
export const GUARD_MAX_CHECKS=2;
/** A new check with less time than this would only end in a timeout. */
export const GUARD_MIN_CHECK_MS=500;
/** Polls refused together are answered this far apart, within their own time, so their retries are too. */
export const GUARD_REFUSAL_STEP_MS=25;
export const GUARD_REFUSAL_SPREAD_MS=500;
// Budget is per fresh read. A check without an answer permits one more read, never an upstream replay.
export const GUARD_CHECK_TIMEOUT_MS=4000;
// No answer came. Any other refusal is an answer about the network or the machine.
const unanswered=new Set<string|undefined>(['timeout','cancelled','rpc_failed','host_rpc_failed','pool_policy_unavailable']);
const rpcStatus=z.object({status:z.number().optional(),code:z.string().optional()});
function rpcFailure(error:unknown){
  const parsed=rpcStatus.safeParse(error).data;
  return parsed?.status===408||parsed?.status===504||parsed?.code==='plugin_rpc_timeout'||parsed?.code==='host_rpc_timeout'||parsed?.code==='deadline_exceeded'||
    (error instanceof Error&&error.name==='TimeoutError')?'timeout' as const:'rpc_failed' as const;
}
export function createGuardNetworkCheck(read:GuardRead,timeoutMs=GUARD_CHECK_TIMEOUT_MS,observe?:(event:GuardDiagnostic)=>void,mode?:'native'|'active-poll') {
  /** An acquire has no signal of its own; its deadline is the full budget of one check. */
  type Waiter={signal?:AbortSignal;deadline:number;onCheck?:(checkId:string)=>void};
  type NativeFlight={controller:AbortController;waiters:Set<Waiter>};
  type Progress={attempt:1|2;stage:GuardStage};
  type Flight={checkId:string;result:Promise<void|'direct'>;deadline:number;startedAt:number;progress:Progress;native?:NativeFlight;
    supersede:(settle:()=>void)=>void;reject:(error:unknown)=>void;resolve:(value:void|'direct')=>void};
  const hostLost=new WeakSet<GuardRequiredError>();
  /** Guard answered, but its own look at the machine failed. */
  const unchecked=new WeakSet<GuardRequiredError>();
  // Shared checks still running, oldest first.
  const running=new Map<PoolProvider,Flight[]>();
  let nextRefusalAt=-Infinity;
  const interested=(native:NativeFlight,now:number)=>[...native.waiters].some(w=>!w.signal?.aborted&&now<w.deadline);
  /** Such a refusal holds for every running check. A check without an answer speaks only for itself. */
  const closesAll=(error:unknown)=>error instanceof GuardRequiredError&&(error.code==='VPN_GUARD_BLOCKED'||hostLost.has(error)||
    error.nativeDenial!==undefined&&!unanswered.has(error.nativeDenial.reason));
  const check=async(provider:PoolProvider,checkId:string,firstDeadline:number|undefined,progress:Progress,native?:NativeFlight,superseded?:AbortSignal)=>{
    const checkOnce=async(attempt:1|2)=>{
      const started=performance.now();let stageStarted=started;
      const deadline=Math.min(started+timeoutMs,firstDeadline??Infinity);
      const availableMs=Math.max(0,deadline-started);
      const pollDeadlineAt=mode==='active-poll'?Math.floor(Date.now()+availableMs-250):undefined;
      let stage:GuardStage='permission',hostId:string|null=null;
      progress.attempt=attempt;progress.stage=stage;
      const stageMs:Partial<Record<GuardStage,number>>={};
      let outcome:GuardDiagnostic['outcome']='rpc_failed';
      let reason:GuardDiagnostic['reason'];
      let detail:GuardReadDetail={};
      let timer:ReturnType<typeof setTimeout>|undefined;
      const controller=native?.controller??new AbortController();let timedOut=false,finished=false;
      // A stalled event loop can resume a promise before its timeout callback.
      const checkDeadline=()=>{
        const now=performance.now();
        if(now<deadline&&(!native||interested(native,now)))return;
        timedOut=true;
        controller.abort();
        throw new GuardRequiredError(provider,true,'timeout',mode?{checkId,reason:'timeout'}:undefined);
      };
      const trace:GuardReadTrace={checkId,attempt,checkDeadline,pollDeadlineAt,stage(value){
        // A late operation must not advance to another SDK call after cancellation.
        controller.signal.throwIfAborted();if(finished)return;
        if(native)checkDeadline();
        const at=performance.now();stageMs[stage]=(stageMs[stage]??0)+Math.max(0,at-stageStarted);
        stage=value;progress.stage=value;stageStarted=at;
      },host(value){if(!finished&&/^host_[a-z0-9]{6,32}$/.test(value))hostId=value;},
      detail(value){if(!finished)detail={...detail,...value};}};
      let onAbort:(()=>void)|undefined,onSuperseded:(()=>void)|undefined;
      try {
        const timeout=new Promise<never>((_,reject)=>{
          // Settle even if an abandoned SDK call ignores abort.
          if(native){
            onAbort=()=>reject(new GuardRequiredError(provider,true,'timeout',{checkId,reason:timedOut?'timeout':'cancelled'}));
            controller.signal.addEventListener('abort',onAbort,{once:true});
          }
          onSuperseded=()=>{reject(superseded!.reason);controller.abort();};
          superseded?.addEventListener('abort',onSuperseded,{once:true});
          timer=setTimeout(()=>{
            timedOut=true;reject(new GuardRequiredError(provider,true,'timeout',mode?{checkId,reason:'timeout'}:undefined));controller.abort();
          },availableMs);
        });
        const value=await Promise.race([Promise.resolve().then(()=>read(provider,controller.signal,trace)),timeout]);
        const parsed=anyGuardDecisionSchema.safeParse(value);
        if(!parsed.success)throw new GuardRequiredError(provider,true,'invalid_decision',mode?{checkId,reason:'invalid_decision'}:undefined);
        reason=parsed.data.reason;
        if('temporary' in parsed.data&&parsed.data.temporary){
          const failure=new GuardRequiredError(provider,true,reason==='timeout'?'timeout':'rpc_failed');
          if(reason==='host_unavailable')hostLost.add(failure);
          if(reason==='check_failed')unchecked.add(failure);
          throw failure;
        }
        if(!parsed.data.allowed)throw new GuardRequiredError(provider);
        checkDeadline();
        outcome=parsed.data.reason==='direct'?'direct':'allowed';
        return outcome==='direct'?'direct' as const:undefined;
      }catch(error){
        const category=timedOut?'timeout':rpcFailure(error);
        const safe=error instanceof GuardRequiredError?error:new GuardRequiredError(provider,true,category,mode?{checkId,reason:category}:undefined);
        if(error instanceof GuardHostLostError)hostLost.add(safe);
        reason=safe.nativeDenial?.reason??reason;
        outcome=superseded?.aborted?'superseded':safe.code==='VPN_GUARD_BLOCKED'?'blocked':safe.failureReason??'rpc_failed';throw safe;
      }finally{
        finished=true;if(timer!==undefined)clearTimeout(timer);
        if(onAbort)controller.signal.removeEventListener('abort',onAbort);
        if(onSuperseded)superseded?.removeEventListener('abort',onSuperseded);
        const durationMs=Math.max(0,performance.now()-started);
        stageMs[stage]=(stageMs[stage]??0)+Math.max(0,performance.now()-stageStarted);
        try{observe?.({checkId,provider,attempt,stage,hostId,outcome,durationMs,deadlineMs:availableMs,
          deadlineOverrunMs:timedOut?Math.max(0,durationMs-availableMs):0,stageMs:{...stageMs},...(reason?{reason}:{}),...detail});}catch{/* Diagnostics cannot change admission. */}
      }
    };
    try{return await checkOnce(1);}
    catch(error){
      if(mode||!(error instanceof GuardRequiredError)||error.failureReason!=='timeout'&&!unchecked.has(error))throw error;
      return checkOnce(2);
    }
  };
  function forget(provider:PoolProvider,flight:Flight){
    const rest=(running.get(provider)??[]).filter(one=>one!==flight);
    if(rest.length)running.set(provider,rest);else running.delete(provider);
  }
  /** Temporary refusal of a poll. The first one leaves at once, the next ones a step apart. */
  function refuse(waiter:Waiter,error:unknown,reject:(error:unknown)=>void){
    const now=performance.now();
    const at=Math.min(Math.max(now,nextRefusalAt),now+GUARD_REFUSAL_SPREAD_MS,waiter.deadline);
    if(mode!=='active-poll'||waiter.signal?.aborted||now>=waiter.deadline){reject(error);return;}
    nextRefusalAt=at+GUARD_REFUSAL_STEP_MS;
    if(at<=now){reject(error);return;}
    const done=()=>{clearTimeout(timer);waiter.signal?.removeEventListener('abort',done);reject(error);};
    const timer=setTimeout(done,at-now);
    waiter.signal?.addEventListener('abort',done,{once:true});
  }
  function wait(provider:PoolProvider,flight:Flight,waiter:Waiter,joined:boolean){
    const native=flight.native!;
    try{waiter.onCheck?.(flight.checkId);}catch{/* Diagnostics cannot change admission. */}
    native.waiters.add(waiter);
    return new Promise<void|'direct'>((resolve,reject)=>{
      let timer:ReturnType<typeof setTimeout>|undefined;
      const detach=()=>{
        native.waiters.delete(waiter);
        if(timer!==undefined)clearTimeout(timer);
        waiter.signal?.removeEventListener('abort',cancel);
      };
      const cancel=()=>{
        detach();
        reject(new GuardRequiredError(provider,true,'timeout'));
        if(!native.waiters.size){forget(provider,flight);native.controller.abort();}
      };
      waiter.signal?.addEventListener('abort',cancel,{once:true});
      if(waiter.deadline<flight.deadline)timer=setTimeout(cancel,Math.ceil(waiter.deadline-performance.now()));
      flight.result.then(value=>{
        detach();
        // Another waiter may still be live when this caller's timer is late.
        if(waiter.signal?.aborted||performance.now()>=waiter.deadline)reject(new GuardRequiredError(provider,true,'timeout'));
        else resolve(value);
      },error=>{
        detach();
        if(!(error instanceof GuardRequiredError)||error.failureReason!=='timeout'||closesAll(error)){reject(error);return;}
        // The check ran out of its time, not of this caller's. Only a fresh permission may still admit it.
        if(joined&&!waiter.signal?.aborted&&waiter.deadline-flight.deadline>=GUARD_MIN_CHECK_MS&&
          waiter.deadline-performance.now()>=GUARD_MIN_CHECK_MS)resolve(admit(provider,waiter));
        else refuse(waiter,error,reject);
      });
    });
  }
  /**
   * A native caller joins a running check only if that check lasts about as long as the caller
   * may wait. Otherwise it starts its own, so a late caller never inherits the end of a stalled
   * one. At the limit it waits for the check that lasts longest and asks again if that times out.
   */
  function admit(provider:PoolProvider,waiter:Waiter,now=performance.now()):Promise<void|'direct'> {
    if(waiter.signal?.aborted||now>=waiter.deadline)return Promise.reject(new GuardRequiredError(provider,true,'timeout'));
    // After an event-loop stall, an expired flight may still await its timer.
    // Its late completion must neither admit nor evict the next wave.
    for(const one of running.get(provider)??[])if(now>=one.deadline||!interested(one.native!,now)){
      forget(provider,one);one.native!.controller.abort();
    }
    const flights=running.get(provider)??[];
    const longest=flights.reduce<Flight|undefined>((best,one)=>best&&best.deadline>one.deadline?best:one,undefined);
    if(longest&&(waiter.deadline-longest.deadline<=GUARD_JOIN_WINDOW_MS||flights.length>=GUARD_MAX_CHECKS))
      return wait(provider,longest,waiter,true);
    if(waiter.deadline-now<Math.min(GUARD_MIN_CHECK_MS,timeoutMs))
      return new Promise((_,reject)=>refuse(waiter,new GuardRequiredError(provider,true,'timeout'),reject));
    const deadline=Math.min(now+timeoutMs,mode==='active-poll'?waiter.deadline:Infinity);
    return wait(provider,launch(provider,now,deadline,{controller:new AbortController(),waiters:new Set()}),waiter,false);
  }
  /**
   * Callers that ask at about the same time share one check. A later caller starts its own, so
   * it never inherits the end of a stalled one. A permission also settles older checks of the
   * provider: it was observed after their callers asked. A refusal settles all of them, also
   * those started later, so no permission can follow it. No answer is kept once delivered.
   */
  function shared(provider:PoolProvider,link?:(value:GuardLink)=>void):Promise<void|'direct'> {
    const now=performance.now(),flights=running.get(provider)??[],latest=flights.at(-1);
    const join=latest&&(flights.length>=GUARD_MAX_CHECKS||now-latest.startedAt<=GUARD_JOIN_WINDOW_MS);
    const flight=join?latest:launch(provider,now);
    try{link?.({checkId:flight.checkId,joined:!!join,ageMs:Math.max(0,now-flight.startedAt),progress:()=>({...flight.progress})});}
    catch{/* Diagnostics cannot change admission. */}
    return flight.result;
  }
  function launch(provider:PoolProvider,now:number,deadline=Infinity,native?:NativeFlight):Flight {
    const checkId=randomUUID(),progress:Progress={attempt:1,stage:'permission'},superseded=new AbortController();
    let resolve!:(value:void|'direct')=>void,reject!:(error:unknown)=>void;
    const result=new Promise<void|'direct'>((yes,no)=>{resolve=yes;reject=no;});
    const flight:Flight={checkId,result,deadline,startedAt:now,progress,native,resolve,reject,
      supersede(settle){settle();superseded.abort(new GuardRequiredError(provider,true,'rpc_failed'));}};
    running.set(provider,[...running.get(provider)??[],flight]);
    // Removes this check and those it settles. Returns the latter.
    const finish=(settles:'older'|'all'|'none')=>{
      const flights=running.get(provider)??[],index=flights.indexOf(flight);
      if(index<0)return [];
      const settled=flights.filter((one,at)=>one!==flight&&(settles==='all'||settles==='older'&&at<index));
      const rest=flights.filter(one=>one!==flight&&!settled.includes(one));
      if(rest.length)running.set(provider,rest);else running.delete(provider);
      return settled;
    };
    check(provider,checkId,native?deadline:undefined,progress,native,superseded.signal).then(value=>{
      const older=finish('older');resolve(value);
      for(const one of older)one.supersede(()=>one.resolve(value));
    },error=>{
      // A call that failed says nothing about other checks. A refusal closes them.
      const others=finish(closesAll(error)?'all':'none');reject(error);
      for(const one of others)one.supersede(()=>one.reject(error));
    });
    return flight;
  }
  return (provider:PoolProvider,waiter?:Waiter&{signal:AbortSignal},link?:(value:GuardLink)=>void):Promise<void|'direct'>=>{
    if(!mode)return shared(provider,link);
    const now=performance.now();
    return admit(provider,waiter??{deadline:now+timeoutMs},now);
  };
}
