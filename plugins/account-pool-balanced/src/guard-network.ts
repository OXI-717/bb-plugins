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
export interface GuardReadTrace {checkId:string;attempt:1|2;stage:(value:GuardStage)=>void;host:(value:string)=>void;detail?:(value:GuardReadDetail)=>void;checkDeadline?:()=>void;}
export interface GuardDiagnostic {
  checkId:string;provider:PoolProvider;attempt:1|2;stage:GuardStage;hostId:string|null;
  outcome:'allowed'|'direct'|'blocked'|'timeout'|'invalid_decision'|'rpc_failed';
  durationMs:number;deadlineMs:number;deadlineOverrunMs:number;stageMs:Partial<Record<GuardStage,number>>;
  reason?:NonNullable<GuardRequiredError['nativeDenial']>['reason'];
  guardTimings?:NativeGuardTimings|null;hostLookup?:'guard'|'pooler';
}
export type GuardRead=(provider:PoolProvider,signal:AbortSignal,trace:GuardReadTrace)=>Promise<unknown>;
// Budget is per fresh read. A timeout permits one more read, never an upstream replay.
export const GUARD_CHECK_TIMEOUT_MS=4000;
export function createGuardNetworkCheck(read:GuardRead,timeoutMs=GUARD_CHECK_TIMEOUT_MS,observe?:(event:GuardDiagnostic)=>void,mode?:'native') {
  const pending=new Map<PoolProvider,{result:Promise<void|'direct'>;joinUntil:number}>();
  const check=async(provider:PoolProvider)=>{
    const checkId=randomUUID();
    const checkOnce=async(attempt:1|2)=>{
      const started=performance.now();let stageStarted=started;
      let stage:GuardStage='permission',hostId:string|null=null;
      const stageMs:Partial<Record<GuardStage,number>>={};
      let outcome:GuardDiagnostic['outcome']='rpc_failed';
      let reason:GuardDiagnostic['reason'];
      let detail:GuardReadDetail={};
      let timer:ReturnType<typeof setTimeout>|undefined;
      const controller=new AbortController();let timedOut=false,finished=false;
      // A stalled event loop can resume a promise before its timeout callback.
      const checkDeadline=()=>{
        if(performance.now()-started<timeoutMs)return;
        timedOut=true;
        controller.abort();
        throw new GuardRequiredError(provider,true,'timeout',mode?{checkId,reason:'timeout'}:undefined);
      };
      const trace:GuardReadTrace={checkId,attempt,checkDeadline,stage(value){
        // A late operation must not advance to another SDK call after cancellation.
        controller.signal.throwIfAborted();if(finished)return;
        const at=performance.now();stageMs[stage]=(stageMs[stage]??0)+Math.max(0,at-stageStarted);
        stage=value;stageStarted=at;
      },host(value){if(!finished&&/^host_[a-z0-9]{6,32}$/.test(value))hostId=value;},
      detail(value){if(!finished)detail={...detail,...value};}};
      try {
        const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{
          timedOut=true;reject(new GuardRequiredError(provider,true,'timeout',mode?{checkId,reason:'timeout'}:undefined));controller.abort();
        },timeoutMs);});
        const value=await Promise.race([Promise.resolve().then(()=>read(provider,controller.signal,trace)),timeout]);
        const parsed=anyGuardDecisionSchema.safeParse(value);
        if(!parsed.success)throw new GuardRequiredError(provider,true,'invalid_decision');
        if(!parsed.data.allowed)throw new GuardRequiredError(provider);
        checkDeadline();
        outcome=parsed.data.reason==='direct'?'direct':'allowed';
        return outcome==='direct'?'direct' as const:undefined;
      }catch(error){
        const category=timedOut?'timeout':'rpc_failed';
        const safe=error instanceof GuardRequiredError?error:new GuardRequiredError(provider,true,category,mode?{checkId,reason:category}:undefined);
        reason=safe.nativeDenial?.reason;
        outcome=safe.code==='VPN_GUARD_BLOCKED'?'blocked':safe.failureReason??'rpc_failed';throw safe;
      }finally{
        finished=true;if(timer!==undefined)clearTimeout(timer);
        const durationMs=Math.max(0,performance.now()-started);
        stageMs[stage]=(stageMs[stage]??0)+Math.max(0,performance.now()-stageStarted);
        try{observe?.({checkId,provider,attempt,stage,hostId,outcome,durationMs,deadlineMs:timeoutMs,
          deadlineOverrunMs:timedOut?Math.max(0,durationMs-timeoutMs):0,stageMs:{...stageMs},...(reason?{reason}:{}),...detail});}catch{/* Diagnostics cannot change admission. */}
      }
    };
    try{return await checkOnce(1);}
    catch(error){
      if(mode||!(error instanceof GuardRequiredError)||error.failureReason!=='timeout')throw error;
      return checkOnce(2);
    }
  };
  return (provider:PoolProvider):Promise<void|'direct'>=>{
    if(!requiresGuardCheck(provider))return Promise.resolve();
    const current=pending.get(provider);
    if(current&&performance.now()<current.joinUntil)return current.result;
    // Share only work still in progress. No completed permission is retained,
    // and new waiters cannot extend the original two-attempt deadline.
    // After an event-loop stall, an expired native flight may still await its
    // timer. Its late completion must neither admit nor evict the next wave.
    const joinUntil=mode==='native'?performance.now()+timeoutMs:Infinity;
    const result=check(provider).finally(()=>{
      if(pending.get(provider)?.result===result)pending.delete(provider);
    });
    pending.set(provider,{result,joinUntil});return result;
  };
}
