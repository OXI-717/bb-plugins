import { useEffect, useRef, type ReactNode } from "react";
import type { AccountSummary, PoolProvider } from "./src/contracts.js";
import type { NativeAccounts } from "./src/native-accounts.js";
import type { PoolThresholdConfig } from "./src/account-policy.js";
import { policyThresholds } from "./src/account-policy.js";
import { blockingResetAt } from "./src/quota.js";
import { Button } from "./ui/components/ui/button";
import { Icon } from "./ui/components/ui/icon";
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
    (w) => w.windowMinutes === 300 || (w.windowMinutes === null && account.provider === "codex" && w.slot === "primary"),
  );
  if (win && win.utilization !== null && (win.resetAt === null || win.resetAt > now)) {
    return Math.round(win.utilization * 100);
  }
  if (account.fiveHourUtilization !== null && (account.fiveHourResetAt === null || account.fiveHourResetAt > now)) {
    return Math.round(account.fiveHourUtilization * 100);
  }
  return null;
}

function accountWeeklyPct(account: AccountSummary, now: number): number | null {
  const win = account.limitWindows.find(
    (w) => w.windowMinutes === 10080 || (w.windowMinutes === null && account.provider === "codex" && w.slot === "secondary"),
  );
  if (win && win.utilization !== null && (win.resetAt === null || win.resetAt > now)) {
    return Math.round(win.utilization * 100);
  }
  if (account.sevenDayUtilization !== null && (account.sevenDayResetAt === null || account.sevenDayResetAt > now)) {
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
    const ready = rows.filter((r) => r.executors.some((e) => e.enabled) && r.uncertain === 0).length;
    const inFlight = rows.reduce((sum, r) => sum + r.active, 0);
    const queued = rows.reduce((sum, r) => sum + r.queued, 0);
    const fiveHours: Array<number | null> = [];
    const weeklies: Array<number | null> = [];
    for (const row of rows) {
      const q = row.quota?.rows ?? [];
      const fh = q.filter((item) => item.window === "fiveHour" && item.resetAt > now);
      const wk = q.filter((item) => item.window === "weekly" && item.resetAt > now);
      if (fh.length > 0) fiveHours.push(Math.round(Math.max(...fh.map((item) => 100 - item.remainingPercent))));
      if (wk.length > 0) weeklies.push(Math.round(Math.max(...wk.map((item) => 100 - item.remainingPercent))));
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
  const readyAccounts = enabledAccounts.filter((a) => a.status === "ready" && !a.capReached);
  const exhaustedAccounts = enabledAccounts.filter((a) => a.status === "exhausted" || a.capReached);
  const erroredAccounts = enabledAccounts.filter((a) => a.status === "error");
  const inFlight = accounts.reduce((sum, a) => sum + a.inFlight, 0);
  const queued = accounts.reduce((sum, a) => sum + a.queuedRequests, 0);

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
  } else if (readyAccounts.length === 0 && (exhaustedAccounts.length > 0 || erroredAccounts.length > 0)) {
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
      if (kpi.tone === "err" || (kpi.routingEnabled && kpi.errored > 0)) {
        attentionProviders.push(title);
      }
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
    attentionProviders,
  };
}

export function formatShortReset(timestamp: number | null, now = Date.now()): string | null {
  if (timestamp === null || timestamp <= now) return null;
  const minutes = Math.ceil((timestamp - now) / 60_000);
  if (minutes < 60) return `сброс через ${minutes}м`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `сброс через ${hours}ч ${minutes % 60}м`;
  return `сброс через ${Math.floor(hours / 24)}д ${hours % 24}ч`;
}

function pluralErrors(count: number): string {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${count} ошибок`;
  if (mod10 === 1) return `${count} ошибка`;
  if (mod10 >= 2 && mod10 <= 4) return `${count} ошибки`;
  return `${count} ошибок`;
}

export function PoolOverviewStrip({
  overview,
  loading,
  onFocusAttention,
}: {
  overview: PoolOverviewKpis;
  loading: boolean;
  onFocusAttention?: () => void;
}) {
  const attentionCount = overview.attentionProviders.length;
  const attentionInteractive = !loading && attentionCount > 0 && onFocusAttention !== undefined;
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
          <span className="pool-kpi-label">Внимание (раскрыть)</span>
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
    </section>
  );
}

export function PoolProvidersToolbar({
  emptyCount,
  hideEmpty,
  onToggleHideEmpty,
  onExpandAll,
  onCollapseAll,
  allExpanded,
  allCollapsed,
}: {
  emptyCount: number;
  hideEmpty: boolean;
  onToggleHideEmpty: () => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  allExpanded: boolean;
  allCollapsed: boolean;
}) {
  return (
    <div className="pool-providers-toolbar">
      <div className="flex flex-wrap items-center gap-2">
        {emptyCount > 0 ? (
          <Button
            type="button"
            size="sm"
            variant={hideEmpty ? "secondary" : "outline"}
            aria-pressed={hideEmpty}
            onClick={onToggleHideEmpty}
          >
            {hideEmpty
              ? `Показать пустые провайдеры (${emptyCount})`
              : `Скрыть пустые провайдеры (${emptyCount})`}
          </Button>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={allExpanded} onClick={onExpandAll}>
          Развернуть все
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={allCollapsed} onClick={onCollapseAll}>
          Свернуть все
        </Button>
      </div>
    </div>
  );
}

export function GlobalAccordionSection({
  id,
  title,
  summaryPills,
  open,
  onToggle,
  onOpenFromSearch,
  children,
}: {
  id: string;
  title: string;
  summaryPills?: ReactNode;
  open: boolean;
  onToggle: () => void;
  onOpenFromSearch: () => void;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onSearchRef = useRef(onOpenFromSearch);
  onSearchRef.current = onOpenFromSearch;
  const panelId = `pool-global-panel-${id}`;
  const summaryId = `pool-global-summary-${id}`;

  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    if (open) el.removeAttribute("hidden");
    else el.setAttribute("hidden", "until-found");
  }, [open]);

  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const handleBeforeMatch = () => onSearchRef.current();
    el.addEventListener("beforematch", handleBeforeMatch);
    return () => el.removeEventListener("beforematch", handleBeforeMatch);
  }, []);

  return (
    <section className="pool-provider-card" aria-label={title}>
      <div className="pool-provider-head">
        <h2 className="pool-provider-heading">
          <button
            type="button"
            className="pool-provider-trigger"
            aria-label={title}
            aria-describedby={summaryPills ? summaryId : undefined}
            aria-expanded={open}
            aria-controls={panelId}
            onClick={onToggle}
          >
            <Icon
              name="ChevronRight"
              className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
              aria-hidden="true"
            />
            <span className="pool-provider-summary">
              <span className="pool-provider-title">
                <span className="font-semibold text-foreground">{title}</span>
              </span>
              {summaryPills ? (
                <span id={summaryId} className="pool-provider-stats">
                  {summaryPills}
                </span>
              ) : null}
            </span>
          </button>
        </h2>
      </div>
      <div
        ref={panelRef}
        id={panelId}
        className="pool-provider-panel"
        hidden={open ? undefined : ("until-found" as unknown as boolean)}
      >
        <div className="pool-provider-panel-inner">{children}</div>
      </div>
    </section>
  );
}

export function ProviderAccordionSection({
  id,
  title,
  description,
  kpi,
  open,
  deferBelowFold,
  onToggle,
  onOpenFromSearch,
  action,
  children,
}: {
  id: PoolProvider;
  title: string;
  description: string;
  kpi: ProviderKpiSummary;
  open: boolean;
  deferBelowFold: boolean;
  onToggle: () => void;
  onOpenFromSearch: () => void;
  action: ReactNode;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onOpenFromSearchRef = useRef(onOpenFromSearch);
  onOpenFromSearchRef.current = onOpenFromSearch;
  const panelId = `pool-provider-panel-${id}`;

  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    if (open) el.removeAttribute("hidden");
    else el.setAttribute("hidden", "until-found");
  }, [open]);

  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const handleBeforeMatch = () => onOpenFromSearchRef.current();
    el.addEventListener("beforematch", handleBeforeMatch);
    return () => el.removeEventListener("beforematch", handleBeforeMatch);
  }, []);

  const dotClass =
    kpi.tone === "ok"
      ? "bg-success"
      : kpi.tone === "warn"
        ? "bg-warning"
        : kpi.tone === "err"
          ? "bg-destructive"
          : "bg-muted-foreground";

  const countPillClass =
    kpi.tone === "ok"
      ? "pool-pill pool-pill-ok"
      : kpi.tone === "warn"
        ? "pool-pill pool-pill-warn"
        : kpi.tone === "err"
          ? "pool-pill pool-pill-err"
          : "pool-pill pool-pill-muted";

  const countText = !kpi.routingEnabled
    ? "Маршрутизация выкл."
    : kpi.total === 0
      ? "0 аккаунтов"
      : `${kpi.ready}/${kpi.enabled} готово`;

  const quotaParts: string[] = [];
  if (kpi.bestFiveHourPct !== null) quotaParts.push(`5ч ${kpi.bestFiveHourPct}%`);
  if (kpi.bestWeeklyPct !== null) quotaParts.push(`7д ${kpi.bestWeeklyPct}%`);
  const quotaText = quotaParts.join(" · ");
  const resetText = formatShortReset(kpi.soonestResetAt);

  const meterTone =
    kpi.peakUsedPct === null
      ? ""
      : kpi.peakUsedPct >= 95
        ? "pool-meter-err"
        : kpi.peakUsedPct >= 75
          ? "pool-meter-warn"
          : "pool-meter-ok";

  return (
    <section
      className={cn(
        "pool-provider-card",
        kpi.total === 0 && "pool-provider-empty",
        deferBelowFold && "pool-provider-deferred",
      )}
      data-provider-section={id}
    >
      <div className="pool-provider-head">
        <h2 className="pool-provider-heading">
          <button
            type="button"
            className="pool-provider-trigger"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={onToggle}
          >
            <Icon
              name="ChevronRight"
              className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
              aria-hidden="true"
            />
            <span className="pool-provider-summary">
              <span className="pool-provider-title">
                <span className={cn("size-2 shrink-0 rounded-full", dotClass)} aria-hidden="true" />
                <span className="truncate font-semibold text-foreground">{title}</span>
              </span>
              <span className="pool-provider-stats">
                <span className={countPillClass}>{countText}</span>
                {quotaText ? (
                  <span className="pool-pill">
                    {kpi.peakUsedPct !== null ? (
                      <span className={cn("pool-meter", meterTone)} aria-hidden="true">
                        <span style={{ width: `${Math.min(100, Math.max(0, kpi.peakUsedPct))}%` }} />
                      </span>
                    ) : null}
                    {quotaText}
                  </span>
                ) : null}
                {resetText ? <span className="pool-pill pool-pill-warn">{resetText}</span> : null}
                {kpi.inFlight > 0 || kpi.queued > 0 ? (
                  <span className="pool-pill">
                    {kpi.inFlight} в работе{kpi.queued > 0 ? ` · ${kpi.queued} в оч.` : ""}
                  </span>
                ) : null}
                {kpi.errored > 0 ? (
                  <span className="pool-pill pool-pill-err">{pluralErrors(kpi.errored)}</span>
                ) : null}
              </span>
            </span>
          </button>
        </h2>
        <div className="pool-provider-actions">{action}</div>
      </div>
      <div
        ref={panelRef}
        id={panelId}
        className="pool-provider-panel"
        hidden={open ? undefined : ("until-found" as unknown as boolean)}
      >
        <div className="pool-provider-panel-inner">
          <p className="text-xs leading-snug text-subtle-foreground/75">{description}</p>
          <div className="border-t border-border pt-2">{children}</div>
        </div>
      </div>
    </section>
  );
}
