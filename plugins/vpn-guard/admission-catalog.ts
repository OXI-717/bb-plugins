import {z} from 'zod';
import {abortableDelay} from './delay.js';
import {sharedFlight,type SharedReadRequest} from './shared-flight.js';
import {errorCategory} from './remote-evidence.js';

type Machine={id:string;name:string;status:string};
type Catalog={
  list(input:{signal:AbortSignal}):Promise<Machine[]>;
  get(input:{hostId:string;signal:AbortSignal}):Promise<unknown>;
};

const activeMachine=z.object({id:z.string().min(1),status:z.literal('connected'),lifecycle:z.object({phase:z.literal('active')})});
const confirms=(value:unknown,id:string)=>activeMachine.safeParse(value).data?.id===id;

// Only a positively identified network failure justifies a second catalog call.
// An SDK response, a denial or an unknown exception never does.
const networkCode=z.enum(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENETUNREACH','EHOSTUNREACH','EPIPE','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET']);
const absent=z.undefined().optional();
const noResponse={status:absent,statusCode:absent,body:absent,response:absent,error:absent,
  name:z.enum(['Error','TypeError','SocketError','ConnectTimeoutError']).optional()};
const transportFailure=z.union([
  z.object({...noResponse,code:networkCode,cause:absent}),
  z.object({...noResponse,code:absent,cause:z.object({...noResponse,code:networkCode,cause:absent})}),
]);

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
  pointFirst:boolean;canLookup:()=>boolean;metrics:ReturnType<typeof catalogMetrics>;
};

// Native AGY V4 and direct dispatch start with the requested machine.
export function admissionCatalog(api:Catalog,lifetime:AbortSignal,onListTimeout:()=>void){
  const options={lifetime,extendDeadline:true};
  const lists=sharedFlight<'catalog',Machine[]>((_key,signal)=>api.list({signal}),{...options,joinWindowMs:1000});
  const readList=(request:SharedReadRequest)=>lists.run('catalog',request).catch(error=>{
    if(errorCategory(error)==='timeout')onListTimeout();
    throw error;
  });
  const directPoints=sharedFlight<string,unknown>((hostId,signal)=>{
    signal.throwIfAborted();
    return api.get({hostId,signal});
  },{...options,joinWindowMs:Infinity});
  const points=sharedFlight<string,unknown>((hostId,signal)=>{
    signal.throwIfAborted();
    return api.get({hostId,signal});
  },options);
  const lookups=sharedFlight<string,unknown>(async(hostId,signal)=>{
    // Coalesce callers whose delay timers fired together, even for an SDK
    // implementation that resolves get() during the very next microtask.
    await abortableDelay(signal,0);
    signal.throwIfAborted();
    return api.get({hostId,signal});
  },options);
  const list=async(generation:number)=>(await readList({generation})).value;

  async function directConnected({hostId,generation,signal,deadline,metrics}:Omit<Request,'pointFirst'|'canLookup'>){
    metrics.catalogSource='get';
    metrics.lookupAfterMs=0;
    try {
      const {value}=await directPoints.run(hostId,{generation,signal,timeoutMs:Math.max(1,Math.ceil(deadline-performance.now())),
        onJoin:()=>{metrics.lookupJoined=true;}});
      return !signal.aborted&&!lifetime.aborted&&performance.now()<deadline&&confirms(value,hostId);
    } catch {return false;}
  }

  async function nativeConnected({hostId,generation,signal,deadline,metrics,canLookup}:Request){
    const live=()=>!signal.aborted&&!lifetime.aborted&&performance.now()<deadline;
    const remaining=()=>Math.max(1,Math.ceil(deadline-performance.now()));
    if(!live())return false;
    metrics.catalogSource='get';
    metrics.lookupAfterMs=0;
    const point=await points.run(hostId,{generation,signal,timeoutMs:remaining(),
      onJoin:()=>{metrics.lookupJoined=true;}})
      .then(({value})=>confirms(value,hostId),error=>transportFailure.safeParse(error).success?null:false);
    if(!live())return false;
    if(point!==null)return point;
    if(!canLookup())return false;
    metrics.catalogSource='list';
    try {
      const {value}=await readList({generation,signal,timeoutMs:remaining(),
        onJoin:()=>{metrics.hostsListJoined=true;}});
      if(!Array.isArray(value))return false;
      const matches=value.filter(host=>host.id===hostId);
      return live()&&matches.length===1&&confirms(matches[0],hostId);
    } catch {return false;}
  }

  async function connected(request:Request){
    if(request.pointFirst)return nativeConnected(request);
    const {hostId,generation,signal,deadline,canLookup,metrics}=request;
    const began=performance.now();
    const local=new AbortController();
    const scope=AbortSignal.any([signal,local.signal]);
    const remaining=()=>Math.max(1,Math.ceil(deadline-performance.now()));
    metrics.catalogSource='pending';
    const pending=readList({generation,signal:scope,timeoutMs:remaining(),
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
        .then(({value})=>confirms(value,hostId))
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
  return {list,connected,directConnected};
}
