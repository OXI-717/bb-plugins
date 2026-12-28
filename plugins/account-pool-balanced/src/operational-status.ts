import {PROVIDER_BUDGET_MAX_AGE_MS, providerSchema, type AccountQuota, type PoolProvider, type ProviderReadiness, type QuotaCheck} from './contracts.js';
import {projectRole,projectTier} from './project-policy.js';
import {quotaGroupId, type NativeQuota} from './native-quota.js';
import {nativeQuotaMaxAgeMs} from './native-quota-wire.js';
import type {NativeAccounts} from './native-accounts.js';
import type {NativeSessions} from './native-sessions.js';
import type {AccountStore, QuotaStore} from './store.js';

const durations = [300, 1440, 10_080, 43_200] as const;
type Duration = typeof durations[number];
type Window = {windowMinutes: Duration; remainingPercent: number; resetAt: number | null; observedAt: number};

function standardWindows(provider: PoolProvider, quota: AccountQuota, at: number) {
  if (provider === "devin" && quota.observedAt === null) return [];
  const windows = new Map<Duration, Window>();
  const add = (windowMinutes: number | null, remainingPercent: number | null, resetAt: number | null, observedAt: number | null) => {
    if (windowMinutes === 1440 && provider !== "devin") return;
    const duration = durations.find(value=>value===windowMinutes);
    if (duration===undefined || remainingPercent===null || !Number.isFinite(remainingPercent) ||
        remainingPercent<0 || remainingPercent>100 || observedAt===null || observedAt<=0 || observedAt>at ||
        (resetAt!==null && resetAt<=at) || (windows.get(duration)?.observedAt??0)>observedAt) return;
    windows.set(duration,{windowMinutes:duration,remainingPercent: provider === "devin" ? Math.round(remainingPercent) : remainingPercent,resetAt,observedAt});
  };
  const remaining = (used: number | null) => used===null ? null : (1-used)*100;
  // Kimi's legacy short slot can be any rolling duration. Cursor's long slot is its billing cycle.
  if(provider!=='kimi') add(300,remaining(quota.fiveHourUtilization),quota.fiveHourResetAt,quota.observedAt);
  if(provider!=='cursor') add(10_080,remaining(quota.sevenDayUtilization),quota.sevenDayResetAt,quota.observedAt);
  for (const window of quota.limitWindows)
    add(
      window.windowMinutes,
      remaining(
        window.utilization ??
          (window.status?.toLowerCase() === "rejected" ? 1 : null),
      ),
      window.resetAt,
      window.observedAt,
    );
  const evidence=quota.providerBudgetEvidence;
  if(evidence) for (const window of evidence.windows) {
    if(window.id.startsWith('family:') || window.id.startsWith('group:')) continue;
    add(window.durationMinutes,window.remainingPercent,window.resetAt,evidence.observedAt);
  }
  return [...windows.values()].sort((a,b)=>a.windowMinutes-b.windowMinutes);
}

type StatusQuotas = Pick<QuotaStore,'get'> & Partial<Pick<QuotaStore,'cursorUsage'>>;

function cursorCycle(quota:AccountQuota, at:number, quotas:StatusQuotas) {
  const proof=quota.providerBudgetEvidence;
  if(proof && proof.provider!=='cursor')return;
  const cycle=proof?.windows.find(window=>window.id==='billingCycle' && window.durationMinutes===null);
  if(proof && !cycle)return;
  // A legacy long slot may survive an unsuccessful refresh. Never mark it fresh.
  const observedAt=proof?.observedAt ?? quota.observedAt;
  const resetAt=cycle ? cycle.resetAt : quota.sevenDayResetAt;
  const remainingPercent=cycle?.remainingPercent ??
    (quota.sevenDayUtilization===null ? null : (1-quota.sevenDayUtilization)*100);
  if(observedAt===null || !Number.isSafeInteger(observedAt) || observedAt<=0 || observedAt>at ||
     resetAt===null || !Number.isSafeInteger(resetAt) || resetAt<=observedAt || resetAt>8.64e15 ||
     remainingPercent===null || !Number.isFinite(remainingPercent) || remainingPercent<0 || remainingPercent>100)return;
  return {
    remainingPercent,resetAt,observedAt,
    stale:!proof || quota.error!==null || resetAt<=at || at-observedAt>PROVIDER_BUDGET_MAX_AGE_MS,
    ...(proof ? quotas.cursorUsage?.(quota.accountId,observedAt) : {}),
  };
}

export async function readOperationalStatus(input: {
  accounts: Pick<AccountStore,'list'>;
  quotas: StatusQuotas;
  nativeSessions: Pick<NativeSessions,'accounts'>;
  nativeQuota: Pick<NativeQuota,'statusAccount'|'recentAlerts'|'inventory'>;
  /** Absent when the last check of an account succeeded or has not run yet. */
  quotaCheck?: (accountId: string) => QuotaCheck | undefined;
  now: () => number;
  httpInFlight: () => number;
  nativeAdmission: () => 'open'|'paused'|'draining'|'sealed';
}, project?:{id:string;enabled:(provider:PoolProvider)=>Promise<boolean>}) {
  const [accounts,native,inventory,providers] = await Promise.all([
    input.accounts.list(),input.nativeSessions.accounts(true,project?.id),input.nativeQuota.inventory(),
    project?Promise.all(providerSchema.options.map(async p=>await project.enabled(p)?p:null)):null,
  ]);
  const targets=project?inventory.filter(t=>providers?.includes('agy')&&native.accounts.some(a=>
    a.accountId===t.accountId&&a.executors.some(e=>e.enabled))):inventory;
  const sampledAt=input.now();
  return {
    schemaVersion:1,
    sampledAt,
    ...(project?{}:{httpInFlight:input.httpInFlight()}),
    native:{
      managed:native.managed,
      admission:input.nativeAdmission(),
      quotaAlerts:input.nativeQuota.recentAlerts(targets),
      // Outside settings a disabled account is not shown, unless it still holds a lease to recover.
      accounts:native.accounts.filter(account=>project
        ? native.managed&&providers?.includes('agy')&&account.executors.some(e=>e.enabled)
        : account.executors.some(executor=>executor.enabled)||(account.leases?.length??0)>0).map(account=>{
        const {quota,status,failedSince}=input.nativeQuota.statusAccount(targets.filter(target=>target.accountId===account.accountId));
        return {
          accountId:account.accountId,
          role:project?projectRole({role:account.role??'primary',projects:account.projects},project.id):account.role??'primary',
          taskCapacity:account.maxConcurrentSessions??1,
          catalogCapacity:1,
          active:account.active,
          queued:account.queued,
          uncertain:account.uncertain,
          leases:(account.leases??[]).map(lease=>({
            leaseId:lease.leaseId,hostId:lease.hostId,executorId:lease.executorId,
            threadId:lease.threadId??null,phase:lease.phase,kind:lease.kind,ageMs:lease.ageMs,
            waitReason:lease.waitReason??null,
          })),
          quotaStatus:status,
          ...(failedSince===undefined ? {} : {quotaFailedSince:failedSince}),
          windows:quota?.rows.map(row=>({
            windowMinutes:row.window==='fiveHour'?300:10_080,
            groupId:quotaGroupId(row.group),
            stale:row.resetAt<=sampledAt || quota.observedAt+nativeQuotaMaxAgeMs<=sampledAt,
            remainingPercent:row.remainingPercent,resetAt:row.resetAt,observedAt:quota.observedAt,
          }))??[],
          ...judgedGroups(account),
        };
      }),
    },
    accounts:accounts.filter(account=>!account.draft&&account.enabled&&(!project||
      providers?.includes(account.provider)&&!(native.managed&&account.provider==='agy')&&projectTier(account,project.id)!==null)).map(account=>{
      const quota=input.quotas.get(account.id);
      const billingCycle=account.provider==='cursor' ? cursorCycle(quota,sampledAt,input.quotas) : undefined;
      return {
        accountId:account.id,provider:account.provider,enabled:account.enabled,role:project?projectRole(account,project.id):account.role,
        windows:standardWindows(account.provider,quota,sampledAt),
        ...(billingCycle ? {billingCycle} : {}),
        ...input.quotaCheck?.(account.id),
      };
    }),
  };
}

/** Both groups of models as the pool judged them. A name that is not known here is arbitrary text, so it stays out. */
function judgedGroups({summary}:NativeAccounts['accounts'][number]){
  const modelGroups=summary?.modelGroups?.filter(({group})=>group!==undefined);
  return modelGroups?.length?{modelGroups}:{};
}

export type OperationalSnapshot=Awaited<ReturnType<typeof readOperationalStatus>>;
export function scopedReadiness(rows:ProviderReadiness[],snapshot:OperationalSnapshot) {
  return rows.map(row=>{
    const accountIds=snapshot.accounts.filter(a=>a.provider===row.provider).map(a=>a.accountId);
    if(row.provider==='agy')accountIds.push(...snapshot.native.accounts.map(a=>a.accountId));
    return {...row,scope:row.projectId===null?'all' as const:'project' as const,accountIds};
  });
}
