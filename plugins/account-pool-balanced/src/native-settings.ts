import {z} from 'zod';
import {reserveHours,scheduleAllows,type PoolThresholdConfig} from './account-policy.js';
import {capStanding} from './balancer.js';
import {accountPolicySchema,accountProjectsSchema,EMPTY_FAMILY_WEEKLY,weeklyBudgetSchema,type Account,type AccountPolicy,type AccountQuota,type WeeklyRule} from './contracts.js';
import type {NativeAccountSummary,NativeAccounts} from './native-accounts.js';
import {nativeGroupQuotas,type NativeQuotaWindows} from './native-quota-wire.js';
import type {ProgressiveCap,WorkWeek} from './progressive-cap.js';

const id=z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
/** The settings an Antigravity account shares with every other provider, in the same schemas.
 * The cap, the role, the priority and the projects were there before and stay in their own records. */
export const nativeSettingsSchema=z.object({
  policy:accountPolicySchema.optional(),
  weeklyBudget:weeklyBudgetSchema.optional(),
  /** Present while the owner lets the account be used up. */
  drain:z.object({allProjects:z.boolean()}).strict().optional(),
  /** Null: the owner cleared it. Absent: never written down, a label that is an address stands in. */
  email:z.string().email().max(254).nullable().optional(),
}).strict();
export type NativeSettings=z.infer<typeof nativeSettingsSchema>;
/** A key of its own: earlier releases ignore it and go on with the cap, the role and the priority alone. */
export const NATIVE_SETTINGS_KEY='native-agy-settings-v1';
export const nativeSettingsRecordSchema=z.object({accounts:z.record(id,nativeSettingsSchema).refine(value=>Object.keys(value).length<=32)}).strict();
/** When an account last started or ended a chat session, and on which machine. Display only. */
export const NATIVE_USAGE_KEY='native-agy-usage-v1';
export const nativeUsageRecordSchema=z.object({accounts:z.record(id,z.object({at:z.number().int().nonnegative(),hostId:id}).strict()).refine(value=>Object.keys(value).length<=32)}).strict();
export type NativeUsage=z.infer<typeof nativeUsageRecordSchema>['accounts'][string];

/** The pool-wide fixed thresholds have never bound these accounts, and an update must not start that on its own. */
export const nativeThresholds=(rule?:WeeklyRule):PoolThresholdConfig=>({switchThreshold:1,fiveHourSwitchThreshold:null,weeklySwitchThreshold:null,
  ...(rule?{weeklyRules:{agy:rule}}:{})});
/** The common weekly rule stands in for a missing personal limit. It never loosens a cap the owner gave this account. */
export function nativeWeeklyBudget(settings:NativeSettings,cap:ProgressiveCap|null,rule:WeeklyRule|undefined):Account['weeklyBudget']{
  return settings.weeklyBudget??(rule&&!cap?{rule,override:null}:undefined);
}
/** The client tells the time left, so the same reset moves a little between two measurements. */
const SAME_RESET_MS=10*60_000;
/** Is the week of the manual ceiling still the one that is measured? One model group is enough. */
export const overrideHolds=(budget:Account['weeklyBudget'],weekly:readonly {resetAt:number}[])=>
  !!budget?.override&&weekly.some(({resetAt})=>Math.abs(resetAt-budget.override!.resetAt)<=SAME_RESET_MS);
/** What the pool settings say to Antigravity accounts. */
export interface NativePoolRules {weeklyRule?:WeeklyRule;reserveDrainHours:number}
/** Until the server gives its settings no reserve joins the primary accounts. */
export const NO_POOL_RULES:NativePoolRules={reserveDrainHours:0};

/** The busiest group of each window, in the record other providers keep their quota in. */
export function nativeAccountQuota(accountId:string,windows:NativeQuotaWindows):AccountQuota{
  const {fiveHour,weekly}=windows;
  return {accountId,fiveHourUtilization:fiveHour?.utilization??null,fiveHourResetAt:fiveHour?.resetAt??null,fiveHourStatus:null,
    sevenDayUtilization:weekly?.utilization??null,sevenDayResetAt:weekly?.resetAt??null,sevenDayStatus:null,
    representativeClaim:null,familyWeekly:EMPTY_FAMILY_WEEKLY,limitWindows:[],observedAt:weekly?.observedAt??fiveHour?.observedAt??null,heldUntil:null,error:null};
}

type Row=NativeAccounts['accounts'][number];
/** One account as every other provider describes it. */
export function nativeSummary({row,settings,usage,pool,proxy,now,week}:{row:Row;settings:NativeSettings;usage:NativeUsage|undefined;
  pool:NativePoolRules;proxy:boolean;now:number;week:WorkWeek}):NativeAccountSummary{
  const {accountId}=row,cap=row.cap??null,role=row.role??'primary',state=row.admission?.state;
  const enabled=row.executors.some(executor=>executor.enabled),machines=enabled?row.executors.filter(executor=>executor.enabled):row.executors;
  const quota=nativeAccountQuota(accountId,row.quotaWindows??{fiveHour:null,weekly:null});
  const email=settings.email!==undefined?settings.email:z.string().email().safeParse(row.label).data??null;
  const {accountId:_id,...quotaFields}=quota;
  const account={id:accountId,provider:'agy' as const,kind:'oauth' as const,label:row.label??'Аккаунт Google',email,accountUuid:null,subscriptionType:null,rateLimitTier:null,
    enabled,autopilotAllowed:machines.length>0&&machines.every(executor=>executor.autopilotAllowed),
    priority:row.priority??(row.executors.some(executor=>executor.preferred)?0:10),createdAt:0,
    lastUsedAt:usage?.at??null,lastUsedHostId:usage?.hostId??null,role,cap,projects:accountProjectsSchema.parse(row.projects),
    ...(settings.policy?{policy:settings.policy}:{}),...(settings.weeklyBudget?{weeklyBudget:settings.weeklyBudget}:{}),
    drainOnce:settings.drain!==undefined,...(settings.drain?.allProjects?{drainAllProjects:true}:{})};
  const drainHours=reserveHours(settings,pool.reserveDrainHours);
  const budget=nativeWeeklyBudget(settings,cap,pool.weeklyRule);
  // The shared calculation knows an exact reset only: give it the one shown now, as admission does.
  const weekly=row.quotaWindows?.weekly,own=settings.weeklyBudget;
  const measured=weekly&&own?.override&&overrideHolds(own,(weekly.groups??[weekly]).flatMap(({resetAt})=>resetAt===null?[]:[{resetAt}]))?{...account,weeklyBudget:{...own,override:{...own.override,resetAt:weekly.resetAt}}}:account;
  const standing=capStanding(measured,quota,nativeThresholds(cap?undefined:pool.weeklyRule),drainHours*3_600_000,now,week);
  const capReached=state==='reserve-only'&&!budget&&(cap!==null||standing.capReached);
  const running=row.leases?.filter(lease=>lease.phase==='active'&&lease.kind!=='catalog').length??row.active;
  const modelGroups=nativeGroupQuotas(row.quotaWindows,row.admission);
  return {...account,...quotaFields,...standing,...(modelGroups.length?{modelGroups}:{}),
    drainHours,capReached,
    lastUsedHostName:null,successfulRequests:null,resetCredits:null,inFlight:running,queuedRequests:row.queued,concurrencyLimit:row.maxConcurrentSessions??1,
    status:!enabled?'disabled':state==='exhausted'||(state==='reserve-only'&&!capReached)?'exhausted':'ready',
    eligible:enabled&&(state==='open'||state==='quota-unknown')&&row.uncertain===0&&
      !row.leases?.some(lease=>lease.phase==='queued'&&lease.waitReason==='guard-unavailable'),
    unavailable:['requests','modelRules','browser',...(proxy?[]:['proxy' as const])]};
}
/** Like in the list of the other accounts: a reserve is not next in turn while a primary account can work. */
export function markReserves(accounts:readonly NativeAccountSummary[],now:number){
  const leads=({role,drainOnce,drainOpensAt}:NativeAccountSummary)=>role==='primary'||drainOnce||(drainOpensAt!==null&&drainOpensAt<=now);
  if(accounts.some(account=>account.eligible&&leads(account)))for(const account of accounts)if(!leads(account))account.eligible=false;
}

/** The next moment the personal schedule admits work; null if it never does. */
export function scheduleOpensAt(policy:AccountPolicy|undefined,now:number):number|null{
  if(scheduleAllows(policy,now))return now;
  const {timeZone,intervals}=policy!.schedule!;
  const format=new Intl.DateTimeFormat('en-US',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const wall=(at:number)=>{
    const part=Object.fromEntries(format.formatToParts(at).map(({type,value})=>[type,Number(value)]));
    return Date.UTC(part.year!,part.month!-1,part.day!,part.hour!,part.minute!,part.second!);
  };
  const midnight=Math.floor(wall(now)/86_400_000)*86_400_000;
  // An interval starts at least once a week. One more day covers a start that a clock change skips.
  for(let day=0;day<=8;day++){
    const starts=intervals.flatMap(({start})=>{
      const [hours,minutes]=start.split(':').map(Number) as [number,number],target=midnight+day*86_400_000+(hours*60+minutes)*60_000;
      // The offset at the target decides; asking twice settles it around a clock change.
      let at=target;
      for(let turn=0;turn<2;turn++)at=target-(wall(at)-Math.floor(at/1000)*1000);
      return at>now&&scheduleAllows(policy,at)?[at]:[];
    });
    if(starts.length)return Math.min(...starts);
  }
  return null;
}
