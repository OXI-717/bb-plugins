// Shares one in-progress read between callers that ask at about the same time.
// A finished value is never kept: the next caller after settlement starts a
// new read. A caller joins only a read of the same policy generation that
// started within a short window before its own request and that will run at
// least as long as the caller's own limit. Callers still judge the freshness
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
  startedAt:number;deadline:number;generation:number;controller:AbortController;
  waiters:number;settled:boolean;promise:Promise<T>;end:(error:Error)=>void;arm:(deadline:number)=>void;
};

export class SharedReadTimeoutError extends Error {
  readonly code='host_rpc_timeout';
  constructor(){super('Shared read timed out');}
}
const abortReason=(signal:AbortSignal)=>signal.reason instanceof Error?signal.reason:new DOMException('This operation was aborted','AbortError');

export function sharedFlight<K,T>(
  read:(key:K,signal:AbortSignal,timeoutMs:number|undefined)=>Promise<T>,
  options:{lifetime?:AbortSignal;joinWindowMs?:number;
    /** The read takes no timeout of its own, so a later joiner may extend the deadline to its own limit. */
    extendDeadline?:boolean}={},
) {
  const joinWindowMs=options.joinWindowMs??SHARED_READ_JOIN_WINDOW_MS;
  const flights=new Map<K,Flight<T>>();
  function start(key:K,request:SharedReadRequest,now:number):Flight<T> {
    const controller=new AbortController();
    // Extra time lets a caller that joins inside the window keep its own full limit.
    const timeoutMs=request.timeoutMs===undefined?undefined:request.timeoutMs+joinWindowMs;
    const lifetime=options.lifetime;
    const signal=lifetime?AbortSignal.any([lifetime,controller.signal]):controller.signal;
    let end:(error:Error)=>void=()=>{};
    const ended=new Promise<never>((_,reject)=>{end=reject;});
    ended.catch(()=>undefined);
    let timer:ReturnType<typeof setTimeout>|undefined;
    const arm=(deadline:number)=>{
      if(timer!==undefined)clearTimeout(timer);
      timer=undefined;flight.deadline=deadline;
      if(deadline!==Infinity)timer=setTimeout(()=>flight.end(new SharedReadTimeoutError()),Math.max(0,deadline-performance.now()));
    };
    const onLifetime=()=>flight.end(abortReason(lifetime!));
    const flight:Flight<T>={startedAt:now,deadline:timeoutMs===undefined?Infinity:now+timeoutMs,generation:request.generation,
      controller,waiters:0,settled:false,promise:undefined as unknown as Promise<T>,arm,
      // Ends the internal race and cancels the read. Idempotent.
      end(error){
        if(flight.settled)return;
        if(flights.get(key)===flight)flights.delete(key);
        controller.abort(error);end(error);
      }};
    arm(flight.deadline);
    lifetime?.addEventListener('abort',onLifetime,{once:true});
    flight.promise=Promise.race([Promise.resolve().then(()=>read(key,signal,timeoutMs)),ended]).finally(()=>{
      flight.settled=true;
      if(timer!==undefined)clearTimeout(timer);
      lifetime?.removeEventListener('abort',onLifetime);
      if(flights.get(key)===flight)flights.delete(key);
    });
    flight.promise.catch(()=>undefined);
    flights.set(key,flight);
    return flight;
  }
  function run(key:K,request:SharedReadRequest):Promise<SharedReadResult<T>> {
    const began=performance.now();
    if(request.signal?.aborted)return Promise.reject(abortReason(request.signal));
    if(options.lifetime?.aborted)return Promise.reject(abortReason(options.lifetime));
    const callerDeadline=request.timeoutMs===undefined?Infinity:began+request.timeoutMs;
    const current=flights.get(key);
    const joinable=!!current&&!current.settled&&!current.controller.signal.aborted&&
      current.generation===request.generation&&began-current.startedAt<=joinWindowMs&&
      (options.extendDeadline||current.deadline>=callerDeadline);
    if(joinable)request.onJoin?.();
    const flight=joinable?current:start(key,request,began);
    // Never shorten a joiner's limit: a read without its own timeout runs until its latest caller's limit.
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
  return {run,inFlight:()=>flights.size};
}
