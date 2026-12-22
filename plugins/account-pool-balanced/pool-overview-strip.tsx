import type { AccountSummary, PoolProvider } from "./src/contracts.js";
import type { NativeAccounts } from "./src/native-accounts.js";
import type { PoolThresholdConfig } from "./src/account-policy.js";
import { policyThresholds } from "./src/account-policy.js";
import { blockingResetAt } from "./src/quota.js";
import { nativeQuotaMaxAgeMs } from "./src/native-quota-wire.js";

type LeaseCounts = Pick<NativeAccounts["accounts"][number], "active" | "queued" | "uncertain">;

export type ProviderHealthTone = "ok" | "warn" | "err" | "idle";

export interface ProviderKpiSummary {
  tone: ProviderHealthTone;
  total: number;
  enabled: number;
  ready: number;
  exhausted: number;
  errored: number;
  inFlight: number;
  queued: number;
  leases?: LeaseCounts;
  bestFiveHourPct: number | null;
  bestWeeklyPct: number | null;
  peakUsedPct: number | null;
  soonestResetAt: number | null;
  inheritedWeekly?: { low: number; high: number; nextStep: number | null };
  hasQuotaData: boolean;
  routingEnabled: boolean;
}

export interface PoolOverviewKpis {
  readyAccounts: number;
  enabledAccounts: number;
  totalAccounts: number;
  readyProviders: number;
  configuredProviders: number;
  inFlight: number;
  queued: number;
  leases?: LeaseCounts;
  attentionProviders: string[];
}

function accountFiveHourPct(account: AccountSummary, now: number): number | null {
  const win = account.limitWindows.find(
    (w) =>
      w.windowMinutes === 300 ||
      (w.windowMinutes === null && account.provider === "codex" && w.slot === "primary"),
  );
  if (win && win.utilization !== null && (win.resetAt === null || win.resetAt > now)) {
    return Math.round(win.utilization * 100);
  }
  if (
    account.fiveHourUtilization !== null &&
    (account.fiveHourResetAt === null || account.fiveHourResetAt > now)
  ) {
    return Math.round(account.fiveHourUtilization * 100);
  }
  return null;
}

function accountWeeklyPct(account: AccountSummary, now: number): number | null {
  const win = account.limitWindows.find(
    (w) =>
      w.windowMinutes === 10080 ||
      (w.windowMinutes === null && account.provider === "codex" && w.slot === "secondary"),
  );
  if (win && win.utilization !== null && (win.resetAt === null || win.resetAt > now)) {
    return Math.round(win.utilization * 100);
  }
  if (
    account.sevenDayUtilization !== null &&
    (account.sevenDayResetAt === null || account.sevenDayResetAt > now)
  ) {
    return Math.round(account.sevenDayUtilization * 100);
  }
  return null;
}

function minNullable(values: Array<number | null>): number | null {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  return valid.length > 0 ? Math.min(...valid) : null;
}

export function summarizeProviderKpis(input: {
  provider: PoolProvider;
  accounts: readonly AccountSummary[];
  nativeRows: readonly NativeAccounts["accounts"][number][];
  managedAgy: boolean;
  nativeError: string | null;
  routingEnabled: boolean;
  blocked?: boolean;
  threshold: PoolThresholdConfig;
  now?: number;
}): ProviderKpiSummary {
  const now = input.now ?? Date.now();
  if (input.managedAgy) {
    const rows = input.nativeRows;
    const enabledRows = rows.filter(r => r.executors.some(e => e.enabled));
    const enabled = enabledRows.length;
    const stale = (r: typeof rows[number]) => r.quotaStatus?.stale || (r.quota && (
      r.quota.observedAt > now || r.quota.observedAt + nativeQuotaMaxAgeMs <= now ||
      r.quota.rows.some(item => item.resetAt <= now)));
    const unavailable = new Set(enabledRows.filter(r => r.quotaStatus?.error || stale(r)));
    const exhausted = new Set(enabledRows.filter(r => {
      if (unavailable.has(r) || !r.quota?.rows.length) return false;
      const groups = new Set(r.quota.rows.map(item => item.group));
      for (const item of r.quota.rows) {
        if (item.remainingPercent === 0) groups.delete(item.group);
      }
      return groups.size === 0;
    }));
    const ready = input.blocked || input.nativeError !== null ? 0 : enabledRows.filter(r =>
      r.uncertain === 0 && !unavailable.has(r) && !exhausted.has(r) &&
      !r.leases?.some(l => l.phase === "queued" && l.waitReason === "guard-unavailable"),
    ).length;
    // A native session can stay warm across turns. Neither the lease phase
    // nor its age tells us whether a request is running.
    const leases = rows.reduce<LeaseCounts>((sum, r) => ({
      active: sum.active + r.active, queued: sum.queued + r.queued, uncertain: sum.uncertain + r.uncertain,
    }), { active: 0, queued: 0, uncertain: 0 });
    const fiveHours: Array<number | null> = [];
    const weeklies: Array<number | null> = [];
    for (const row of enabledRows) {
      if (unavailable.has(row)) continue;
      const q = row.quota?.rows ?? [];
      const fh = q.filter((item) => item.window === "fiveHour" && item.resetAt > now);
      const wk = q.filter((item) => item.window === "weekly" && item.resetAt > now);
      if (fh.length > 0) {
        fiveHours.push(Math.round(Math.max(...fh.map((item) => 100 - item.remainingPercent))));
      }
      if (wk.length > 0) {
        weeklies.push(Math.round(Math.max(...wk.map((item) => 100 - item.remainingPercent))));
      }
    }
    const bestFiveHourPct = minNullable(fiveHours);
    const bestWeeklyPct = minNullable(weeklies);
    const peakUsedPct =
      bestFiveHourPct === null && bestWeeklyPct === null
        ? null
        : Math.max(bestFiveHourPct ?? 0, bestWeeklyPct ?? 0);
    let tone: ProviderHealthTone = "idle";
    if (!input.routingEnabled) tone = "idle";
    else if (input.nativeError !== null) tone = "err";
    else if (rows.length === 0 || enabled === 0) tone = "idle";
    else if (ready === 0) tone = "err";
    else if (ready < enabled || (peakUsedPct !== null && peakUsedPct >= 75)) tone = "warn";
    else tone = "ok";
    return {
      tone,
      total: rows.length,
      enabled,
      ready,
      exhausted: exhausted.size,
      errored: input.nativeError !== null ? 1 : unavailable.size,
      inFlight: 0,
      queued: 0,
      ...(input.nativeError === null ? { leases } : {}),
      bestFiveHourPct,
      bestWeeklyPct,
      peakUsedPct,
      soonestResetAt: null,
      hasQuotaData: bestFiveHourPct !== null || bestWeeklyPct !== null,
      routingEnabled: input.routingEnabled,
    };
  }

  const accounts = input.accounts;
  const enabledAccounts = accounts.filter((a) => a.enabled);
  const readyAccounts = enabledAccounts.filter(
    (a) => !input.blocked && a.status === "ready" && a.eligible && !a.capReached &&
      a.error === null && (a.heldUntil === null || a.heldUntil <= now),
  );
  const exhaustedAccounts = enabledAccounts.filter((a) => a.status === "exhausted" || a.capReached);
  const erroredAccounts = enabledAccounts.filter((a) => a.status === "error" || a.error !== null || a.quotaCollection === "error");
  const inFlight = accounts.reduce((sum, a) => sum + a.inFlight, 0);
  const queued = accounts.reduce((sum, a) => sum + a.queuedRequests, 0);

  const inherited = enabledAccounts.flatMap(a => a.weeklySpending?.inherited ? [a.weeklySpending] : []);
  const ceilings = inherited.map(w => w.ceiling);
  const nextStep = minNullable(inherited.map(w =>
    w.mode === "scheduled" && w.nextChangeAt !== w.resetAt && (w.nextChangeAt ?? 0) > now ? w.nextChangeAt : null));
  const sample = readyAccounts.length > 0 ? readyAccounts : enabledAccounts;
  const bestFiveHourPct = minNullable(sample.map((a) => accountFiveHourPct(a, now)));
  const bestWeeklyPct = minNullable(sample.map((a) => accountWeeklyPct(a, now)));
  const peakUsedPct =
    bestFiveHourPct === null && bestWeeklyPct === null
      ? null
      : Math.max(bestFiveHourPct ?? 0, bestWeeklyPct ?? 0);

  let soonestResetAt: number | null = null;
  if (readyAccounts.length === 0 && enabledAccounts.length > 0) {
    const resets: number[] = [];
    for (const a of enabledAccounts) {
      const r = blockingResetAt(a, null, policyThresholds(a, input.threshold, a, now), now);
      if (r !== null && r > now) resets.push(r);
      if (a.heldUntil !== null && a.heldUntil > now) resets.push(a.heldUntil);
    }
    if (resets.length > 0) soonestResetAt = Math.min(...resets);
  }

  let tone: ProviderHealthTone = "idle";
  if (!input.routingEnabled || accounts.length === 0 || enabledAccounts.length === 0) {
    tone = "idle";
  } else if (readyAccounts.length === 0) {
    tone = "err";
  } else if (
    erroredAccounts.length > 0 ||
    readyAccounts.length < enabledAccounts.length ||
    (peakUsedPct !== null && peakUsedPct >= 75)
  ) {
    tone = "warn";
  } else {
    tone = "ok";
  }

  return {
    tone,
    total: accounts.length,
    ...(ceilings.length ? { inheritedWeekly: { low: Math.min(...ceilings), high: Math.max(...ceilings), nextStep } } : {}),
    enabled: enabledAccounts.length,
    ready: readyAccounts.length,
    exhausted: exhaustedAccounts.length,
    errored: erroredAccounts.length,
    inFlight,
    queued,
    bestFiveHourPct,
    bestWeeklyPct,
    peakUsedPct,
    soonestResetAt,
    hasQuotaData: bestFiveHourPct !== null || bestWeeklyPct !== null,
    routingEnabled: input.routingEnabled,
  };
}

export function providerNeedsAttention(kpi: ProviderKpiSummary): boolean {
  return kpi.routingEnabled && (kpi.tone === "err" || kpi.errored > 0 || (kpi.leases?.uncertain ?? 0) > 0);
}

export function summarizePoolOverview(
  /** `external`: another pool serves this provider, so there are no accounts to count, only whether it answers. */
  entries: ReadonlyArray<{ title: string; kpi: ProviderKpiSummary; external?: "ready" | "closed" }>,
): PoolOverviewKpis {
  let readyAccounts = 0;
  let enabledAccounts = 0;
  let totalAccounts = 0;
  let readyProviders = 0;
  let configuredProviders = 0;
  let inFlight = 0;
  let queued = 0;
  let leases: LeaseCounts | undefined;
  const attentionProviders: string[] = [];
  const blockedProviders: string[] = [];

  for (const { title, kpi, external } of entries) {
    if (external) {
      configuredProviders += 1;
      if (external === "ready") readyProviders += 1;
      else blockedProviders.push(title);
      continue;
    }
    if (kpi.routingEnabled) {
      readyAccounts += kpi.ready;
      enabledAccounts += kpi.enabled;
    }
    if (kpi.leases) leases = kpi.leases;
    totalAccounts += kpi.total;
    inFlight += kpi.inFlight;
    queued += kpi.queued;
    if (kpi.total > 0) {
      configuredProviders += 1;
      if (kpi.routingEnabled && kpi.ready > 0) readyProviders += 1;
    }
    if (providerNeedsAttention(kpi)) {
      (kpi.errored ? attentionProviders : blockedProviders).push(title);
    }
  }

  return {
    readyAccounts,
    enabledAccounts,
    totalAccounts,
    readyProviders,
    configuredProviders,
    inFlight,
    queued,
    ...(leases ? { leases } : {}),
    attentionProviders: [...attentionProviders, ...blockedProviders],
  };
}

const labels = {
  ru: {
    title: "Обзор пула", ready: "Готово аккаунтов", enabled: "вкл.", providers: "Активных провайдеров",
    of: "из", configured: "настр.", http: "HTTP-запросы", queue: "в оч.", attention: "Внимание",
    go: "перейти", healthy: "всё в норме", inactive: "Нет активных маршрутов",
    loading: "загрузка", failed: "Статус пула недоступен",
    stale: "Данные устарели · показан последний снимок в карточках",
    offline: "Хаб не принимает запросы", partial: "Неполные данные",
    nativeError: "Antigravity · данные недоступны", nativeLoading: "Antigravity · загрузка",
    leases: "Аренды Antigravity", active: "активных", queued: "в очереди", uncertain: "неопределённых",
    warm: "Активная аренда может сохраняться между запросами. Занятость сеанса неизвестна.",
  },
  en: {
    title: "Pool overview", ready: "Ready accounts", enabled: "enabled", providers: "Active providers",
    of: "of", configured: "configured", http: "HTTP requests", queue: "queued", attention: "Attention",
    go: "go to provider", healthy: "all clear", inactive: "No active routes",
    loading: "loading", failed: "Pool status unavailable",
    stale: "Stale data · account cards show the last snapshot",
    offline: "Hub is not accepting requests", partial: "Incomplete data",
    nativeError: "Antigravity · data unavailable", nativeLoading: "Antigravity · loading",
    leases: "Antigravity leases", active: "active", queued: "queued", uncertain: "uncertain",
    warm: "An active lease may stay warm between requests. Session activity is unknown.",
  },
};

export function PoolOverviewStrip({
  overview, weekly, loading, failure, offline, nativeState, onFocusAttention, onFocusNative,
  locale = "ru",
}: {
  overview: PoolOverviewKpis;
  weekly?: readonly string[];
  loading: boolean;
  failure?: "failed" | "stale";
  offline?: boolean;
  nativeState?: "loading" | "failed";
  onFocusAttention?: (title: string) => void;
  onFocusNative?: () => void;
  locale?: keyof typeof labels;
}) {
  const t = labels[locale];
  const { leases, attentionProviders: attention } = overview;
  const summary = nativeState || offline || leases?.uncertain ? t.partial :
    overview.readyProviders > 0 ? t.healthy : t.inactive;
  const stats = [
    [t.ready, overview.readyAccounts, `/ ${overview.enabledAccounts} ${t.enabled}`],
    [t.providers, overview.readyProviders, `${t.of} ${overview.configuredProviders} ${t.configured}`],
    [t.http, overview.inFlight, `/ ${overview.queued} ${t.queue}`],
  ] as const;
  const interactive = !loading && attention.length > 0 && onFocusAttention;
  const attentionCard = <>
    <span className="pool-kpi-label">{t.attention}{interactive ? ` (${t.go})` : ""}</span>
    <span className={attention.length && !loading ? "pool-kpi-val text-destructive-text" : "pool-kpi-val"}>
      {loading ? "—" : attention.length}
      <span className="pool-kpi-sub">
        {loading ? "" : attention.length ? attention.slice(0, 2).join(", ") : summary}
      </span>
    </span>
  </>;
  return (
    <section aria-label={t.title} className="pool-kpi-strip">
      {failure ? <div role="alert" className="pool-kpi-card pool-kpi-wide">{t[failure]}</div> : <>
        {stats.map(([label, count, sub], index) => (
          <div className="pool-kpi-card" key={label}>
            <span className="pool-kpi-label">{label}</span>
            <span className="pool-kpi-val">
              {loading ? "—" : count}
              <span className="pool-kpi-sub">{loading ? index === 0 ? t.loading : "" : sub}</span>
            </span>
          </div>
        ))}
        {interactive ? (
          <button type="button" className="pool-kpi-card pool-kpi-card-button text-left"
            onClick={() => onFocusAttention(attention[0])}>{attentionCard}</button>
        ) : <div className="pool-kpi-card">{attentionCard}</div>}
        {!loading && onFocusAttention && attention.length > 1 && (
          <div className="pool-kpi-wide flex flex-wrap gap-2">
            {attention.slice(1).map(title => <button key={title} type="button" className="text-xs underline"
              onClick={() => onFocusAttention(title)}>{t.go} · {title}</button>)}
          </div>
        )}
        {!loading && offline && <div role="status" className="pool-kpi-wide">{t.offline}</div>}
        {!loading && !nativeState && leases && (
          <div className="pool-kpi-card pool-kpi-wide">
            <span>{t.leases} · {t.active} {leases.active} · {t.queued} {leases.queued} · {t.uncertain} {leases.uncertain}</span>
            <span className="pool-kpi-label">{t.warm}</span>
          </div>
        )}
        {!loading && weekly?.map(line => <div key={line} className="pool-kpi-label pool-kpi-wide">{line}</div>)}
      </>}
      {nativeState === "loading" && <div className="pool-kpi-label pool-kpi-wide">{t.nativeLoading}</div>}
      {nativeState === "failed" && (
        <button type="button" className="pool-kpi-card pool-kpi-card-button pool-kpi-wide text-left"
          onClick={onFocusNative}>{t.nativeError} · {t.go}</button>
      )}
    </section>
  );
}
