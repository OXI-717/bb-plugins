import type { AccountSummary, PoolProvider } from "./src/contracts.js";
import type { NativeAccounts } from "./src/native-accounts.js";
import type { PoolThresholdConfig } from "./src/account-policy.js";
import { policyThresholds } from "./src/account-policy.js";
import { blockingResetAt } from "./src/quota.js";
import { cn } from "./ui/lib/utils";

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
  threshold: PoolThresholdConfig;
  now?: number;
}): ProviderKpiSummary {
  const now = input.now ?? Date.now();
  if (input.managedAgy) {
    const rows = input.nativeRows;
    const enabled = rows.filter((r) => r.executors.some((e) => e.enabled)).length;
    const ready = rows.filter(
      (r) => r.executors.some((e) => e.enabled) && r.uncertain === 0,
    ).length;
    const inFlight = rows.reduce((sum, r) => sum + r.active, 0);
    const queued = rows.reduce((sum, r) => sum + r.queued, 0);
    const fiveHours: Array<number | null> = [];
    const weeklies: Array<number | null> = [];
    for (const row of rows) {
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
    if (input.nativeError !== null) tone = "err";
    else if (!input.routingEnabled || rows.length === 0 || enabled === 0) tone = "idle";
    else if (ready === 0) tone = "err";
    else if (ready < enabled || (peakUsedPct !== null && peakUsedPct >= 75)) tone = "warn";
    else tone = "ok";
    return {
      tone,
      total: rows.length,
      enabled,
      ready,
      exhausted: 0,
      errored: input.nativeError !== null ? 1 : 0,
      inFlight,
      queued,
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
    (a) => a.status === "ready" && a.eligible && !a.capReached,
  );
  const exhaustedAccounts = enabledAccounts.filter((a) => a.status === "exhausted" || a.capReached);
  const erroredAccounts = enabledAccounts.filter((a) => a.status === "error");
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
  } else if (
    readyAccounts.length === 0 &&
    (exhaustedAccounts.length > 0 || erroredAccounts.length > 0)
  ) {
    tone = "err";
  } else if (
    readyAccounts.length === 0 ||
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
  return kpi.tone === "err" || (kpi.routingEnabled && kpi.errored > 0);
}

export function summarizePoolOverview(
  entries: ReadonlyArray<{ title: string; kpi: ProviderKpiSummary }>,
): PoolOverviewKpis {
  let readyAccounts = 0;
  let enabledAccounts = 0;
  let totalAccounts = 0;
  let readyProviders = 0;
  let configuredProviders = 0;
  let inFlight = 0;
  let queued = 0;
  const attentionProviders: string[] = [];

  for (const { title, kpi } of entries) {
    readyAccounts += kpi.ready;
    enabledAccounts += kpi.enabled;
    totalAccounts += kpi.total;
    inFlight += kpi.inFlight;
    queued += kpi.queued;
    if (kpi.total > 0) {
      configuredProviders += 1;
      if (kpi.routingEnabled && kpi.ready > 0) readyProviders += 1;
    }
    if (providerNeedsAttention(kpi)) attentionProviders.push(title);
  }

  return {
    readyAccounts,
    enabledAccounts,
    totalAccounts,
    readyProviders,
    configuredProviders,
    inFlight,
    queued,
    attentionProviders,
  };
}

export function PoolOverviewStrip({
  overview,
  weekly,
  loading,
  onFocusAttention,
}: {
  overview: PoolOverviewKpis;
  weekly?: readonly string[];
  loading: boolean;
  onFocusAttention?: () => void;
}) {
  const attentionCount = overview.attentionProviders.length;
  const attentionInteractive =
    !loading && attentionCount > 0 && onFocusAttention !== undefined;
  return (
    <section aria-label="Обзор пула" className="pool-kpi-strip">
      <div className="pool-kpi-card">
        <span className="pool-kpi-label">Готово аккаунтов</span>
        <span className="pool-kpi-val">
          {loading ? "—" : overview.readyAccounts}
          <span className="pool-kpi-sub">
            {loading ? "загрузка" : `/ ${overview.enabledAccounts} вкл.`}
          </span>
        </span>
      </div>
      <div className="pool-kpi-card">
        <span className="pool-kpi-label">Активных провайдеров</span>
        <span className="pool-kpi-val">
          {loading ? "—" : overview.readyProviders}
          <span className="pool-kpi-sub">
            {loading ? "" : `из ${overview.configuredProviders} настр.`}
          </span>
        </span>
      </div>
      <div className="pool-kpi-card">
        <span className="pool-kpi-label">В работе / очередь</span>
        <span className="pool-kpi-val">
          {loading ? "—" : overview.inFlight}
          <span className="pool-kpi-sub">
            {loading ? "" : `/ ${overview.queued} в оч.`}
          </span>
        </span>
      </div>
      {attentionInteractive ? (
        <button
          type="button"
          className="pool-kpi-card pool-kpi-card-button text-left"
          onClick={onFocusAttention}
        >
          <span className="pool-kpi-label">Внимание (перейти)</span>
          <span className="pool-kpi-val text-destructive-text">
            {attentionCount}
            <span className="pool-kpi-sub truncate">
              {overview.attentionProviders.slice(0, 2).join(", ")}
            </span>
          </span>
        </button>
      ) : (
        <div className="pool-kpi-card">
          <span className="pool-kpi-label">Внимание</span>
          <span
            className={cn(
              "pool-kpi-val",
              !loading && attentionCount > 0 && "text-destructive-text",
            )}
          >
            {loading ? "—" : attentionCount}
            <span className="pool-kpi-sub truncate">
              {loading
                ? ""
                : attentionCount === 0
                  ? "всё в норме"
                  : overview.attentionProviders.slice(0, 2).join(", ")}
            </span>
          </span>
        </div>
      )}
      {!loading && weekly?.map(line => <div key={line} className="pool-kpi-label" style={{ gridColumn: "1 / -1" }}>{line}</div>)}
    </section>
  );
}
