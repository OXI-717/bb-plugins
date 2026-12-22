export const SLOW_POLL_MS=250;
export const POLL_SUMMARY_INTERVAL_MS=60_000;
/** Configuration allows 256 machines, so active entries never evict each other. */
export const MAX_TRACKED_HOSTS=256;

type Poll={hostId:string;allowed:boolean;reason:string;elapsedMs:number;queuedMs:number};
export type PollSummary={windowMs:number;polls:number;p95Ms:number;maxMs:number;reason:string;reasons:Record<string,number>};

/**
 * Decides which poll outcomes need their own log line. Quick allowed polls that
 * repeat the machine's previous decision are only counted, then reported once per
 * interval. Memory is fixed: one counter per millisecond below the slow threshold,
 * a small set of allowed reasons and a capped map of last decisions.
 */
export function pollLog(emit:(summary:PollSummary)=>void) {
  const lastReason=new Map<string,string>();
  // Aggregated polls are always faster than SLOW_POLL_MS.
  const histogram=new Uint32Array(SLOW_POLL_MS);
  let polls=0,maxMs=0,reason='',reasons:Record<string,number>={},startedAt=0;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let closed=false;

  function reset() {
    clearTimeout(timer);
    timer=undefined;
    histogram.fill(0);
    polls=0;maxMs=0;reason='';reasons={};
  }
  function p95() {
    const rank=Math.ceil(polls*0.95);
    let seen=0;
    for(let ms=0;ms<histogram.length;ms++) {
      seen+=histogram[ms]!;
      // Report the bucket's upper edge, never more than the observed maximum.
      if(seen>=rank)return Math.min(ms+1,maxMs);
    }
    return maxMs;
  }
  function flush() {
    const summary={windowMs:Math.round(performance.now()-startedAt),polls,p95Ms:p95(),maxMs,reason,reasons};
    reset();
    try{emit(summary);}catch{ /* Diagnostics never interrupt protection. */ }
  }
  return {
    /** Returns null for a counted poll, otherwise the details for an immediate line. */
    record(poll:Poll):{previousReason?:string}|null {
      if(closed)return null;
      // A caller cancellation says nothing about the machine.
      if(poll.reason==='cancelled')return {};
      const previousReason=lastReason.get(poll.hostId);
      lastReason.delete(poll.hostId);
      lastReason.set(poll.hostId,poll.reason);
      if(lastReason.size>MAX_TRACKED_HOSTS)lastReason.delete(lastReason.keys().next().value!);
      const changed=previousReason!==poll.reason;
      if(changed&&previousReason!==undefined)return {previousReason};
      if(changed||!poll.allowed||poll.elapsedMs>=SLOW_POLL_MS||poll.queuedMs>=SLOW_POLL_MS)return {};
      if(!polls) {
        startedAt=performance.now();
        timer=setTimeout(flush,POLL_SUMMARY_INTERVAL_MS);
        timer.unref?.();
      }
      polls++;
      histogram[Math.floor(Math.max(0,poll.elapsedMs))]!++;
      maxMs=Math.max(maxMs,poll.elapsedMs);
      reason=poll.reason;
      reasons[reason]=(reasons[reason]??0)+1;
      return null;
    },
    close() {closed=true;reset();lastReason.clear();},
  };
}
