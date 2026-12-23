import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {PoolProvider} from './contracts.js';
import {GuardRequiredError} from './network-errors.js';
import type {NativeGuardTimings} from './native-guard.js';

export function requiresGuardCheck(provider:PoolProvider):boolean {return provider!=='kimi'&&provider!=='zai';}
export const guardDecisionSchema=z.object({
  schema:z.literal('bb-vpn-guard/network-decision/1'),allowed:z.boolean(),
  reason:z.enum(['manual_block','vpn_unavailable','outside_scope','observe','connected','restore_required']),
}).strict().refine(v=>v.allowed===['outside_scope','observe','connected'].includes(v.reason));
export const hostGuardDecisionSchema=z.object({
  schema:z.literal('bb-vpn-guard/network-decision/2'),hostId:z.string().min(1),allowed:z.boolean(),
  reason:z.enum(['manual_block','vpn_unavailable','outside_scope','observe','connected','restore_required','direct']),
}).strict().refine(v=>v.allowed===['outside_scope','observe','connected','direct'].includes(v.reason));
export function bindGuardNetworkDecision(value:unknown,hostId:string) {
  const result=hostGuardDecisionSchema.parse(value);
  if(result.hostId!==hostId)throw Error('Guard decision does not match server host');
  return result;
}
const anyGuardDecisionSchema=z.union([guardDecisionSchema,hostGuardDecisionSchema]);
export const guardStageSchema=z.enum(['permission','server-host','guard-rpc','server-host-recheck','validate-host']);
export type GuardStage=z.infer<typeof guardStageSchema>;
/** Diagnostics a read may attach. Never consulted for admission. */
export interface GuardReadDetail {guardTimings?:NativeGuardTimings|null;hostLookup?:'guard'|'pooler'}
export interface GuardReadTrace {checkId:string;attempt:1|2;stage:(value:GuardStage)=>void;host:(value:string)=>void;detail?:(value:GuardReadDetail)=>void;checkDeadline?:()=>void;pollDeadlineAt?:number;}
export interface GuardDiagnostic {
  checkId:string;provider:PoolProvider;attempt:1|2;stage:GuardStage;hostId:string|null;
  /** `superseded`: another check of the provider settled this one's callers. */
  outcome:'allowed'|'direct'|'blocked'|'timeout'|'invalid_decision'|'rpc_failed'|'superseded';
  durationMs:number;deadlineMs:number;deadlineOverrunMs:number;stageMs:Partial<Record<GuardStage,number>>;
  reason?:NonNullable<GuardRequiredError['nativeDenial']>['reason']|z.infer<typeof hostGuardDecisionSchema>['reason'];
  guardTimings?:NativeGuardTimings|null;hostLookup?:'guard'|'pooler';
}
export type GuardRead=(provider:PoolProvider,signal:AbortSignal,trace:GuardReadTrace)=>Promise<unknown>;
/** The server machine is gone, disconnected or another one. Evidence, unlike a call that failed. */
export class GuardHostLostError extends Error {}
/** Ties one caller to the check that answered it. Random identifier, no client data. */
export interface GuardLink {checkId:string;joined:boolean;ageMs:number;progress:()=>{attempt:1|2;stage:GuardStage}}
/** A caller joins only a check younger than this. An older one may be about to expire. */
export const GUARD_JOIN_WINDOW_MS=1000;
/** Checks of one provider that may run at a time. At the limit callers join the latest. */
export const GUARD_MAX_CHECKS=2;
// Budget is per fresh read. A timeout permits one more read, never an upstream replay.
export const GUARD_CHECK_TIMEOUT_MS=4000;
const rpcStatus=z.object({status:z.number().optional(),code:z.string().optional()});
function rpcFailure(error:unknown){
  const parsed=rpcStatus.safeParse(error).data;
  return parsed?.status===408||parsed?.status===504||parsed?.code==='plugin_rpc_timeout'||parsed?.code==='host_rpc_timeout'||parsed?.code==='deadline_exceeded'||
    (error instanceof Error&&error.name==='TimeoutError')?'timeout' as const:'rpc_failed' as const;
}
export function createGuardNetworkCheck(read:GuardRead,timeoutMs=GUARD_CHECK_TIMEOUT_MS,observe?:(event:GuardDiagnostic)=>void,mode?:'native'|'active-poll') {
  type Waiter={signal:AbortSignal;deadline:number;onCheck?:(checkId:string)=>void};
  type NativeFlight={controller:AbortController;waiters:Set<Waiter>;hasAcquire:boolean};
  type Progress={attempt:1|2;stage:GuardStage};
  type Flight={checkId:string;result:Promise<void|'direct'>;joinUntil:number;startedAt:number;progress:Progress;native?:NativeFlight;
    supersede?:(settle:()=>void)=>void;reject?:(error:unknown)=>void;resolve?:(value:void|'direct')=>void};
  const pending=new Map<PoolProvider,Flight>();
  const hostLost=new WeakSet<GuardRequiredError>();
  // Shared checks still running, oldest first.
  const running=new Map<PoolProvider,Flight[]>();
  const interested=(native:NativeFlight,now:number)=>native.hasAcquire||
    [...native.waiters].some(w=>!w.signal.aborted&&now<w.deadline);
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
      if(mode||!(error instanceof GuardRequiredError)||error.failureReason!=='timeout')throw error;
      return checkOnce(2);
    }
  };
  function join(provider:PoolProvider,flight:Flight,waiter?:Waiter){
    const native=flight.native;
    if(!native)return flight.result;
    // Acquires have no poll signal and remain interested until the flight ends.
    if(!waiter){native.hasAcquire=true;return flight.result;}
    try{waiter.onCheck?.(flight.checkId);}catch{/* Diagnostics cannot change admission. */}
    native.waiters.add(waiter);
    return new Promise<void|'direct'>((resolve,reject)=>{
      const detach=()=>{
        native.waiters.delete(waiter);
        waiter.signal.removeEventListener('abort',cancel);
      };
      const cancel=()=>{
        detach();
        reject(new GuardRequiredError(provider,true,'timeout'));
        if(!native.hasAcquire&&!native.waiters.size){
          if(pending.get(provider)===flight)pending.delete(provider);
          native.controller.abort();
        }
      };
      waiter.signal.addEventListener('abort',cancel,{once:true});
      flight.result.then(value=>{
        detach();
        // Another waiter may still be live when this caller's timer is late.
        if(waiter.signal.aborted||performance.now()>=waiter.deadline)reject(new GuardRequiredError(provider,true,'timeout'));
        else resolve(value);
      },error=>{detach();reject(error);});
    });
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
  function launch(provider:PoolProvider,now:number):Flight {
    const checkId=randomUUID(),progress:Progress={attempt:1,stage:'permission'},superseded=new AbortController();
    let resolve!:(value:void|'direct')=>void,reject!:(error:unknown)=>void;
    const result=new Promise<void|'direct'>((yes,no)=>{resolve=yes;reject=no;});
    const flight:Flight={checkId,result,joinUntil:Infinity,startedAt:now,progress,resolve,reject,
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
    check(provider,checkId,undefined,progress,undefined,superseded.signal).then(value=>{
      const older=finish('older');resolve(value);
      for(const one of older)one.supersede!(()=>one.resolve!(value));
    },error=>{
      // A call that failed says nothing about other checks. A refusal closes them.
      const refused=error instanceof GuardRequiredError&&(error.code==='VPN_GUARD_BLOCKED'||hostLost.has(error));
      const others=finish(refused?'all':'none');reject(error);
      for(const one of others)one.supersede!(()=>one.reject!(error));
    });
    return flight;
  }
  return (provider:PoolProvider,waiter?:Waiter,link?:(value:GuardLink)=>void):Promise<void|'direct'>=>{
    if(!requiresGuardCheck(provider))return Promise.resolve();
    if(!mode)return shared(provider,link);
    if(waiter&&(waiter.signal.aborted||performance.now()>=waiter.deadline))
      return Promise.reject(new GuardRequiredError(provider,true,'timeout'));
    const current=pending.get(provider);
    if(current){
      const now=performance.now();
      if(now<current.joinUntil&&interested(current.native!,now))return join(provider,current,waiter);
      current.native!.controller.abort();
    }
    // After an event-loop stall, an expired native flight may still await its
    // timer. Its late completion must neither admit nor evict the next wave.
    const joinUntil=Math.min(performance.now()+timeoutMs,mode==='active-poll'?waiter?.deadline??Infinity:Infinity);
    const native={controller:new AbortController(),waiters:new Set<Waiter>(),hasAcquire:false};
    const checkId=randomUUID(),progress:Progress={attempt:1,stage:'permission'};
    const result=check(provider,checkId,joinUntil,progress,native).finally(()=>{
      if(pending.get(provider)?.result===result)pending.delete(provider);
    });
    const flight:Flight={checkId,result,joinUntil,startedAt:performance.now(),progress,native};
    pending.set(provider,flight);
    return join(provider,flight,waiter);
  };
}
