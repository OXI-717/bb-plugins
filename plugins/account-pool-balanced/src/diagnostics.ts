// Comparison reports include both windows and repeat the current period.
// Leave space for account status and the rest of the 1 MiB CLI response.
export const MAX_DIAGNOSTIC_PAIRS = 512;
type Overload = {model:string;server_is_overloaded:number;service_unavailable_error:number};
type HistoryRow = {
 hour:number;provider:string;queueWaits:number;queueWaitMs:number;queueFailures:number;
 accountId?:string|null;codexSseOverloads?:number;codexOverloads?:readonly Overload[];
};
const add = (a:number,b:number) => Math.min(Number.MAX_SAFE_INTEGER,a+b);

/** Aggregates only fixed metadata fields; never serializes input objects. */
export function summarizeDiagnostics(period:{from:number;to:number}, history:Iterable<HistoryRow>, fresh:readonly {at:number;provider:string;event:string;durationMs:number|null;guardPhase?:string}[]) {
 const overloads = new Map<string,Overload & {accountId:string}>();
 let overloadTotal = 0, overloadOmitted = 0;
 const totals=new Map<string,{provider:string;queueWaits:number;queueWaitMs:number;queueFailures:number}>();
 for(const r of history){
  if(r.hour<period.from||r.hour>=period.to)continue;
  if(r.provider==='codex' && r.codexSseOverloads){
   overloadTotal=add(overloadTotal,r.codexSseOverloads);
   let attributed=0;
   if(r.accountId)for(const d of r.codexOverloads??[]){
    const key=JSON.stringify([r.accountId,d.model]);
    if(overloads.size>=MAX_DIAGNOSTIC_PAIRS&&!overloads.has(key))continue;
    const entry=overloads.get(key)??{accountId:r.accountId,model:d.model,server_is_overloaded:0,service_unavailable_error:0};
    entry.server_is_overloaded=add(entry.server_is_overloaded,d.server_is_overloaded);
    entry.service_unavailable_error=add(entry.service_unavailable_error,d.service_unavailable_error);
    attributed=add(add(attributed,d.server_is_overloaded),d.service_unavailable_error);
    overloads.set(key,entry);
   }
   overloadOmitted=add(overloadOmitted,Math.max(0,r.codexSseOverloads-attributed));
  }
  const t=totals.get(r.provider)??{provider:r.provider,queueWaits:0,queueWaitMs:0,queueFailures:0};
  t.queueWaits+=r.queueWaits;t.queueWaitMs+=r.queueWaitMs;t.queueFailures+=r.queueFailures;totals.set(r.provider,t);
 }
 const stages=new Map<string,{provider:string;stage:string;events:number;samples:number;sumMs:number;maxMs:number|null}>();
 for(const r of fresh){
  if(r.at<period.from||r.at>=period.to||!['queue-wait','guard-check','auth-refresh'].includes(r.event))continue;
  const stage=r.event==='guard-check'?`guard-check:${r.guardPhase??'unknown'}`:r.event;
  const key=JSON.stringify([r.provider,stage]);
  const s=stages.get(key)??{provider:r.provider,stage,events:0,samples:0,sumMs:0,maxMs:null};s.events++;
  if(r.durationMs!==null){s.samples++;s.sumMs+=r.durationMs;s.maxMs=Math.max(s.maxMs??0,r.durationMs);}stages.set(key,s);
 }
 return {codexOverloads:[...overloads.values()],overloadTotal,overloadOmitted,history:[...totals.values()].map(t=>({...t,meanQueueWaitMs:t.queueWaits?t.queueWaitMs/t.queueWaits:null})),
 fresh:[...stages.values()].map(s=>({...s,meanMs:s.samples?s.sumMs/s.samples:null})),
 limitations:['History uses whole UTC hour buckets, grouped by provider/account; client/project dimensions are unavailable.',
 'Fresh stages are retained events only, may overlap, and are not additive. Missing stages have no samples; no percentiles or inferred queue depth.',
 'History has no event-level freshness timestamp. Empty data does not prove absence of traffic.']};
}
