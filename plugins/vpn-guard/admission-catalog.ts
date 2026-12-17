import {z} from 'zod';
import {abortableDelay} from './delay.js';
import {sharedFlight} from './shared-flight.js';

type Machine={id:string;name:string;status:string;lifecycle:{phase:string}};
type Catalog={
  list(input:{signal:AbortSignal}):Promise<Machine[]>;
  get(input:{hostId:string;signal:AbortSignal}):Promise<Machine>;
};

const lookupError=z.object({
  status:z.number().optional(),code:z.string().optional(),body:z.unknown().optional(),
});
function lookupDenied(error:unknown){
  const parsed=lookupError.safeParse(error);
  if(!parsed.success)return false;
  const {status,code}=parsed.data;
  const body=z.object({code:z.string()}).safeParse(parsed.data.body).data;
  return status===401||status===403||status===404||status===410||
    [code,body?.code].some(value=>value==='host_not_found'||value==='host_unavailable');
}

export function catalogMetrics(){
  return {
    hostsListJoined:false,lookupJoined:false,lookupAfterMs:null as number|null,
    catalogSource:'none' as 'none'|'list'|'get'|'pending',
  };
}

const POINT_LOOKUP_DELAY_MS=1800;
const MAX_DELAY_DRIFT_MS=250;
const MIN_REMAINING_MS=450;

type Request={
  hostId:string;generation:number;signal:AbortSignal;deadline:number;
  canLookup:()=>boolean;metrics:ReturnType<typeof catalogMetrics>;
};

// Keep the normal shared list for concurrent checks on different machines.
// One speculative point read is allowed only while the list is still pending.
// It has to prove the same active, enrolled host within the original deadline.
export function admissionCatalog(api:Catalog,lifetime:AbortSignal){
  const options={lifetime,extendDeadline:true};
  // Only staggered list reads get the longer join window. Point lookups
  // and VPN evidence keep the narrower default. No settled value is reused.
  const lists=sharedFlight<'catalog',Machine[]>((_key,signal)=>api.list({signal}),{...options,joinWindowMs:1000});
  const lookups=sharedFlight<string,Machine>(async(hostId,signal)=>{
    // Coalesce callers whose delay timers fired together, even for an SDK
    // implementation that resolves get() during the very next microtask.
    await abortableDelay(signal,0);
    signal.throwIfAborted();
    return api.get({hostId,signal});
  },options);
  const list=async(generation:number)=>(await lists.run('catalog',{generation})).value;

  async function connected({hostId,generation,signal,deadline,canLookup,metrics}:Request){
    const began=performance.now();
    const local=new AbortController();
    const scope=AbortSignal.any([signal,local.signal]);
    const remaining=()=>Math.max(1,Math.ceil(deadline-performance.now()));
    metrics.catalogSource='pending';
    const pending=lists.run('catalog',{generation,signal:scope,timeoutMs:remaining(),
      onJoin:()=>{metrics.hostsListJoined=true;}})
      .then(({value})=>value.find(h=>h.id===hostId)?.status==='connected')
      .catch(()=>false);
    try {
      const first=await Promise.race([pending,abortableDelay(scope,POINT_LOOKUP_DELAY_MS).then(()=>null)]);
      if(first!==null){
        metrics.catalogSource='list';
        return first;
      }
      // When the event loop itself is late, avoid adding load to a saturated server.
      const elapsed=performance.now()-began;
      if(scope.aborted||elapsed>POINT_LOOKUP_DELAY_MS+MAX_DELAY_DRIFT_MS||remaining()<MIN_REMAINING_MS||!canLookup()){
        const result=await pending;
        metrics.catalogSource='list';
        return result;
      }
      metrics.lookupAfterMs=elapsed;
      const targeted=lookups.run(hostId,{generation,signal:scope,timeoutMs:remaining(),
        onJoin:()=>{metrics.lookupJoined=true;}})
        .then(({value})=>value?.id===hostId&&value.status==='connected'&&value.lifecycle?.phase==='active')
        .catch(error=>lookupDenied(error)?false:null);
      // A transport error supplies no new evidence. Only the original live
      // list can still confirm the host. A negative answer is definitive.
      const winner=await Promise.race([
        pending.then(ok=>({source:'list' as const,ok})),
        targeted.then(ok=>({source:'get' as const,ok})),
      ]);
      if(winner.ok===null){
        const result=await pending;
        metrics.catalogSource='list';
        return result;
      }
      metrics.catalogSource=winner.source;
      return winner.ok;
    } finally {
      // Detach only this caller. A shared read may still have other waiters.
      local.abort();
    }
  }
  return {list,connected};
}
