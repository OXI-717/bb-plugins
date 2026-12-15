import {PROVIDER_BUDGET_MAX_AGE_MS, type AccountQuota, type PoolProvider} from './contracts.js';
import {quotaGroupId, type NativeQuota} from './native-quota.js';
import {nativeQuotaMaxAgeMs} from './native-quota-wire.js';
import type {NativeSessions} from './native-sessions.js';
import type {AccountStore, QuotaStore} from './store.js';

const durations = [300, 10_080, 43_200] as const;
type Duration = typeof durations[number];
type Window = {windowMinutes: Duration; remainingPercent: number; resetAt: number | null; observedAt: number};

function standardWindows(provider: PoolProvider, quota: AccountQuota, at: number) {
  const windows = new Map<Duration, Window>();
  const add = (windowMinutes: number | null, remainingPercent: number | null, resetAt: number | null, observedAt: number | null) => {
    const duration = durations.find(value=>value===windowMinutes);
    if (duration===undefined || remainingPercent===null || !Number.isFinite(remainingPercent) ||
        remainingPercent<0 || remainingPercent>100 || observedAt===null || observedAt<=0 || observedAt>at ||
        (resetAt!==null && resetAt<=at) || (windows.get(duration)?.observedAt??0)>observedAt) return;
    windows.set(duration,{windowMinutes:duration,remainingPercent,resetAt,observedAt});
  };
  const remaining = (used: number | null) => used===null ? null : (1-used)*100;
  // Kimi's legacy short slot can be any rolling duration. Cursor's long slot is its billing cycle.
  if(provider!=='kimi') add(300,remaining(quota.fiveHourUtilization),quota.fiveHourResetAt,quota.observedAt);
  if(provider!=='cursor') add(10_080,remaining(quota.sevenDayUtilization),quota.sevenDayResetAt,quota.observedAt);
  for (const window of quota.limitWindows)
    add(window.windowMinutes,remaining(window.utilization),window.resetAt,window.observedAt);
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
  nativeSessions: Pick<NativeSessions,'accounts'|'quotaTargets'>;
  nativeQuota: Pick<NativeQuota,'statusAccount'|'recentAlerts'>;
  now: () => number;
  httpInFlight: () => number;
  nativeAdmission: () => 'open'|'paused'|'draining'|'sealed';
}) {
  const [accounts,native,targets] = await Promise.all([
    input.accounts.list(),input.nativeSessions.accounts(true),input.nativeSessions.quotaTargets(),
  ]);
  const sampledAt=input.now();
  return {
    schemaVersion:1,
    sampledAt,
    httpInFlight:input.httpInFlight(),
    native:{
      managed:native.managed,
      admission:input.nativeAdmission(),
      quotaAlerts:input.nativeQuota.recentAlerts(targets),
      // Outside settings a disabled account is not shown, unless it still holds a lease to recover.
      accounts:native.accounts.filter(account=>account.executors.some(executor=>executor.enabled)||(account.leases?.length??0)>0).map(account=>{
        const {quota,status}=input.nativeQuota.statusAccount(targets.filter(target=>target.accountId===account.accountId));
        return {
          accountId:account.accountId,
          role:account.role??'primary',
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
          windows:quota?.rows.map(row=>({
            windowMinutes:row.window==='fiveHour'?300:10_080,
            groupId:quotaGroupId(row.group),
            stale:row.resetAt<=sampledAt || quota.observedAt+nativeQuotaMaxAgeMs<=sampledAt,
            remainingPercent:row.remainingPercent,resetAt:row.resetAt,observedAt:quota.observedAt,
          }))??[],
        };
      }),
    },
    accounts:accounts.filter(account=>!account.draft&&account.enabled).map(account=>{
      const quota=input.quotas.get(account.id);
      const billingCycle=account.provider==='cursor' ? cursorCycle(quota,sampledAt,input.quotas) : undefined;
      return {
        accountId:account.id,provider:account.provider,enabled:account.enabled,role:account.role,
        windows:standardWindows(account.provider,quota,sampledAt),
        ...(billingCycle ? {billingCycle} : {}),
      };
    }),
  };
}
