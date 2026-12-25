import type {GuardDiagnostic} from './guard-network.js';
import {GuardRequiredError} from './network-errors.js';
import {hardReasons} from './native-guard.js';

/** A running session is renewed at once while Guard confirmed its machine as direct this recently. */
export const NATIVE_DIRECT_FRESH_MS=30_000;
/** Without an answer from Guard it is still renewed until the last confirmation is this old. */
export const NATIVE_DIRECT_GRACE_MS=90_000;
/** Half of a poll's time, so that a poll that waited in vain can still be answered. */
export const NATIVE_DIRECT_CHECK_MS=4_000;
/** Time a waiting poll keeps for the checks and the renewal that follow. */
const RENEWAL_RESERVE_MS=500;
const MAX_HOSTS=64;
// Guard did not answer, or a direct machine is not connected right now. Anything else that is
// not a permission for a direct machine ends the confirmation.
const LATE=new Set<string|undefined>(['timeout','cancelled','rpc_failed','check_failed','host_unavailable']);

/** V5 says `vpn_unavailable` also for a check without an answer, so only the ordinary check can tell. */
const hardRefusalSchema=hardReasons.exclude(['vpn_unavailable']);

type Budget={signal:AbortSignal;deadline:number;check:()=>void;onCheck?:(checkId:string)=>void};
type Waiter={signal:AbortSignal;deadline:number;onCheck:(checkId:string)=>void};
export type NativeDirectCheck=(waiter:Waiter)=>Promise<void|'direct'>;
type Known={generation:number;at:number;extended:boolean};
type Flight={generation:number;checkId?:string;settled:Promise<GuardRequiredError|undefined>};

/**
 * Remembers which machines Guard has confirmed as direct. Only the renewal of a session that
 * already runs there may use it. A new session, another kind of request and a machine that
 * requires VPN never do.
 */
export class NativeDirectHosts {
  private readonly known=new Map<string,Known>();
  /** When and why a machine last lost its confirmation. An older check that ends later cannot restore it. */
  private readonly ended=new Map<string,{at:number;refusal?:GuardRequiredError}>();
  private readonly flights=new Map<string,Flight>();
  constructor(
    private readonly checkFor:(hostId:string,generation:number)=>NativeDirectCheck,
    /** Guard tells a late check of a direct machine from a refusal. Older versions do not. */
    private readonly tellsLate:()=>boolean,
    private readonly lifetime:AbortSignal,
    private readonly onExtended:(event:{hostId:string;checkId:string|null;confirmedAgoMs:number})=>void=()=>{},
  ){}

  /** Every finished Guard check of a native machine, whoever asked for it. */
  observe(hostId:string,generation:number,event:GuardDiagnostic):void {
    if(event.outcome==='superseded')return;
    const now=performance.now();
    if(event.outcome==='direct'){
      // What Guard saw is as old as the start of the check.
      const at=now-event.durationMs,known=this.known.get(hostId);
      if(at<(this.ended.get(hostId)?.at??-Infinity)||known&&(known.generation>generation||known.generation===generation&&known.at>=at))return;
      put(this.known,hostId,{generation,at,extended:false});
    }else if(event.outcome!=='timeout'&&!(event.outcome==='rpc_failed'&&LATE.has(event.reason))){
      this.known.delete(hostId);
      const reason=event.outcome==='blocked'?hardRefusalSchema.safeParse(event.reason).data:undefined;
      put(this.ended,hostId,{at:now,...(reason?{refusal:new GuardRequiredError('agy',false,undefined,{checkId:event.checkId,reason})}:{})});
    }
  }

  /**
   * Lets a running session be renewed without the ordinary check, or returns undefined to ask for
   * that check. The returned function repeats the question right before the renewal and throws.
   */
  async renew(hostId:string,generation:number,budget:Budget):Promise<(()=>void)|undefined> {
    const age=()=>{
      const known=this.known.get(hostId);
      return known?.generation===generation?performance.now()-known.at:Infinity;
    };
    const first=age();
    if(first>NATIVE_DIRECT_GRACE_MS)return undefined;
    const fresh=first<=NATIVE_DIRECT_FRESH_MS;
    if(!fresh&&!this.tellsLate())return undefined;
    const flight=this.start(hostId,generation);
    if(flight.checkId!==undefined)budget.onCheck?.(flight.checkId);
    const recheck=()=>{
      if(age()<=NATIVE_DIRECT_GRACE_MS)return;
      throw !this.known.has(hostId)&&this.ended.get(hostId)?.refusal||new GuardRequiredError('agy',true,'rpc_failed');
    };
    if(fresh)return recheck;
    const refusal=await within(flight.settled,budget);
    budget.check();
    // Guard's own answer about the machine. A refusal for want of VPN goes to the ordinary check.
    if(refusal?.code==='VPN_GUARD_BLOCKED'&&hardRefusalSchema.safeParse(refusal.nativeDenial?.reason).success)throw refusal;
    const known=this.known.get(hostId);
    if(!this.tellsLate()||known?.generation!==generation)return undefined;
    const confirmedAgoMs=age();
    if(confirmedAgoMs>NATIVE_DIRECT_GRACE_MS)throw refusal??new GuardRequiredError('agy',true,'timeout');
    if(confirmedAgoMs>NATIVE_DIRECT_FRESH_MS&&!known.extended){
      known.extended=true;
      try{this.onExtended({hostId,checkId:flight.checkId??null,confirmedAgoMs:Math.round(confirmedAgoMs)});}catch{/* Diagnostics cannot change admission. */}
    }
    return recheck;
  }

  /** One check per machine at a time, shared by all its sessions and tied to none of them. */
  private start(hostId:string,generation:number):Flight {
    const running=this.flights.get(hostId);
    if(running?.generation===generation)return running;
    const flight:Flight={generation,settled:Promise.resolve(undefined)};
    this.flights.set(hostId,flight);
    flight.settled=this.checkFor(hostId,generation)({signal:this.lifetime,deadline:performance.now()+NATIVE_DIRECT_CHECK_MS,
      onCheck:checkId=>{flight.checkId=checkId;}}).then(()=>undefined,
      error=>error instanceof GuardRequiredError?error:new GuardRequiredError('agy',true,'rpc_failed'))
      .finally(()=>{if(this.flights.get(hostId)===flight)this.flights.delete(hostId);});
    return flight;
  }
}

function put<T>(map:Map<string,T>,key:string,value:T):void {
  // The longest unseen machine only loses its confirmation.
  map.delete(key);
  if(map.size>=MAX_HOSTS)map.delete(map.keys().next().value!);
  map.set(key,value);
}

/** The outcome of the check, or undefined when this poll cannot wait any longer. */
async function within<T>(work:Promise<T>,{signal,deadline}:Budget):Promise<T|undefined> {
  let done!:()=>void;
  const stopped=new Promise<undefined>(resolve=>{done=()=>resolve(undefined);});
  const timer=setTimeout(done,Math.max(0,Math.ceil(deadline-performance.now()-RENEWAL_RESERVE_MS)));
  signal.addEventListener('abort',done,{once:true});
  try{return signal.aborted?undefined:await Promise.race([work,stopped]);}
  finally{clearTimeout(timer);signal.removeEventListener('abort',done);}
}
