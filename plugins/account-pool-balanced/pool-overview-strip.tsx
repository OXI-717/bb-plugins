import type { PoolProvider } from "./src/contracts.js";
import type { PoolThresholdConfig } from "./src/account-policy.js";
import { policyThresholds } from "./src/account-policy.js";
import { blockingResetAt } from "./src/quota.js";
import type { PoolAccount } from "./native-account-view";
import { useCopy } from "./use-copy";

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

/** Of the groups of models that still take chats, the one with the most quota left: that is what the account can give. */
function roomiestGroup(account: PoolAccount) {
  const busiest = ({ scales }: { scales: Array<{ utilization: number }> }) => Math.max(0, ...scales.map(({ utilization }) => utilization));
  const open = account.quotaGroups?.filter(group => !group.closed) ?? [];
  return open.length ? open.reduce((best, group) => busiest(group) < busiest(best) ? group : best) : null;
}

function groupPct(account: PoolAccount, window: "fiveHour" | "weekly", now: number): number | null {
  const scale = roomiestGroup(account)?.scales.find(entry => entry.window === window);
  return !scale || (scale.resetAt !== null && scale.resetAt <= now) ? null : Math.round(scale.utilization * 100);
}

function accountFiveHourPct(account: PoolAccount, now: number): number | null {
  const group = groupPct(account, "fiveHour", now);
  if (group !== null) return group;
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

function accountWeeklyPct(account: PoolAccount, now: number): number | null {
  const group = groupPct(account, "weekly", now);
  if (group !== null) return group;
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

const oldReading = (account: PoolAccount) => !!account.quotaStale && (account.quotaStale.fiveHour || account.quotaStale.weekly);

export function summarizeProviderKpis(input: {
  provider: PoolProvider;
  accounts: readonly PoolAccount[];
  /** The accounts could not be read, so nothing is known about their capacity. */
  loadError: string | null;
  routingEnabled: boolean;
  blocked?: boolean;
  threshold: PoolThresholdConfig;
  now?: number;
}): ProviderKpiSummary {
  const now = input.now ?? Date.now();
  const accounts = input.accounts;
  const enabledAccounts = accounts.filter((a) => a.enabled);
  const readyAccounts = enabledAccounts.filter(
    (a) => !input.blocked && a.status === "ready" && a.eligible && !a.capReached &&
      a.error === null && (a.heldUntil === null || a.heldUntil <= now),
  );
  const exhaustedAccounts = enabledAccounts.filter((a) => a.status === "exhausted" || a.capReached);
  // A place without a confirmed stop needs a person even when its account is switched off.
  const erroredAccounts = accounts.filter((a) => a.stuckSessions || (a.enabled &&
    (a.status === "error" || a.error !== null || a.quotaCollection === "error" || a.quotaReason || oldReading(a))));
  const inFlight = accounts.reduce((sum, a) => sum + a.inFlight, 0);
  const queued = accounts.reduce((sum, a) => sum + a.queuedRequests, 0);

  const inherited = enabledAccounts.flatMap(a => a.weeklySpending?.inherited ? [a.weeklySpending] : []);
  const ceilings = inherited.map(w => w.ceiling);
  const nextStep = minNullable(inherited.map(w =>
    w.mode === "scheduled" && w.nextChangeAt !== w.resetAt && (w.nextChangeAt ?? 0) > now ? w.nextChangeAt : null));
  const sample = (readyAccounts.length > 0 ? readyAccounts : enabledAccounts).filter(a => !oldReading(a));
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
      if (a.opensAt !== undefined) {
        if (a.opensAt !== null) resets.push(a.opensAt);
        continue;
      }
      const r = blockingResetAt(a, null, policyThresholds(a, input.threshold, a, now), now);
      if (r !== null && r > now) resets.push(r);
      if (a.heldUntil !== null && a.heldUntil > now) resets.push(a.heldUntil);
    }
    if (resets.length > 0) soonestResetAt = Math.min(...resets);
  }

  let tone: ProviderHealthTone = "idle";
  if (input.routingEnabled && input.loadError !== null) {
    tone = "err";
  } else if (!input.routingEnabled || accounts.length === 0 || enabledAccounts.length === 0) {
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
    errored: input.loadError !== null ? 1 : erroredAccounts.length,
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
  return kpi.routingEnabled && (kpi.tone === "err" || kpi.errored > 0);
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
    attentionProviders: [...attentionProviders, ...blockedProviders],
  };
}

export function PoolOverviewStrip({
  overview, weekly, loading, failed, offline, partial, onFocusAttention,
}: {
  overview: PoolOverviewKpis;
  weekly?: readonly string[];
  loading: boolean;
  /** Nothing is known about the pool yet. */
  failed?: boolean;
  offline?: boolean;
  /** Some accounts are not known yet, so the page does not call the pool healthy. */
  partial?: boolean;
  onFocusAttention?: (title: string) => void;
}) {
  const t = useCopy().overview;
  const { attentionProviders: attention } = overview;
  const summary = partial || offline ? t.partial :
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
      {failed ? <div role="alert" className="pool-kpi-card pool-kpi-wide">{t.failed}</div> : <>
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
        {!loading && weekly?.map(line => <div key={line} className="pool-kpi-label pool-kpi-wide">{line}</div>)}
      </>}
    </section>
  );
}
