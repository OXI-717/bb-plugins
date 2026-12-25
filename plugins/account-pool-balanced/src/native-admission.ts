import {CALENDAR_WEEK,windowAllowance,windowOpensAt,type ProgressiveCap,type WorkWeek} from './balancer.js';
import {nativeQuotaMaxAgeMs,type NativeQuotaView,type NativeQuotaWindows} from './native-quota-wire.js';

type Row=NativeQuotaView['rows'][number];
const HOUR_MS=3_600_000;
const LENGTH_MS:Record<Row['window'],number>={fiveHour:5*HOUR_MS,weekly:7*24*HOUR_MS};
/** A share computed from a percentage can miss the cap by the last bit; the cap itself is already closed. */
const EXACT=1e-9;

export interface NativeQuotaVerdict {
  state:'open'|'reserve-only'|'exhausted'|'quota-unknown';
  /** When ordinary sessions can start again. */
  opensAt:number|null;
  /** When priority threads can: the cap does not bind them, an exhausted window does. */
  priorityOpensAt:number|null;
  /** Some, but not all model groups are exhausted. The account serves, another one is a better choice. */
  partly:boolean;
  windows:NativeQuotaWindows;
}

/** What one stored measurement says about new sessions. The same cap as for other providers,
 * applied to both windows. A window that has been reset since holds nothing back. */
export function assessNativeQuota(reading:NativeQuotaView|undefined,cap:ProgressiveCap|null,now:number,week:WorkWeek=CALENDAR_WEEK):NativeQuotaVerdict{
  const rows=(reading?.rows??[]).map(row=>{
    const window={utilization:(100-row.remainingPercent)/100+EXACT,resetAt:row.resetAt,lengthMs:LENGTH_MS[row.window]};
    const current=row.resetAt>now,limit=cap&&current?windowAllowance(cap,window,now,week):null;
    return {...row,used:(100-row.remainingPercent)/100,limit,spent:current&&row.remainingPercent<=0,
      closedUntil:cap&&limit!==null&&window.utilization>=limit?windowOpensAt(cap,window,now,week):null};
  });
  const recent=reading!==undefined&&reading.observedAt<=now&&now-reading.observedAt<nativeQuotaMaxAgeMs;
  const shown=(name:Row['window'])=>{
    // The group that closes the window decides what is shown, otherwise the busiest one.
    const [row]=rows.filter(r=>r.window===name).sort((a,b)=>Number(b.resetAt>now)-Number(a.resetAt>now)||
      Number(b.closedUntil!==null)-Number(a.closedUntil!==null)||b.used-a.used);
    return row?{utilization:row.used,resetAt:row.resetAt,observedAt:reading!.observedAt,stale:!recent||row.resetAt<=now,limit:row.limit}:null;
  };
  const windows={fiveHour:shown('fiveHour'),weekly:shown('weekly')};
  const known=recent&&rows.some(row=>row.resetAt>now);
  if(!known)return {state:'quota-unknown',opensAt:null,priorityOpensAt:null,partly:false,windows};
  // Which model a session will use is not known here, so only an account without any usable group is exhausted.
  const groups=[...new Set(rows.map(row=>row.group))].map(group=>Math.max(0,...rows.filter(row=>row.group===group&&row.spent).map(row=>row.resetAt)));
  const spentUntil=Math.min(...groups),capUntil=Math.max(0,...rows.map(row=>row.closedUntil??0));
  const opensAt=Math.max(spentUntil,capUntil)||null;
  return {state:spentUntil?'exhausted':capUntil?'reserve-only':'open',opensAt,priorityOpensAt:spentUntil||null,
    partly:!spentUntil&&groups.some(until=>until>0),windows};
}
