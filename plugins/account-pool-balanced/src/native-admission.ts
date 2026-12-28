import {scheduleAllows} from './account-policy.js';
import type {Account,AccountPolicy} from './contracts.js';
import {overrideHolds,scheduleOpensAt} from './native-settings.js';
import {NATIVE_MODEL_GROUPS,REPORTED_NAMES,groupsRecognized,reportedGroupOf,type NativeModelGroup} from './native-model-groups.js';
import {CALENDAR_WEEK,allowedUtilization,windowOpensAt,type ProgressiveCap,type WorkWeek} from './progressive-cap.js';
import {nativeQuotaMaxAgeMs,type NativeAccountAdmission,type NativeQuotaView,type NativeQuotaWindows} from './native-quota-wire.js';
import {currentWeeklyBudget} from './weekly-budget.js';

type Row=NativeQuotaView['rows'][number];
const HOUR_MS=3_600_000;
const LENGTH_MS:Record<Row['window'],number>={fiveHour:5*HOUR_MS,weekly:7*24*HOUR_MS};
/** A share computed from a percentage can miss the cap by the last bit; the cap itself is already closed. */
const EXACT=1e-9;
/** Used share from which an old measurement no longer speaks for the account. */
const NEARLY_SPENT=.9;

/** The limits of one account. Without any of them only an exhausted window closes it. */
export interface NativeLimits {
  /** Applies to both windows, and to neither while the account has a weekly rule. */
  cap?:ProgressiveCap|null;
  /** The pool's cap of a reserve account without one of its own. Like elsewhere it applies to the week alone. */
  reserveCap?:ProgressiveCap|null;
  policy?:AccountPolicy;
  weeklyBudget?:Account['weeklyBudget'];
  /** Until the quota is used up nothing below that and no schedule holds the account back. */
  drain?:boolean;
}
export interface NativeQuotaVerdict {
  state:'open'|'reserve-only'|'exhausted'|'schedule'|'quota-unknown';
  /** False with fresh quota for no window: nothing but a limit of zero can be judged then. */
  known:boolean;
  /** Without fresh quota: the last measurement of a window that still runs is a lower bound, and it was close to the end. */
  nearlySpent:boolean;
  /** When ordinary sessions can start again. Null if they can now, and under a limit of zero: never. */
  opensAt:number|null;
  /** What keeps ordinary sessions out until then. */
  closedBy:NonNullable<NativeAccountAdmission['closedBy']>|null;
  /** When priority threads can: the limits do not bind them, an exhausted window and the schedule do. */
  priorityOpensAt:number|null;
  /** Some, but not all model groups are exhausted. The account serves, another one is a better choice. */
  partly:boolean;
  windows:NativeQuotaWindows;
}

const kept=(share:number|null|undefined)=>share==null?null:(100-share)/100;
/** The weekly rule for one model group. Its own reset decides the step; an override holds for all groups. */
function weeklyCeiling(budget:NonNullable<Account['weeklyBudget']>,overridden:boolean,row:{used:number;resetAt:number},now:number){
  const {override}=budget;
  return currentWeeklyBudget({weeklyBudget:{rule:budget.rule,override:override&&overridden?{...override,resetAt:row.resetAt}:null}},
    {sevenDayUtilization:row.used,sevenDayResetAt:row.resetAt,sevenDayStatus:null,limitWindows:[]},now)!;
}

/** What one stored measurement says about new sessions. The limits are those of other providers.
 * A window that has been reset since holds nothing back. A limit of zero keeps ordinary
 * sessions out whatever is known: that is a personal reserve.
 * With `group` only that group of models counts, and the same limits apply to it alone. Without it, or while the
 * client reports groups under other names, any usable group keeps the account from being exhausted and any limit closes it. */
export function assessNativeQuota(reading:NativeQuotaView|undefined,limits:NativeLimits,now:number,week:WorkWeek=CALENDAR_WEEK,group?:NativeModelGroup|null):NativeQuotaVerdict{
  const drain=limits.drain===true,policy=limits.policy?.enabled&&!drain?limits.policy:undefined;
  const budget=drain?undefined:limits.weeklyBudget,cap=drain||budget?null:limits.cap??null,reserveCap=drain||budget||cap?null:limits.reserveCap??null;
  const fiveHourKeep=kept(policy?.fiveHourKeep),weeklyKeep=budget?null:kept(policy?.weeklyKeep);
  const overridden=overrideHolds(budget,(reading?.rows??[]).filter(row=>row.window==='weekly'));
  const recognized=groupsRecognized(reading?.rows??[]);
  const all=(reading?.rows??[]).map(row=>{
    const used=(100-row.remainingPercent)/100,window={utilization:used+EXACT,resetAt:row.resetAt,lengthMs:LENGTH_MS[row.window]};
    const current=row.resetAt>now,bounds:{limit:number;until:()=>number}[]=[];
    if(current&&cap)bounds.push({limit:allowedUtilization(cap,window,now,week),until:()=>windowOpensAt(cap,window,now,week)});
    if(current&&reserveCap&&row.window==='weekly')bounds.push({limit:allowedUtilization(reserveCap,window,now,week),until:()=>windowOpensAt(reserveCap,window,now,week)});
    const fixed=row.window==='fiveHour'?fiveHourKeep:weeklyKeep;
    if(current&&fixed!==null)bounds.push({limit:fixed,until:()=>row.resetAt});
    if(current&&budget&&row.window==='weekly')bounds.push({limit:weeklyCeiling(budget,overridden,{used,resetAt:row.resetAt},now).ceiling,until:()=>{
      // Step by step to the first ceiling above the use; the reset is the last step.
      let at=now;
      while(at<row.resetAt){
        const {ceiling,nextChangeAt}=weeklyCeiling(budget,overridden,{used,resetAt:row.resetAt},at);
        if(window.utilization<ceiling)return at;
        at=nextChangeAt!==null&&nextChangeAt>at?nextChangeAt:row.resetAt;
      }
      return row.resetAt;
    }});
    const closing=bounds.filter(bound=>window.utilization>=bound.limit);
    return {...row,used,limit:bounds.length?Math.min(...bounds.map(bound=>bound.limit)):null,spent:current&&row.remainingPercent<=0,
      closedUntil:closing.length?Math.max(...closing.map(bound=>bound.until())):null};
  });
  const single=group&&recognized?group:null;
  const rows=single?all.filter(row=>reportedGroupOf(row.group)===single):all;
  const recent=reading!==undefined&&reading.observedAt<=now&&now-reading.observedAt<nativeQuotaMaxAgeMs;
  const never=cap?.late===0||fiveHourKeep===0||weeklyKeep===0||(budget?.rule.mode==='fixed'&&budget.rule.ceiling===0&&!overridden);
  // An override holds for the group that has not begun its week too.
  const firstCeiling=budget&&(single&&overridden&&budget.override!.until>now?budget.override!.ceiling:budget.rule.ceiling);
  const untouched=(name:Row['window'])=>{
    const bounds=[cap?.early,name==='weekly'?reserveCap?.early:undefined,name==='fiveHour'?fiveHourKeep:weeklyKeep,
      name==='weekly'&&firstCeiling!==undefined?firstCeiling/100:undefined].filter(bound=>bound!=null);
    const limit=bounds.length?Math.min(...bounds):null,closed=recent&&(never||(name==='weekly'&&firstCeiling===0));
    // Its first use starts the window. A cap that begins with nothing must not keep that from ever happening.
    return {utilization:0,resetAt:null,limit:limit===0&&!closed?null:limit,closed};
  };
  const missing=(name:Row['window'])=>!recognized?[]:NATIVE_MODEL_GROUPS.filter(id=>(!single||id===single)&&
    !rows.some(row=>row.window===name&&reportedGroupOf(row.group)===id)).map(id=>({group:REPORTED_NAMES[id],...untouched(name)}));
  const shown=(name:Row['window'])=>{
    // The group that closes the window decides what is shown, otherwise the busiest one.
    const [row]=rows.filter(r=>r.window===name).sort((a,b)=>Number(b.resetAt>now)-Number(a.resetAt>now)||
      Number(b.closedUntil!==null)-Number(a.closedUntil!==null)||b.used-a.used);
    return row?{utilization:row.used,resetAt:row.resetAt,observedAt:reading!.observedAt,stale:!recent||row.resetAt<=now,limit:row.limit,group:row.group,
      groups:rows.filter(r=>r.window===name).map(r=>({group:r.group,utilization:r.used,resetAt:r.resetAt as number|null,limit:r.limit,closed:recent&&(r.spent||r.closedUntil!==null)})).concat(missing(name))}:null;
  };
  const windows={fiveHour:shown('fiveHour'),weekly:shown('weekly')};
  // A group that a fresh reading leaves out has not been used: all of it is free.
  const known=recent&&(single!==null||rows.some(row=>row.resetAt>now));
  // A week that nobody has measured yet starts with the first ceiling of the rule.
  const startsAtZero=firstCeiling===0&&!rows.some(row=>row.window==='weekly'&&row.resetAt>now);
  // A schedule that is closed now can open while the quota is still closed, and the other way round.
  const admitted=(at:number|null)=>at===null||drain?at:scheduleOpensAt(limits.policy,at);
  const scheduled=drain||scheduleAllows(limits.policy,now);
  const settle=(verdict:NativeQuotaVerdict):NativeQuotaVerdict=>scheduled
    ? {...verdict,opensAt:admitted(verdict.opensAt),priorityOpensAt:admitted(verdict.priorityOpensAt)}
    : {...verdict,state:'schedule',closedBy:null,opensAt:never?null:admitted(verdict.opensAt??now),priorityOpensAt:admitted(verdict.priorityOpensAt??now)};
  // Use only grows until the reset, however old the measurement is.
  const nearlySpent=!known&&reading!==undefined&&reading.observedAt<=now&&rows.some(row=>row.resetAt>now&&row.used+EXACT>=NEARLY_SPENT);
  if(!known){
    // Whatever has been used, a ceiling of zero is reached.
    const zero=never||startsAtZero||rows.some(row=>row.limit===0);
    return settle({state:zero?'reserve-only':'quota-unknown',known,nearlySpent,opensAt:null,closedBy:null,priorityOpensAt:null,partly:false,windows});
  }
  // While it is not known which group a session will use, only an account without any usable group is exhausted.
  const groups=[...new Set(rows.map(row=>row.group))].map(group=>Math.max(0,...rows.filter(row=>row.group===group&&row.spent).map(row=>row.resetAt)));
  const spentUntil=groups.length?Math.min(...groups):0,capUntil=Math.max(0,...rows.map(row=>row.closedUntil??0));
  const opensAt=Math.max(spentUntil,capUntil)||null;
  const last=rows.find(row=>opensAt!==null&&(row.closedUntil===opensAt||(row.spent&&row.resetAt===opensAt)));
  return settle({state:spentUntil?'exhausted':capUntil||never||startsAtZero?'reserve-only':'open',known,nearlySpent,opensAt:never?null:opensAt,
    closedBy:last&&!never?{group:last.group,window:last.window}:null,priorityOpensAt:spentUntil||null,
    partly:!spentUntil&&groups.some(until=>until>0),windows});
}
