// Shares one in-progress read between callers that ask at about the same time.
// A finished value is never kept: the next caller after settlement starts a
// new read. A caller joins only a read of the same policy generation whose
// join window and deadline allow it. Callers still judge the freshness
// of the returned evidence themselves. Each caller keeps its own signal and
// timeout; one caller leaving never cancels the others. The read is cancelled
// and settled when its last caller leaves, on its own deadline, or on disposal,
// even if the underlying call ignores cancellation.
export const SHARED_READ_JOIN_WINDOW_MS=250;

export interface SharedReadRequest {
  /** Policy generation the caller evaluates under. */
  generation:number;
  /** Caller's own remaining limit. Undefined means bounded only by its signal. */
  timeoutMs?:number;
  signal?:AbortSignal;
  /** Report joining immediately, even when the caller later times out. */
  onJoin?:()=>void;
}
export interface SharedReadResult<T> {value:T;joined:boolean;elapsedMs:number}
type Flight<T>={
  startedAt:number;deadline:number;controller:AbortController;
  waiters:number;settled:boolean;promise:Promise<T>;end:(error:Error)=>void;arm:(deadline:number)=>void;
};

export class SharedReadTimeoutError extends Error {
  readonly code='host_rpc_timeout';
  constructor(){super('Shared read timed out');}
}
const abortReason=(signal:AbortSignal)=>signal.reason instanceof Error?signal.reason:new DOMException('This operation was aborted','AbortError');

export function sharedFlight<K,T>(
  read:(key:K,signal:AbortSignal,timeoutMs:number|undefined,generation:number)=>Promise<T>,
  options:{lifetime?:AbortSignal;joinWindowMs?:number;
    /** The read's transport timeout is independent of individual caller limits. */
    extendDeadline?:boolean}={},
) {
  const joinWindowMs=options.joinWindowMs??SHARED_READ_JOIN_WINDOW_MS;
  const generations=new Map<number,Map<K,Flight<T>>>();
  function start(key:K,request:SharedReadRequest,now:number,flights:Map<K,Flight<T>>):Flight<T> {
    const controller=new AbortController();
    // Extra time lets a caller that joins inside the window keep its own full limit.
    const timeoutMs=request.timeoutMs===undefined?undefined:request.timeoutMs+(options.extendDeadline?0:joinWindowMs);
    const remove=()=>{
      if(flights.get(key)!==flight)return;
      flights.delete(key);
      if(!flights.size)generations.delete(request.generation);
    };
    const lifetime=options.lifetime;
    // The end of the plugin reaches the read through `onLifetime` below.
    const {signal}=controller;
    let resolveRead!:(value:T)=>void;
    let rejectRead!:(error:unknown)=>void;
    const promise=new Promise<T>((resolve,reject)=>{resolveRead=resolve;rejectRead=reject;});
    let timer:ReturnType<typeof setTimeout>|undefined;
    const arm=(deadline:number)=>{
      if(timer!==undefined)clearTimeout(timer);
      timer=undefined;flight.deadline=deadline;
      if(deadline!==Infinity)timer=setTimeout(()=>flight.end(new SharedReadTimeoutError()),Math.max(0,deadline-performance.now()));
    };
    const onLifetime=()=>flight.end(abortReason(lifetime!));
    const finish=()=>{
      if(flight.settled)return false;
      flight.settled=true;
      if(timer!==undefined)clearTimeout(timer);
      lifetime?.removeEventListener('abort',onLifetime);
      remove();
      return true;
    };
    const flight:Flight<T>={startedAt:now,deadline:timeoutMs===undefined?Infinity:now+timeoutMs,
      controller,waiters:0,settled:false,promise,arm,
      end(error){
        if(!finish())return;
        controller.abort(error);rejectRead(error);
      }};
    arm(flight.deadline);
    lifetime?.addEventListener('abort',onLifetime,{once:true});
    flights.set(key,flight);
    const failed=(error:unknown)=>{if(finish())rejectRead(error);};
    queueMicrotask(()=>{
      if(flight.settled)return;
      try {void read(key,signal,timeoutMs,request.generation).then(value=>{if(finish())resolveRead(value);},failed);}
      catch(error){failed(error);}
    });
    return flight;
  }
  function run(key:K,request:SharedReadRequest):Promise<SharedReadResult<T>> {
    const began=performance.now();
    if(request.signal?.aborted)return Promise.reject(abortReason(request.signal));
    if(options.lifetime?.aborted)return Promise.reject(abortReason(options.lifetime));
    const callerDeadline=request.timeoutMs===undefined?Infinity:began+request.timeoutMs;
    let flights=generations.get(request.generation);
    if(!flights){flights=new Map();generations.set(request.generation,flights);}
    const current=flights.get(key);
    const joinable=!!current&&!current.settled&&!current.controller.signal.aborted&&
      began-current.startedAt<=joinWindowMs&&
      (options.extendDeadline||current.deadline>=callerDeadline);
    if(joinable)request.onJoin?.();
    const flight=joinable?current:start(key,request,began,flights);
    // Let an independent transport keep running until the latest caller's limit.
    if(joinable&&options.extendDeadline&&callerDeadline>flight.deadline)flight.arm(callerDeadline);
    flight.waiters+=1;
    return new Promise<SharedReadResult<T>>((resolve,reject)=>{
      let done=false,timer:ReturnType<typeof setTimeout>|undefined;
      const finish=(settle:()=>void)=>{
        if(done)return;done=true;
        if(timer!==undefined)clearTimeout(timer);
        request.signal?.removeEventListener('abort',onAbort);
        flight.waiters-=1;
        // The last caller to leave an unfinished read cancels and settles it.
        if(flight.waiters===0&&!flight.settled)flight.end(new DOMException('No caller is waiting','AbortError'));
        settle();
      };
      const onAbort=()=>finish(()=>reject(abortReason(request.signal!)));
      request.signal?.addEventListener('abort',onAbort,{once:true});
      if(request.timeoutMs!==undefined)timer=setTimeout(()=>finish(()=>reject(new SharedReadTimeoutError())),request.timeoutMs);
      flight.promise.then(
        value=>finish(()=>resolve({value,joined:joinable,elapsedMs:Math.max(0,performance.now()-began)})),
        error=>finish(()=>reject(error)),
      );
    });
  }
  return {run,inFlight:()=>[...generations.values()].reduce((count,flights)=>count+flights.size,0)};
}
