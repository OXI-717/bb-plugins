import {AccountJournal} from "./account-journal";
import {AccountDraftForm} from './account-draft-form';
import {useCompactHeader} from './narrow-header';
import {StaleAbove, StaleNote, useKeptData, useStaleText} from './kept-data';
import { PROVIDER_BUDGET_MAX_AGE_MS } from "./src/contracts";
import {AccountSpecifics, type AccountSpecific} from './account-specifics';
import {nativeCardParts, type AccountCardParts} from './native-account-settings';
import {closedChatsText, knownUpdateError, nativeSummary, nativeThreadView, type NativePatch, type PoolAccount} from './native-account-view';
import {NativeThreadMove} from './native-thread-move';
import type {NativeThreadChoices} from './src/native-accounts.js';
import { resetCreditStatus, resetCreditSummary, type ResetBadge } from "./reset-credit-status";
import { CodexResetMonitorStatus } from "./codex-reset-monitor-status";
import {AccountListRow, AccountRowStatus, QuotaEmpty, ResetCreditBadge, SettingsBadge} from './account-list-row';
import {PoolSelectedAccounts, PoolTechnicalDetails, PoolUpdatePanel} from './pool-update-panel';
import type { NativeAccounts } from "./src/native-accounts.js";
import { NATIVE_UNAVAILABLE_TEXT } from "./src/native-quota-wire.js";
import {AccountEgressForm} from "./account-egress-form";
import {accountErrorText, knownAccountError, quotaFailureText} from "./account-labels";
import {AccountEmailForm} from './account-email-form';
import { AccountSettingsStyle } from './account-settings-style';
import {
  PoolOverviewStrip,
  summarizePoolOverview,
  summarizeProviderKpis,
} from "./pool-overview-strip";
import type { AccountProjects } from "./src/contracts.js";
import { AccountProjectsForm } from "./account-projects-form";
import { AccountModelRulesForm } from "./account-model-rules-form";
import { modelRulesApply, type ModelRules } from "./src/model-rules.js";
import { ModelAccessSection, type ModelAccessActions } from "./model-access-section";
import { OPEN_MODEL_PROVIDERS, type ModelAccessView } from "./src/model-access-wire.js";
import { ProviderWeeklyForm, WeeklyBudgetForm, weeklyModeLabel } from "./weekly-budget-form";
import type { WeeklyBudgetChange } from "./src/contracts.js";
import { AccountPolicyForm } from "./account-policy-form";
import { CodexDay } from "./codex-day";
import { TeamKeysNotice } from "./team-keys-notice";
import { policyThresholds, poolThresholds, reserveHours, scheduleAllows, type PoolThresholdConfig, type QuotaThresholds } from "./src/account-policy.js";
import { drainsAllProjects } from "./src/project-policy.js";
import type { AccountPolicy } from "./src/contracts.js";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragCancelEvent,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  definePluginApp,
  useBbNavigate,
  useRpc,
  useRealtime,
} from "@get-bb/plugin-sdk/app";
import { Button } from "./ui/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/components/ui/collapsible";
import { Dialog } from "./ui/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/components/ui/dropdown-menu";
import { Icon } from "./ui/components/ui/icon";
import { Input } from "./ui/components/ui/input";
import { cn } from "./ui/lib/utils";
import { copy, type Copy } from "./copy";
import { LanguageSwitch } from "./language-switch";
import { serverText } from "./server-text";
import { readUiLanguage } from "./ui-language";
import { useCopy } from "./use-copy";
import { Switch } from "./ui/components/ui/switch";
import type {
  AccountSummary,
  AccountPoolConfig,
  AccountPoolConfigSetInput,
  FamilyQuota,
  LimitWindow,
  ModelFamily,
  PoolProvider,
  PoolStatus,
} from "./src/contracts.js";
import type { RemoteCodexStatus, ThreadAccountStatus, accountPoolRpcContract } from "./src/rpc.js";
import type { RemoteSubscriptionStatus } from "./src/subscription-wire.js";
import { RemoteCodexForm } from "./remote-codex-form";
import { NO_SUBSCRIPTION, RemoteSubscriptionPanel, RemoteSubscriptionSummary, subscriptionEngaged } from "./remote-subscription-form";
import type { OAuthLoginStart } from "./src/oauth-login.js";
import type { CodexDeviceLoginStart } from "./src/codex-device-login.js";
import {
  DEFAULT_ACCOUNT_POOL_CONFIG,
  modelFamilySchema,
  statusSchema,
} from "./src/contracts.js";
import { GoogleUltraSection } from "./google-ultra-section";
import type { AgyConnectInput, AgyPlace } from "./src/agy-account-wire.js";
import { AgyConnectDialog, AgyMachines, AgyMachinesBlock, agyConnectionState } from "./agy-connection";
import { DialogFrame } from "./dialog-frame";
import { NativeDisableAccount } from "./native-disable-account";
import type { NativeAccountChat } from "./src/native-chats-wire.js";
import { NativeLeaseRelease, NativeStuckPlaces } from "./native-lease-release";
import { blockingResetAt, thresholdFor } from "./src/quota.js";
import { DEFAULT_RESERVE_CAP } from "./src/balancer.js";
import {
  ACCOUNT_POOL_ACCOUNTS_CHANGED,
  ACCOUNT_POOL_CONFIG_CHANGED,
  ACCOUNT_POOL_MODELS_CHANGED,
  ACCOUNT_POOL_NATIVE_CHANGED,
} from "./src/realtime.js";
import type { GrokDeviceLoginStart } from "./src/grok-device-login.js";

type DialogState =
  | {
      kind: "priority" | "role" | "cap" | "remove";
      accountId: string;
    }
  | { kind: "claude-login" | "codex-login" | "grok-login" }
  | { kind: "draft-account"; provider: "claude" | "codex" | "grok" }
  /** Without an account: a new one. */
  | { kind: "agy-connect"; accountId: string | null; signIn: string | null }
  /** The account has chats that stay with it. Null: BB did not name them. */
  | { kind: "native-disable"; accountId: string; chats: NativeAccountChat[] | null }
  | { kind: "api-key"; provider: PoolProvider }
  | null;

/** Texts for plain functions. The language can change while the page is open, so they are taken when shown. */
const texts = (): Copy => copy[readUiLanguage()];
/** A message kept for later: its words follow a change of the language too. */
type Said = { text: () => string };
const said = (text: () => string): Said => ({ text });
const failure = (cause: unknown): Said => said(() => errorText(cause));

type ConfigField = Exclude<
  keyof AccountPoolConfig,
  "weeklyRules" | "pinnedFailover" | "codexHostCatalogs" | "codexScopedReplayProjectId" | "codexScopedReplayWindowMs" | "claudeRequestStartIntervalMs" | "nativeQuotaRefreshSeconds" | "busyOverflow" | "routingStrategy" | "reserveDrainHours" | "restDays" | "vpnOnlyProviders" | "vpnStatusFile" | "browserHostId" | "vpnGuardEnabled" | "vpnPolicyVersion"
>;

const PROVIDERS: Array<{ id: PoolProvider; title: string }> = [
  { id: "claude", title: "Claude" },
  { id: "codex", title: "Codex" },
  { id: "kimi", title: "Kimi For Coding" },
  { id: "zai", title: "Z.ai Coding Plan" },
  { id: "agy", title: "Antigravity" },
  { id: "neuraldeep", title: "NeuralDeep" },
  { id: "opencode-go", title: "OpenCode Go" },
  { id: "cursor", title: "Cursor" },
  { id: "devin", title: "Devin" },
  { id: "grok", title: "Grok" },
];

function errorText(error: unknown): string {
  return knownUpdateError(error) ?? serverText(texts(), error instanceof Error ? error.message : String(error));
}

function httpUrlError(value: string): "urlScheme" | "urlInvalid" | null {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:" ? null : "urlScheme";
  } catch {
    return "urlInvalid";
  }
}

function configDrafts(config: AccountPoolConfig): Record<ConfigField, string> {
  return {
    anthropicUpstreamBaseUrl: config.anthropicUpstreamBaseUrl,
    codexUpstreamBaseUrl: config.codexUpstreamBaseUrl,
    kimiUpstreamBaseUrl: config.kimiUpstreamBaseUrl,
    zaiUpstreamBaseUrl: config.zaiUpstreamBaseUrl,
    opencodeGoUpstreamBaseUrl: config.opencodeGoUpstreamBaseUrl,
    opencodeFreeUpstreamBaseUrl: config.opencodeFreeUpstreamBaseUrl,
    neuraldeepUpstreamBaseUrl: config.neuraldeepUpstreamBaseUrl,
    cursorUpstreamBaseUrl: config.cursorUpstreamBaseUrl,
    devinUpstreamBaseUrl: config.devinUpstreamBaseUrl,
    grokUpstreamBaseUrl: config.grokUpstreamBaseUrl,
    maxConcurrentRequestsPerAccount: String(config.maxConcurrentRequestsPerAccount),
    switchThreshold: String(config.switchThreshold),
    fiveHourSwitchThreshold: config.fiveHourSwitchThreshold == null ? "" : thresholdPercent(config.fiveHourSwitchThreshold),
    weeklySwitchThreshold: config.weeklySwitchThreshold == null ? "" : thresholdPercent(config.weeklySwitchThreshold),
  };
}
function thresholdPercent(value: number): string {
  return String(Number((value * 100).toFixed(10)));
}
function percent(value: number | null): string {
  return value === null ? "—" : `${Math.round(value * 100)}%`;
}
function daysOffSummary(restDays: readonly number[]): string {
  if (restDays.length === 0) return texts().routing.allDaysCount;
  const names = [...restDays]
    .sort((left, right) => left - right)
    .map((day) => texts().time.weekdays[day] ?? String(day));
  return texts().routing.daysOff(names.join(", "));
}

const POOL_TIME_ZONE = "Europe/Moscow";

function moment(timestamp: number): string {
  const t = texts(), russian = t === copy.ru;
  const parts = new Intl.DateTimeFormat(t.locale, {
    timeZone: POOL_TIME_ZONE,
    weekday: "short",
    day: "2-digit",
    month: russian ? "2-digit" : "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(timestamp);
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("day")}${russian ? "." : " "}${part("month")} ${part("hour")}:${part("minute")} (${part("weekday")})`;
}

function accountFullName(account: PoolAccount): string {
  // Where the provider does not tell the address, the owner has given the account a name.
  return account.email?.trim() || (account.manualEmail && account.label.trim()) || texts().account.noEmail;
}
function relative(timestamp: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - timestamp) / 60_000));
  const t = texts().time;
  if (minutes < 1) return t.justNow;
  if (minutes < 60) return t.minutesAgo(minutes);
  const hours = Math.round(minutes / 60);
  return hours < 24 ? t.hoursAgo(hours) : t.daysAgo(Math.round(hours / 24));
}
function windowShortLabel(
  window: LimitWindow,
  provider: PoolProvider = "codex",
): string {
  const q = texts().quota;
  if (window.windowMinutes === null) {
    if (provider === "codex") return window.slot === "primary" ? q.hoursShort(5) : q.daysShort(7);
    return window.slot === "primary" ? q.limitShort : q.secondLimitShort;
  }
  if (window.windowMinutes % 1_440 === 0) return q.daysShort(window.windowMinutes / 1_440);
  if (window.windowMinutes % 60 === 0) return q.hoursShort(window.windowMinutes / 60);
  return q.minutesShort(window.windowMinutes);
}
function windowLongLabel(
  window: LimitWindow,
  provider: PoolProvider = "codex",
): string {
  const { quota: q, time } = texts();
  if (window.windowMinutes === null) {
    if (provider === "codex")
      return window.slot === "primary" ? time.hours(5) : time.days(7);
    return window.slot === "primary" ? q.limit : q.secondLimit;
  }
  if (window.windowMinutes % 1_440 === 0) return time.days(window.windowMinutes / 1_440);
  if (window.windowMinutes % 60 === 0) return time.hours(window.windowMinutes / 60);
  return time.minutes(window.windowMinutes);
}
function exactTime(timestamp: number): string {
  const t = texts();
  return t.time.zoned(new Intl.DateTimeFormat(t.locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: POOL_TIME_ZONE,
  }).format(timestamp));
}
function resetLabel(timestamp: number | null, now = Date.now()): string {
  if (timestamp === null) return "";
  const exact = exactTime(timestamp), t = texts().time;
  const remaining = timestamp - now;
  if (remaining <= 0) return t.resetPassed(exact);
  const minutes = Math.ceil(remaining / 60_000);
  const hours = Math.floor(minutes / 60);
  const duration = hours >= 24
    ? t.daysHours(Math.floor(hours / 24), hours % 24)
    : hours > 0 ? t.hoursMinutes(hours, minutes % 60) : t.minutes(minutes);
  return t.resetIn(exact, duration);
}

function useResetClock(timestamp: number | null) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (timestamp === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if (current < timestamp) timer = setTimeout(tick, Math.min(15_000, timestamp - current));
    };
    tick();
    return () => clearTimeout(timer);
  }, [timestamp]);
  return now;
}

function ResetTime({ timestamp, now, notStarted }: { timestamp: number | null; now: number; notStarted?: boolean }) {
  const time = texts().time;
  return timestamp === null
    ? <span>{notStarted ? time.notStarted : time.resetUnknown}</span>
    : <time dateTime={new Date(timestamp).toISOString()}>{resetLabel(timestamp, now)}</time>;
}

function dashboardThresholds(account: PoolAccount, threshold: PoolThresholdConfig): QuotaThresholds {
  return account.limits ?? policyThresholds(account, threshold, account);
}

function savedResetDeadline(timestamp: number | null): string {
  const t = texts(), r = t.savedResets;
  if (timestamp === null) return r.noDate;
  const date = new Intl.DateTimeFormat(t.locale, {
    day: "numeric", month: "long", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23", timeZone: POOL_TIME_ZONE,
  }).format(timestamp);
  return timestamp <= Date.now() ? r.expired(t.time.zoned(date)) : r.validUntil(t.time.zoned(date));
}

function resetLimitLabel(limit: string): string {
  const labels: Record<string, string> = texts().savedResets.limits;
  return labels[limit] ?? limit;
}

function weeklyResetAt(account: AccountSummary): number | null {
  if (account.weeklySpending?.resetAt != null) return account.weeklySpending.resetAt;
  return account.sevenDayResetAt ?? longestCodexWindow(account)?.resetAt ?? null;
}

function longestCodexWindow(account: AccountSummary): LimitWindow | null {
  let longest: LimitWindow | null = null;
  for (const window of account.limitWindows) {
    if (
      longest === null ||
      (window.windowMinutes ?? 0) > (longest.windowMinutes ?? 0)
    )
      longest = window;
  }
  return longest;
}

function statusPresentation(
  account: PoolAccount,
  threshold: PoolThresholdConfig,
): {
  label: string;
  dot: string;
  /** Where one line has to do. */
  badge?: string;
} {
  const t = texts().status;
  if(account.draft||account.awaitsSignIn)return {label:t.awaitsSignIn,dot:"bg-muted-foreground"};
  if (account.enabled && !account.drainOnce && !scheduleAllows(account.policy, Date.now())) return { label: t.offSchedule, dot: "bg-muted-foreground" };
  if (account.status === "ready" && account.capReached) {
    const resetAt = account.opensAt ?? weeklyResetAt(account);
    return {
      label: `${t.ceiling}${resetAt === null ? "" : ` · ${resetLabel(resetAt)}`}`,
      dot: "bg-warning",
    };
  }
  if (account.status === "ready" && account.stuckAll) return { label: t.error, dot: "bg-destructive" };
  if (account.status === "ready" && !account.eligible)
    return {
      label:
        account.role === "reserve" ? t.reserve : t.notChosen,
      dot: "bg-muted-foreground",
    };
  if (account.status === "held")
    return {
      label: account.heldUntil === null ? t.paused : t.pausedUntil(new Intl.DateTimeFormat(texts().locale, { hour: "2-digit", minute: "2-digit", timeZone: POOL_TIME_ZONE }).format(account.heldUntil)),
      dot: "bg-warning",
    };
  if (account.status === "exhausted") {
    const resetAt = account.opensAt ?? blockingResetAt(account, null, dashboardThresholds(account, threshold), Date.now());
    return {
      label: `${t.exhausted}${resetAt === null ? "" : ` · ${resetLabel(resetAt)}`}`,
      dot: "bg-destructive",
    };
  }
  if (account.status === "error")
    return { label: account.error?.includes("[OAUTH_REAUTH_REQUIRED]") ? t.reauthorize : t.error, dot: "bg-destructive" };
  if (account.status === "disabled")
    return { label: t.disabled, dot: "bg-muted-foreground" };
  // One group of models can be spent while the other goes on.
  const closed = account.quotaGroups?.filter(group => group.closed) ?? [];
  if (closed.length && closed.length < account.quotaGroups!.length) {
    const badge = t.workingExcept(closed.map(({ name }) => name).join(", "));
    return { label: closed[0]!.opensAt === null ? badge : `${badge} · ${resetLabel(closed[0]!.opensAt)}`, badge, dot: "bg-warning" };
  }
  return { label: t.working, dot: "bg-success" };
}
function tier(account: AccountSummary): string {
  return (
    account.subscriptionType ??
    (account.kind === "api-key" ? texts().account.apiKey : "OAuth")
  );
}
function SettingsSection({
  title,
  resetSummary,
  description,
  action,
  children,
}: {
  title: string;
  resetSummary: ResetBadge | null;
  description: string;
  action: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2 className="text-sm font-semibold text-foreground">{title}</h2>
            {resetSummary && <ResetCreditBadge badge={resetSummary} />}
          </div>
          <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
            {description}
          </p>
        </div>
        <div className="shrink-0 self-start">{action}</div>
      </div>
      <div className="border-t border-border">{children}</div>
    </section>
  );
}

type QuotaSlot = {
  key: string;
  label: string;
  utilization: number | null;
  status: string | null;
  limit: number;
  resetAt: number | null;
  weekly?: boolean;
  /** An old reading: shown, but never as the current state. */
  stale?: boolean;
  /** Nobody has used this group of models yet: all of it is free. */
  notStarted?: boolean;
  requests?: { remaining: number; limit: number };
};

function hasQuotaValue(slot: Pick<QuotaSlot, "utilization" | "resetAt" | "status">) {
  return slot.utilization !== null || slot.resetAt !== null || slot.status !== null;
}

function quotaCollectionState(account: AccountSummary, slots: QuotaSlot[]) {
  if (account.quotaCollection === "error" || account.status === "error") return "error";
  if (account.quotaCollection === "no-data" || account.provider === "grok") return "no-data";
  return slots.some(hasQuotaValue) ? null : "pending";
}

function weeklyCeiling(account: PoolAccount, limits: QuotaThresholds): number {
  return account.weeklySpending?.ceiling ?? Math.min(limits.weekly, account.capLimit ?? limits.weekly);
}

function usesScopedQuota(account: PoolAccount) {
  return account.provider === "neuraldeep" || (account.provider === "agy" && !account.limits);
}

function scopedQuotaSlots(account: AccountSummary, threshold: PoolThresholdConfig, now = Date.now()): QuotaSlot[] {
  const limits = account.provider === "neuraldeep" ? dashboardThresholds(account, threshold) : null;
  const proof = account.providerBudgetEvidence;
  if (proof?.provider !== account.provider || now < proof.observedAt || now - proof.observedAt > PROVIDER_BUDGET_MAX_AGE_MS) return [];
  const q = texts().quota;
  return proof.windows.map((window, index) => {
    const session = window.id === "session";
    return {
      key: window.id,
      label: account.provider === "agy" ? q.window(index + 1) : session ? q.session : q.week,
      utilization: 1 - window.remainingPercent / 100,
      status: null,
      limit: limits === null ? 1 : session ? limits.other : weeklyCeiling(account, limits),
      weekly: limits !== null && !session,
      resetAt: window.resetAt,
      requests: account.provider === "neuraldeep" ? proof.chatRequests?.[session ? "session" : "weekly"] : undefined,
    };
  });
}

function remainingQuota(utilization: number | null): string | null {
  if (utilization === null) return null;
  const remaining = Math.min(100, Math.max(0, (1 - utilization) * 100));
  if (remaining === 0) return "0%";
  if (remaining < 1) return "<1%";
  return `${Math.floor(remaining + 1e-10)}%`;
}

function quotaSlots(account: PoolAccount, threshold: PoolThresholdConfig): QuotaSlot[] {
  const limits = dashboardThresholds(account, threshold);
  const weeklyLimit = weeklyCeiling(account, limits);
  const q = texts().quota;
  if (account.quotaGroups) return account.quotaGroups.flatMap(group => group.scales.map(({ window, utilization, resetAt, limit }) => ({
    key: `${group.key}:${window}`, label: `${group.name} · ${window === "fiveHour" ? q.hoursShort(5) : q.daysShort(7)}`,
    utilization, status: null, limit, resetAt, notStarted: resetAt === null, weekly: window === "weekly", stale: account.quotaStale?.[window],
  })));
  const generic = account.limitWindows.map(window => {
    const weekly = window.windowMinutes === 10080;
    return {
      key: window.slot,
      label: windowShortLabel(window, account.provider),
      utilization: window.utilization,
      status: window.status,
      limit: weekly ? weeklyLimit : (window.windowMinutes ?? 0) >= 1_440
        ? Math.min(limits.other, account.capLimit ?? 1) : thresholdFor(limits, window.windowMinutes),
      resetAt: window.resetAt,
      weekly,
    };
  });
  const fiveHour = {
    key: "five-hour", label: q.hoursShort(5), utilization: account.fiveHourUtilization, status: account.fiveHourStatus,
    limit: limits.fiveHour, resetAt: account.fiveHourResetAt, stale: account.quotaStale?.fiveHour,
  };
  const weekly = {
    key: "seven-day", label: account.provider === "cursor" ? q.cycleShort : q.daysShort(7), utilization: account.sevenDayUtilization, status: account.sevenDayStatus,
    limit: weeklyLimit, resetAt: account.sevenDayResetAt, weekly: true, stale: account.quotaStale?.weekly,
  };
  const hasShortWindow = generic.some(slot => slot.label === fiveHour.label) || (account.provider === "kimi" && generic.length > 0);
  const fable = account.familyWeekly.fable;
  const slots = [
    ...generic,
    ...(!hasShortWindow && (hasQuotaValue(fiveHour) || account.provider === "claude") ? [fiveHour] : []),
    ...(!generic.some(slot => slot.weekly) && (hasQuotaValue(weekly) || account.provider === "claude") ? [weekly] : []),
    ...(fable ? [{
      key: "fable", label: "FABLE", utilization: fable.utilization, status: fable.status,
      limit: limits.familyWeekly ?? limits.weekly, resetAt: fable.resetAt,
    }] : []),
  ];
  if (account.provider !== "claude" || slots.some(hasQuotaValue)) return slots;
  const familySlots = modelFamilySchema.options.flatMap(family => {
    const quota = account.familyWeekly[family];
    return quota && hasQuotaValue(quota) ? [{
      key: family, label: q.families[family], utilization: quota.utilization, status: quota.status,
      limit: limits.familyWeekly ?? limits.weekly, resetAt: quota.resetAt,
    }] : [];
  });
  return familySlots.length > 0 ? familySlots : slots;
}

function quotaToneClass(slot: QuotaSlot, expired: boolean): string {
  if (expired) return "text-muted-foreground";
  if (
    slot.status?.toLowerCase() === "rejected" ||
    (slot.utilization !== null && slot.utilization >= slot.limit)
  )
    return "text-destructive-text";
  if (slot.utilization !== null && slot.utilization >= slot.limit - 0.1)
    return "text-warning-text";
  return slot.utilization === null
    ? "text-subtle-foreground/75"
    : "text-foreground";
}

function QuotaValue({
  slot,
  refreshing,
}: {
  slot: QuotaSlot;
  refreshing: boolean;
}) {
  const q = useCopy().quota;
  const now = useResetClock(slot.resetAt);
  const expired = slot.resetAt !== null && slot.resetAt <= now;
  const tone = quotaToneClass(slot, expired || !!slot.stale);
  const blocked = tone === "text-destructive-text";
  const exhausted = !expired && !slot.stale && (slot.status?.toLowerCase() === "rejected" || (slot.utilization ?? 0) >= 1);
  const remaining = expired ? null : slot.requests
    ? q.requests(slot.requests.remaining, slot.requests.limit)
    : remainingQuota(slot.utilization);
  const ratio = !expired && slot.weekly && slot.utilization !== null && slot.limit > 0 ? percent(slot.utilization / slot.limit) : null;
  return (
    <div
      className={cn(
        "min-w-0 basis-full rounded-md bg-muted/30 px-2 py-1 text-left tabular-nums transition-opacity sm:basis-auto",
        refreshing && "opacity-50",
      )}
    >
      <div className="text-2xs uppercase tracking-wide text-subtle-foreground/75">
        {slot.label}{slot.stale ? q.stale : ""}
      </div>
      <div className="text-xs font-semibold">
        <span className={tone}>{percent(expired ? null : slot.utilization)}</span>
        {slot.weekly && slot.limit < 1 && <>{q.ceiling(percent(slot.limit))}{ratio === null ? "" : q.ofCeiling(ratio)}</>}
        {exhausted && <span className="ml-1">{q.limitReached}</span>}
        {blocked && !exhausted && <span className="ml-1">{q.ceilingReached}</span>}
      </div>
      {remaining !== null && <div className={cn("text-xs", slot.stale ? "text-muted-foreground" : "text-foreground")}>{q.left(remaining)}</div>}
      <div className="text-2xs text-muted-foreground"><ResetTime timestamp={slot.resetAt} now={now} notStarted={slot.notStarted} /></div>
    </div>
  );
}

const restrictAccountDragToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});
const accountDragModifiers: Modifier[] = [restrictAccountDragToVerticalAxis];

const notAvailable = (what: keyof typeof NATIVE_UNAVAILABLE_TEXT) => { const t = texts(); return t.account.unavailable(serverText(t, NATIVE_UNAVAILABLE_TEXT[what])); };

/** The sign-in of these accounts stays with their own client, so Pooler has no browser profile for them. */
const browserUnavailable = (account: PoolAccount) => account.unavailable?.includes("browser") ? notAvailable("browser") : undefined;

/** Accounts of the official Google client say themselves whether they can choose an exit; for the others the provider decides. */
const exitUnavailable = (account: PoolAccount) => account.native === undefined ? undefined
  : account.unavailable?.includes("proxy") ? texts().account.exitUnavailable : null;

/** Pooler can sign the same account in again. A Google account it holds itself can only be added anew. */
const canSignInAgain = (account: PoolAccount) =>
  account.kind === "oauth" && (["claude", "codex", "grok"].includes(account.provider) || account.native !== undefined);

/** A finished check of the quota: what the page knew before it and why it failed. */
type QuotaCheck = { accountId: string; observedAt: number | null; error: Said | null };
/** What a check gave, in the same words for every provider. The row and the card say it. */
function quotaCheckText(account: PoolAccount, check: QuotaCheck, { shownAbove, inRow }: { shownAbove?: string | null; inRow?: boolean } = {}): { failed: boolean; text: string } {
  // The server names the reason with a fixed code; the text of the error itself can be technical.
  const t = texts(), q = t.quota, checkError = check.error?.text() ?? null;
  const failure = account.quotaCollection === "error" && account.quotaFailure ? quotaFailureText(account.quotaFailure) : null;
  const reason = (checkError && knownAccountError(checkError)) ?? (failure ? `${failure[0]!.toUpperCase()}${failure.slice(1)}.` : null) ?? checkError ?? (account.quotaReason && serverText(t, account.quotaReason));
  // The scales of a closed row have just said it.
  if (failure && inRow && reason?.toLowerCase() === `${failure}.`.toLowerCase()) return { failed: true, text: q.notReceived };
  if (reason) return { failed: true, text: `${q.notReceived} ${reason === shownAbove ? q.reasonAbove : reason}` };
  if (account.quotaCollection === "error") return { failed: true, text: `${q.notReceived} ${q.reasonUnknown}` };
  if (account.observedAt === null) return { failed: false, text: q.sourceEmpty };
  return { failed: false, text: check.observedAt === null || account.observedAt > check.observedAt ? q.refreshed
    : q.nothingNew(relative(account.observedAt)) };
}

type AccountAction =
  | "browser"
  | "toggle"
  | "drain"
  | "lend"
  | "priority"
  | "role"
  | "cap"
  | "refresh"
  | "remove";

function capCurve(account: PoolAccount) {
  return account.cap ?? (account.role === "reserve" ? DEFAULT_RESERVE_CAP : null);
}
function capText(account: PoolAccount): string | null {
  if (account.capLimit === null) return null;
  const curve = capCurve(account);
  const q = texts().quota;
  return curve === null
    ? q.ceilingNow(percent(account.capLimit))
    : q.ceilingRange(percent(account.capLimit), percent(curve.early), percent(curve.late));
}

function AccountRow({
  account,
  resetBadge,
  threshold,
  current,
  pending,
  refreshing,
  waitingChats,
  quotaCheck,
  onAction,
  onOpen,
  expanded,
  details,
  reorderDisabled,
}: {
  account: PoolAccount;
  resetBadge: ResetBadge | null;
  threshold: PoolThresholdConfig;
  current: boolean;
  pending: boolean;
  refreshing: boolean;
  /** Chats that wait because this account is closed to them. The open card names them. */
  waitingChats: number;
  /** The last finished check of this account. The closed row says its result, the open card does it by the button. */
  quotaCheck: QuotaCheck | null;
  onAction: (action: AccountAction) => void;
  onOpen: () => void;
  expanded: boolean;
  details: ReactNode;
  reorderDisabled: boolean;
}) {
  const t = useCopy(), a = t.account;
  const cap = !account.weeklySpending ? capText(account) : null;
  const status = statusPresentation(account, threshold);
  const slots = usesScopedQuota(account) ? scopedQuotaSlots(account, threshold) : quotaSlots(account, threshold);
  const collection = quotaCollectionState(account, slots);
  const scales = slots.map(slot => <QuotaValue key={slot.key} slot={slot} refreshing={refreshing} />);
  const proof = account.providerBudgetEvidence;
  const cooldown = slots.length > 0 && proof?.provider === "neuraldeep" && account.provider === "neuraldeep"
    ? proof.chatRequests?.cooldownSeconds ?? 0 : 0;
  const {
    attributes,
    isDragging,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
  } = useSortable({ id: account.id, disabled: pending || reorderDisabled, attributes: { roleDescription: a.dragRole } });
  const name = accountFullName(account);
  const checked = quotaCheck && !refreshing && !expanded ? quotaCheckText(account, quotaCheck, { inRow: true }) : null;
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(isDragging && "relative z-10 rounded-md bg-card opacity-90 shadow-lift")}
    >
      <AccountListRow
        name={name}
        resetBadge={resetBadge}
        // A row that is off is dimmed. Not while chats wait for it: that is what the owner should notice.
        enabled={account.enabled || waitingChats > 0}
        onOpen={onOpen}
        expanded={expanded}
        controls={expanded ? `pool-account-${account.id}` : undefined}
        leading={
          <Button
            ref={setActivatorNodeRef}
            type="button"
            variant="ghost"
            size="icon"
            className="mt-1.5 size-8 shrink-0 touch-none text-muted-foreground enabled:cursor-grab enabled:active:cursor-grabbing"
            disabled={pending || reorderDisabled}
            aria-label={a.move(name)}
            {...attributes}
            {...listeners}
          >
            <Icon name="DragDropVertical" aria-hidden="true" />
          </Button>
        }
        // The open card says all this, so the row is only its title.
        badges={expanded ? null :
          <>
            <SettingsBadge>{tier(account)}</SettingsBadge>
            <SettingsBadge>{weeklyModeLabel(account)}</SettingsBadge>
            {account.weeklySpending?.mode === "scheduled" && account.weeklySpending.nextChangeAt !== null &&
              account.weeklySpending.nextChangeAt !== account.weeklySpending.resetAt &&
              <SettingsBadge>{a.step(t.time.zoned(moment(account.weeklySpending.nextChangeAt)))}</SettingsBadge>}
            {account.policy?.enabled ? <SettingsBadge>{a.ownSettings}</SettingsBadge> : null}
            {drainsAllProjects(account) ? <SettingsBadge>{a.allProjectsForNow}</SettingsBadge>
              : account.projects?.rules.length ? <SettingsBadge>{(account.projects.onlySelected ? a.onlyProjects : a.projectRoles)(account.projects.rules.length)}</SettingsBadge> : null}
            {account.role === "reserve" ? <SettingsBadge>{t.common.reserve}</SettingsBadge> : null}
            <SettingsBadge>{a.priority(account.priority)}</SettingsBadge>
            {current ? <SettingsBadge>{a.current}</SettingsBadge> : null}
          </>
        }
        description={null}
        status={
          <>
            <AccountRowStatus {...status} />
            {account.lastUsedAt === null ? null : (
              <span>{a.used(relative(account.lastUsedAt))}</span>
            )}
            {cap === null ? null : <span>{cap}</span>}
            {waitingChats > 0 && !expanded && <span className="text-warning-text">{t.nativeWaitingChats.inRow(waitingChats)}</span>}
            {collection === null && cooldown > 0 && <span>{a.collectionPause(cooldown)}</span>}
            {refreshing ? <span role="status">{a.refreshingLower}</span> : null}
            {checked && <span role="status" className={cn("[overflow-wrap:anywhere]", checked.failed && "text-destructive-text")}>{checked.text}</span>}
          </>
        }
        metrics={expanded ? null : collection !== null ? <QuotaEmpty state={collection} failure={account.quotaFailure} />
          : account.quotaGroups ? <div className="grid w-full grid-cols-2 gap-1 sm:w-auto">{scales}</div> : scales}
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0 data-[state=open]:bg-state-active"
                aria-label={a.actions(name)}
              >
                <Icon name="MoreHorizontal" className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem disabled={pending || !!browserUnavailable(account)} title={browserUnavailable(account)} onSelect={() => onAction("browser")}>
                <Icon name="ExternalLink" />
                {a.openBrowser}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={pending || !!account.draft}
                onSelect={() => onAction("toggle")}
              >
                <Icon name={account.enabled ? "Circle" : "CircleCheck"} />
                {account.enabled ? a.disable : a.enable}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={pending}
                onSelect={() => onAction("priority")}
              >
                <Icon name="ListView" />
                {a.setPriority}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={pending}
                onSelect={() => onAction("role")}
              >
                <Icon name="ListView" />
                {a.setRole}
              </DropdownMenuItem>
              {!account.weeklyBudget && !account.weeklySpending?.inherited && <DropdownMenuItem disabled={pending} onSelect={() => onAction("cap")}>
                <Icon name="ListView" />
                {a.setCap}
              </DropdownMenuItem>}
              <DropdownMenuItem
                disabled={pending}
                onSelect={() => onAction("refresh")}
              >
                <Icon name="RotateCcw" />
                {a.refresh}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={pending}
                onSelect={() => onAction("remove")}
              >
                <Icon name="Trash2" />
                {a.remove}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      {details}
    </div>
  );
}

function AddAccountMenu({
  provider,
  prepare,
  onChoose,
}: {
  provider: PoolProvider;
  /** The account can be prepared first and signed in later. */
  prepare: boolean;
  onChoose: (choice: "login" | "import" | "api-key" | "draft") => void;
}) {
  const t = useCopy().add;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline">
          <Icon name="Plus" className="size-3.5" />
          {t.button}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {prepare?<DropdownMenuItem onSelect={()=>onChoose('draft')}>
          <span><span className="block">{t.draft}</span><span className="block text-xs text-muted-foreground">{t.draftHelp}</span></span>
        </DropdownMenuItem>:null}
        {(provider === "claude" || provider === "codex" || provider === "grok") ? <DropdownMenuItem
          className="items-start py-2"
          onSelect={() => onChoose("login")}
        >
          <Icon name="UserRound" className="mt-0.5" />
          <span>
            <span className="block">
              {t.signIn(provider === "claude" ? "Claude" : provider === "grok" ? "Grok" : "Codex")}
            </span>
            <span className="block text-xs text-muted-foreground">
              {provider === "claude"
                ? t.claudeHelp
                : provider === "grok" ? t.grokHelp : t.codexHelp}
            </span>
          </span>
        </DropdownMenuItem> : null}
        {(provider === "claude" || provider === "codex") ? <DropdownMenuItem
          className="items-start py-2"
          onSelect={() => onChoose("import")}
        >
          <Icon name="Download" className="mt-0.5" />
          <span>
            <span className="block">{t.import}</span>
            <span className="block text-xs text-muted-foreground">
              {t.importHelp(provider === "claude" ? "~/.claude" : "Codex")}
            </span>
          </span>
        </DropdownMenuItem> : null}
        {provider !== "codex" ? (
          <>
            {provider === "claude" ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem
              className="items-start py-2"
              onSelect={() => onChoose("api-key")}
            >
              <Icon name="Lock" className="mt-0.5" />
              <span>
                <span className="block">{provider === "devin" ? t.pat : t.apiKey}</span>
                <span className="block text-xs text-muted-foreground">
                  {provider === "claude" ? t.claudeKeyHelp : provider === "grok" ? t.grokKeyHelp : t.keyHelp}
                </span>
              </span>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function StepIndicator({ step }: { step: 1 | 2 | 3 }) {
  const t = useCopy().login;
  return (
    <div className="flex gap-1.5" aria-label={t.step(step)}>
      {[1, 2, 3].map((value) => (
        <span
          key={value}
          className={cn(
            "h-1 flex-1 rounded-full",
            value <= step ? "bg-primary" : "bg-muted",
          )}
        />
      ))}
    </div>
  );
}
function QuotaDetail({
  label,
  quota,
  threshold,
  skipAt,
  stale = false,
  notStarted,
}: {
  label: string;
  /** The window of a group of models that nobody has used yet. */
  notStarted?: boolean;
  quota: FamilyQuota | null;
  threshold: number;
  skipAt?: number;
  stale?: boolean;
}) {
  const q = useCopy().quota;
  const resetAt = quota?.resetAt ?? null;
  const now = useResetClock(resetAt);
  const utilization = resetAt !== null && resetAt <= now ? null : quota?.utilization ?? null;
  const limit = skipAt ?? threshold;
  return (
    <div className="grid grid-cols-[7rem_1fr] items-center gap-3 text-sm">
      <div className="text-muted-foreground [overflow-wrap:anywhere]">{label}{stale ? q.stale : ""}</div>
      <div className="min-w-0">
        <div className="relative mb-1 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden="true">
          <div
            className={cn(
              "h-full rounded-full",
              stale ? "bg-muted-foreground/50" : utilization !== null && utilization >= limit
                ? "bg-destructive"
                : utilization !== null && utilization >= limit - 0.1
                  ? "bg-warning"
                  : "bg-primary",
            )}
            style={{
              width: `${Math.min(100, Math.max(0, (utilization ?? 0) * 100))}%`,
            }}
          />
          {limit < 1 && <span className="absolute inset-y-0 w-px bg-foreground/75" style={{ left: `${limit * 100}%` }} />}
        </div>
        <div className="text-xs text-muted-foreground">
          {percent(utilization)}
          {utilization !== null ? q.leftAfter(remainingQuota(utilization)!) : ""}
          {" · "}<ResetTime timestamp={resetAt} now={now} notStarted={notStarted} />
          {/* A ceiling of 100 % is no ceiling. */}
          {limit < 1 && q.ceiling(percent(limit))}
          {utilization !== null && limit > 0 && limit < 1 ? q.ofCeiling(percent(utilization / limit)) : ""}
        </div>
      </div>
    </div>
  );
}

type CopyState = "idle" | "copied" | "manual";

function useCopyToClipboard(text: string, selectFallback: () => void) {
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );
  useEffect(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    setCopyState("idle");
  }, [text]);

  const copy = useCallback(() => {
    navigator.clipboard.writeText(text).then(
      () => {
        setCopyState("copied");
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopyState("idle"), 1500);
      },
      () => {
        selectFallback();
        setCopyState("manual");
      },
    );
  }, [text, selectFallback]);

  return { copyState, copy };
}

function UserCodeBlock({ userCode }: { userCode: string }) {
  const t = useCopy().login;
  const codeRef = useRef<HTMLSpanElement>(null);
  const selectCode = useCallback(() => {
    const element = codeRef.current;
    if (element === null) return;
    const selection = window.getSelection();
    if (selection === null) return;
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
  }, []);
  const { copyState, copy } = useCopyToClipboard(userCode, selectCode);

  return (
    <div className="rounded-lg border border-border bg-surface-recessed px-4 py-4">
      <div className="grid grid-cols-[1fr_auto_1fr] items-center">
        <span
          ref={codeRef}
          className="col-start-2 select-all text-center font-mono text-2xl font-semibold tracking-widest"
          aria-label={t.codeAria}
        >
          {userCode}
        </span>
        <Button
          type="button"
          variant="ghost"
          aria-label={t.copyCodeAria}
          className="col-start-3 size-11 justify-self-start text-muted-foreground hover:text-foreground sm:size-9"
          onClick={copy}
        >
          <Icon name={copyState === "copied" ? "Check" : "Copy"} />
        </Button>
      </div>
      <span aria-live="polite" className="sr-only">
        {copyState === "copied"
          ? t.codeCopied
          : copyState === "manual"
            ? t.codeManual
            : ""}
      </span>
    </div>
  );
}

function AuthorizationUrlRow({
  name,
  url,
  openUrl,
}: {
  name: string;
  url: string;
  openUrl: (url: string) => boolean;
}) {
  const t = useCopy().login;
  const inputRef = useRef<HTMLInputElement>(null);
  const selectUrl = useCallback(() => {
    inputRef.current?.select();
  }, []);
  const { copyState, copy } = useCopyToClipboard(url, selectUrl);

  return (
    <div>
      <div className="flex gap-2">
        <Input
          ref={inputRef}
          readOnly
          value={url}
          aria-label={t.linkAria(name)}
        />
        <Button
          variant="outline"
          className="shrink-0"
          aria-label={t.copyLinkAria(name)}
          onClick={copy}
        >
          {copyState === "copied" ? t.copied : t.copy}
        </Button>
        <Button className="shrink-0" onClick={() => openUrl(url)}>
          {t.open}
        </Button>
      </div>
      <span aria-live="polite" className="sr-only">
        {copyState === "copied"
          ? t.linkCopied
          : copyState === "manual"
            ? t.linkManual
            : ""}
      </span>
    </div>
  );
}

function ConfigFieldRow({
  compact = false,
  label,
  description,
  error,
  children,
}: {
  compact?: boolean;
  label: string;
  description: string;
  error: string | null;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-2.5">
      <div className="min-w-0">
        <div className="text-sm text-foreground">{label}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">
          {description}
        </div>
      </div>
      <div className={compact ? "shrink-0" : "w-80 max-w-[50%] shrink-0"}>
        {children}
        {error === null ? null : (
          <p className="mt-1 text-xs text-destructive-text" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

/** Links in the first line of the page; a finger gets 44 px. */
const pageTopLink = "inline-flex min-h-8 items-center whitespace-nowrap rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 pointer-coarse:min-h-11";

/** Differs when a Google account may serve other chats than before. */
const nativeChatsRevision = (native: NativeAccounts | null) => JSON.stringify([native?.selectionRevision, native?.accounts.map(({ admission, summary }) =>
  [admission?.state, summary?.drainAllProjects, summary?.closedChats])]);

function AccountPoolSettings() {
  const t = useCopy(), p = t.page, d = t.dialogs;
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const navigate = useBbNavigate();
  const statusRead = useKeptData<PoolStatus & { remoteCodex?: RemoteCodexStatus; remoteSubscription?: RemoteSubscriptionStatus }>(() => rpc.call("status.get", null));
  const nativeRead = useKeptData<NativeAccounts>(() => rpc.call("native.accounts", null));
  // One question for all Google accounts: BB knows about chats that were archived or moved elsewhere, this page does not.
  const waitingRead = useKeptData(() => rpc.call("native.waitingChats", null), { key: nativeRead.data?.accounts.length ? "" : null, every: 60_000, again: nativeChatsRevision(nativeRead.data) });
  /** The machines answer this themselves, so it is read once and after every action, never on a schedule. */
  const agyRead = useKeptData(() => rpc.call("agyAccounts.status", null), { poll: false });
  const configRead = useKeptData<AccountPoolConfig>(() => rpc.call("config.get", null), { poll: false });
  const modelsRead = useKeptData<ModelAccessView>(() => rpc.call("models.access", null));
  useRealtime(ACCOUNT_POOL_MODELS_CHANGED, () => { void modelsRead.refresh(); });
  const modelActions: ModelAccessActions = {
    setOpen: async input => modelsRead.set(await rpc.call("models.setOpen", input)),
    grant: async input => modelsRead.set(await rpc.call("models.grant", input)),
    revoke: async pair => modelsRead.set(await rpc.call("models.revoke", pair)),
  };
  const { data: status, refresh } = statusRead, { data: nativeAccounts, refresh: refreshNative } = nativeRead;
  const { data: config, refresh: refreshConfig, set: applyConfig } = configRead;
  const [statusError, nativeError, configError] = [statusRead, nativeRead, configRead].map(({ error }) => error === null ? null : errorText(error)) as [string | null, string | null, string | null];
  const remoteCodex = status?.remoteCodex;
  // The server reports a subscription only when there is one. The administrator's pin leaves no place for it.
  const subscription = status === null || remoteCodex ? undefined : status.remoteSubscription ?? NO_SUBSCRIPTION;
  const [leaseCheck, setLeaseCheck] = useState<string | null>(null);
  const [leaseNotice, setLeaseNotice] = useState<Said | null>(null);
  const [leaseRelease, setLeaseRelease] = useState<string | null>(null);
  const providerSections = useRef(new Map<PoolProvider, HTMLDivElement>());
  const routingSection = useRef<HTMLElement>(null);
  const [configEdits, setConfigEdits] = useState<Partial<Record<ConfigField, string>>>({});
  const [configErrors, setConfigErrors] = useState<
    Record<ConfigField, Said | null>
  >({
    anthropicUpstreamBaseUrl: null,
    codexUpstreamBaseUrl: null,
    kimiUpstreamBaseUrl: null,
    zaiUpstreamBaseUrl: null,
    opencodeGoUpstreamBaseUrl: null,
    opencodeFreeUpstreamBaseUrl: null,
    neuraldeepUpstreamBaseUrl: null,
    cursorUpstreamBaseUrl: null,
    devinUpstreamBaseUrl: null,
    grokUpstreamBaseUrl: null,
    maxConcurrentRequestsPerAccount: null,
    switchThreshold: null,
    fiveHourSwitchThreshold: null,
    weeklySwitchThreshold: null,
  });
  const [dialog, setDialog] = useState<DialogState>(null);
  const [expandedAccount, setExpandedAccount] = useState<string | null>(null);
  const [policyUnsaved, setPolicyUnsaved] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const browserBusy = useRef(false);
  const [browserNotice, setBrowserNotice] = useState<{ accountId: string; text: () => string } | null>(null);
  const [browserError, setBrowserError] = useState<{ accountId: string; text: () => string } | null>(null);
  const [optimisticOrder, setOptimisticOrder] = useState<{
    provider: PoolProvider;
    ids: string[];
  } | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const [loginStep, setLoginStep] = useState<OAuthLoginStart | null>(null);
  const [codexStep, setCodexStep] = useState<CodexDeviceLoginStart | null>(
    null,
  );
  const [quotaCheck, setQuotaCheck] = useState<QuotaCheck | null>(null);
  const [exitSaves, setExitSaves] = useState(0);
  const [grokStep, setGrokStep] = useState<GrokDeviceLoginStart | null>(null);
  const [loginDone, setLoginDone] = useState<string | null>(null);
  const [reauthorizeAccountId, setReauthorizeAccountId] = useState<string | null>(null);
  // Captured at start: the draft flag disappears once the first sign-in succeeds.
  const [firstSignIn, setFirstSignIn] = useState(false);
  const [pastedCode, setPastedCode] = useState("");
  const [draftEmail,setDraftEmail]=useState("");
  const [draftLabel,setDraftLabel]=useState("");
  const [apiKey, setApiKey] = useState("");
  const [priority, setPriority] = useState("100");
  const [roleDraft, setRoleDraft] = useState<AccountSummary["role"]>("primary");
  const [capDraft, setCapDraft] = useState({ early: "", late: "" });
  const [drainDraft, setDrainDraft] = useState("");
  const [routingError, setRoutingError] = useState<Said | null>(null);
  const [countdown, setCountdown] = useState(0);
  const mounted = useRef(true);
  const threshold = config ?? DEFAULT_ACCOUNT_POOL_CONFIG;
  const drafts = { ...configDrafts(threshold), ...configEdits };
  useEffect(() => { if (config !== null) setDrainDraft(String(config.reserveDrainHours)); }, [config]);
  async function checkNativeStopped(leaseId: string) {
    setLeaseCheck(leaseId);
    setLeaseNotice(null);
    try {
      const { state, reason } = await rpc.call("native.checkStopped", { leaseId });
      if (!mounted.current) return;
      setLeaseNotice(said(() => {
        const { page, nativeLease } = texts();
        if (state === "released") return page.slotReleased;
        if (state === "absent") return page.slotAbsent;
        return page.slotKept + (reason ? page.slotReason(nativeLease.keptReason[reason]) : "");
      }));
      await Promise.all([refresh(), refreshNative()]);
    } catch {
      if (mounted.current) setLeaseNotice(said(() => texts().page.slotCheckFailed));
    } finally {
      if (mounted.current) setLeaseCheck(null);
    }
  }
  useRealtime(ACCOUNT_POOL_NATIVE_CHANGED, () => { void refreshNative(); });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useRealtime(ACCOUNT_POOL_ACCOUNTS_CHANGED, () => {
    void refresh();
  });
  useRealtime(ACCOUNT_POOL_CONFIG_CHANGED, () => {
    void refreshConfig();
    void refresh();
  });
  useEffect(() => {
    if (codexStep === null || loginDone !== null) return;
    const update = () =>
      setCountdown(
        Math.max(0, Math.ceil((codexStep.expiresAt - Date.now()) / 1_000)),
      );
    update();
    const interval = window.setInterval(update, 1_000);
    return () => window.clearInterval(interval);
  }, [codexStep, loginDone]);
  useEffect(() => {
    if (codexStep === null || loginDone !== null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const result = await rpc.call("codexLogin.poll", {
          sessionId: codexStep.sessionId,
        });
        if (cancelled) return;
        if (result.status === "complete") {
          setLoginDone(result.account.label);
          setCodexStep(null);
          await refresh();
        } else if (result.status === "error") {
          setCodexStep(null);
          setError(failure(result.message));
        } else timer = setTimeout(poll, codexStep.intervalMs);
      } catch (pollError) {
        if (!cancelled) setError(failure(pollError));
      }
    };
    timer = setTimeout(poll, codexStep.intervalMs);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [codexStep, loginDone, refresh, rpc]);
  useEffect(() => {
    if (grokStep === null || loginDone !== null) return;
    const update = () =>
      setCountdown(Math.max(0, Math.ceil((grokStep.expiresAt - Date.now()) / 1_000)));
    update();
    const interval = window.setInterval(update, 1_000);
    return () => window.clearInterval(interval);
  }, [grokStep, loginDone]);
  useEffect(() => {
    if (grokStep === null || loginDone !== null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const result = await rpc.call("grokLogin.poll", { sessionId: grokStep.sessionId });
        if (cancelled) return;
        if (result.status === "complete") {
          setLoginDone(result.account.label);
          setGrokStep(null);
          await refresh();
        } else if (result.status === "error") {
          setGrokStep(null);
          setError(failure(result.message));
        } else timer = setTimeout(poll, grokStep.intervalMs);
      } catch (pollError) {
        if (!cancelled) setError(failure(pollError));
      }
    };
    timer = setTimeout(poll, grokStep.intervalMs);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [grokStep, loginDone, refresh, rpc]);
  // Accounts that Pooler once signed in itself stay in the list only until they are removed: nothing serves them.
  const managedAgy = nativeAccounts?.managed !== false || nativeAccounts.accounts.length > 0;
  const accounts: PoolAccount[] = [
    ...(status?.accounts ?? []).filter(account => !managedAgy || account.provider !== "agy"),
    ...(managedAgy ? nativeAccounts?.accounts ?? [] : []).map(nativeSummary)
      .sort((left, right) => left.priority - right.priority),
  ];
  const selectedAccount =
    dialog?.kind === "priority" ||
    dialog?.kind === "role" ||
    dialog?.kind === "cap" ||
    dialog?.kind === "remove" ||
    dialog?.kind === "native-disable"
      ? (accounts.find((account) => account.id === dialog.accountId) ?? null)
      : null;
  /** Both lists at once: a change can concern either. */
  const refreshAll = () => Promise.all([refresh(), refreshNative()]).then(() => undefined);
  async function run(key: string, action: () => Promise<void>): Promise<void> {
    if (pending !== null) return;
    setPending(key);
    setError(null);
    setBrowserError(null);
    setQuotaCheck(null);
    try {
      await action();
      await refreshAll();
    } catch (actionError) {
      setError(failure(actionError));
      await refreshAll().catch(()=>undefined);
    } finally {
      setPending(null);
    }
  }
  /** One check for every provider: the page waits for it and then says what came of it, where it was started. */
  async function checkQuota(account: PoolAccount): Promise<void> {
    if (pending !== null) return;
    setPending(`refresh-${account.id}`);
    setError(null);
    setBrowserError(null);
    setQuotaCheck(null);
    let refused: Said | null = null;
    try { await rpc.call("account.refreshUsage", { accountId: account.id }); }
    catch (cause) { refused = failure(cause); }
    // The reason of a failed check can also come with the accounts.
    await refreshAll().catch(() => undefined);
    setQuotaCheck({ accountId: account.id, observedAt: account.observedAt, error: refused });
    setPending(null);
  }
  /** The name, the sessions and the machines of a Google account. Everything else goes through the common calls. */
  async function updateNative(patch: NativePatch): Promise<void> {
    const revision = nativeAccounts?.selectionRevision;
    if (!revision) throw new Error("native-selection-changed");
    try { await rpc.call("native.updateAccount", { ...patch, expectedRevision: revision }); }
    finally { await refreshNative(); }
  }
  function updateConfigDraft(field: ConfigField, value: string): void {
    setConfigEdits(current => ({ ...current, [field]: value }));
    setConfigErrors((current) => ({ ...current, [field]: null }));
  }
  function revertConfigField(field: ConfigField): void {
    setConfigEdits(current => {
      const next = { ...current };
      delete next[field];
      return next;
    });
    setConfigErrors(current => ({ ...current, [field]: null }));
  }
  async function saveConfigField(field: ConfigField): Promise<void> {
    const draft = configEdits[field];
    if (config === null || pending !== null || draft === undefined) return;
    let update: AccountPoolConfigSetInput;
    if (field === "maxConcurrentRequestsPerAccount") {
      const value = Number(draft);
      if (!Number.isInteger(value) || value < 1 || value > 32) {
        setConfigErrors(previous => ({...previous,[field]: said(() => texts().advanced.integer)}));
        return;
      }
      update = {maxConcurrentRequestsPerAccount:value};
    } else if (field === "switchThreshold" || field === "fiveHourSwitchThreshold" || field === "weeklySwitchThreshold") {
      const raw = draft.trim();
      const legacy = field === "switchThreshold";
      const value = raw === "" && !legacy ? null : Number(raw) / (legacy ? 1 : 100);
      if (value !== null && (!Number.isFinite(value) || value <= 0 || value > 1)) {
        setConfigErrors(current => ({ ...current, [field]: said(() => texts().advanced[legacy ? "fraction" : "percent"]) }));
        return;
      }
      update = { [field]: value };
    } else {
      const value = draft.trim();
      const validationError = httpUrlError(value);
      if (validationError !== null) {
        setConfigErrors((current) => ({
          ...current,
          [field]: said(() => texts().advanced[validationError]),
        }));
        return;
      }
      update =
        field === "anthropicUpstreamBaseUrl"
          ? { anthropicUpstreamBaseUrl: value }
          : { codexUpstreamBaseUrl: value };
    }
    if (update[field] === config[field]) {
      revertConfigField(field);
      return;
    }
    setPending(`config-${field}`);
    setConfigErrors((current) => ({ ...current, [field]: null }));
    try {
      applyConfig(await rpc.call("config.set", update));
      revertConfigField(field);
      if (field === "switchThreshold" || field === "fiveHourSwitchThreshold" || field === "weeklySwitchThreshold") await refresh();
    } catch (saveError) {
      setConfigErrors((current) => ({
        ...current,
        [field]: failure(saveError),
      }));
    } finally {
      setPending(null);
    }
  }
  async function startClaude(targetAccountId?: string): Promise<void> {
    setReauthorizeAccountId(targetAccountId??null);
    setFirstSignIn(targetAccountId!==undefined&&status?.accounts.find(account=>account.id===targetAccountId)?.draft===true);
    setLoginStep(null);
    setDialog({ kind: "claude-login" });
    setLoginDone(null);
    await run("claude-login", async () => {
      const started = targetAccountId ? await rpc.call("login.reauthorize",{accountId:targetAccountId}) : await rpc.call("login.start", null);
      setLoginStep(started);
      setPastedCode("");
    });
  }
  async function startCodex(targetAccountId?: string): Promise<void> {
    if (codexStep !== null) void rpc.call("codexLogin.cancel", {sessionId: codexStep.sessionId}).catch(() => undefined);
    setBrowserError(null);
    setBrowserNotice(null);
    setReauthorizeAccountId(targetAccountId ?? null);
    setFirstSignIn(targetAccountId !== undefined && status?.accounts.find(account => account.id === targetAccountId)?.draft === true);
    setCodexStep(null);
    setDialog({ kind: "codex-login" });
    setLoginDone(null);
    await run("codex-login", async () => {
      setCodexStep(await rpc.call("codexLogin.start", targetAccountId ? {accountId: targetAccountId} : null));
    });
  }
  async function startGrok(targetAccountId?: string): Promise<void> {
    if (grokStep !== null) void rpc.call("grokLogin.cancel", { sessionId: grokStep.sessionId }).catch(() => undefined);
    setBrowserError(null);
    setBrowserNotice(null);
    setReauthorizeAccountId(targetAccountId ?? null);
    setFirstSignIn(targetAccountId !== undefined && status?.accounts.find(account => account.id === targetAccountId)?.draft === true);
    setGrokStep(null);
    setLoginDone(null);
    setDialog({ kind: "grok-login" });
    await run("grok-login", async () => {
      setGrokStep(await rpc.call("grokLogin.start", targetAccountId ? {accountId: targetAccountId} : null));
    });
  }
  async function chooseAdd(
    provider: PoolProvider,
    choice: "login" | "import" | "api-key" | "draft",
  ): Promise<void> {
    if(choice==='draft'){if(provider!=='claude'&&provider!=='codex'&&provider!=='grok')return;setDraftEmail("");setDraftLabel("");setError(null);
      setDialog({kind:"draft-account",provider});return;}
    if (choice === "login") {
      if (provider === "grok") await startGrok();
      else if (provider === "claude") await startClaude();
      else await startCodex();
      return;
    }
    if (choice === "api-key") {
      setError(null);
      setDialog({ kind: "api-key", provider });
      return;
    }
    await run(`import-${provider}`, async () => {
      await rpc.call("account.add", {
        provider,
        source: { kind: "import" },
        label: null,
        priority: 100,
      });
    });
  }
  async function saveRouting(update: AccountPoolConfigSetInput): Promise<void> {
    if (config === null || pending !== null) return;
    setPending("config-routing");
    setRoutingError(null);
    try {
      applyConfig(await rpc.call("config.set", update));
    } catch (saveError) {
      setRoutingError(failure(saveError));
    } finally {
      setPending(null);
    }
  }
  async function saveDrainHours(): Promise<void> {
    if (config === null) return;
    const raw = drainDraft.trim();
    const value = Number(raw);
    if (raw === "" || !Number.isFinite(value) || value <= 0 || value > 168) {
      setRoutingError(said(() => texts().routing.drainHoursError));
      return;
    }
    if (value === config.reserveDrainHours) return;
    await saveRouting({ reserveDrainHours: value });
  }
  /** Only a Google account keeps the memory of its chats, so only there switching off concerns them. */
  async function toggleAccount(account: PoolAccount): Promise<void> {
    if (account.enabled && account.native) {
      const chats = await rpc.call("native.accountChats", { accountId: account.id }).then(answer => answer?.chats ?? [], () => null);
      if (chats === null || chats.length > 0) { setDialog({ kind: "native-disable", accountId: account.id, chats }); return; }
    }
    await rpc.call(account.enabled ? "account.disable" : "account.enable", { id: account.id });
    // Its chats may be gone since the question.
    setDialog(null);
  }
  async function accountAction(
    account: PoolAccount,
    action: AccountAction,
  ): Promise<void> {
    if (action === "browser") { await openBrowser(account.id); return; }
    if (policyUnsaved && ["priority", "role", "cap", "remove"].includes(action)) return;
    if (action === "priority") {
      setPriority(String(account.priority));
      setDialog({ kind: "priority", accountId: account.id });
      return;
    }
    if (action === "role") {
      setRoleDraft(account.role);
      setDialog({ kind: "role", accountId: account.id });
      return;
    }
    if (action === "cap") {
      const curve = account.cap ?? DEFAULT_RESERVE_CAP;
      // In percent, as everywhere on the page, and with the digits the saved value has.
      const percentOf = (share: number) => String(Math.round(share * 10_000) / 100);
      setCapDraft({ early: percentOf(curve.early), late: percentOf(curve.late) });
      setDialog({ kind: "cap", accountId: account.id });
      return;
    }
    if (action === "remove") {
      setError(null);
      setDialog({ kind: "remove", accountId: account.id });
      return;
    }
    if (action === "refresh") return checkQuota(account);
    await run(`${action}-${account.id}`, async () => {
      if (action === "toggle")
        await toggleAccount(account);
      if (action === "drain")
        await rpc.call("account.setDrainOnce", { accountId: account.id, enabled: !account.drainOnce });
      if (action === "lend")
        await rpc.call("account.setDrainOnce", { accountId: account.id, enabled: true, allProjects: !drainsAllProjects(account) });
    });
  }
  async function openBrowser(accountId: string, url?: string): Promise<void> {
    if (pending !== null || browserBusy.current) return;
    browserBusy.current = true;
    setPending(`browser-${accountId}`);
    setError(null);
    setBrowserNotice(null);
    setBrowserError(null);
    try {
      await rpc.call("browser.open", { accountId, ...(url?.trim() ? { url: url.trim() } : {}) });
      if (mounted.current) setBrowserNotice({ accountId, text: () => texts().page.browserOpened });
    } catch (launchError) {
      if (mounted.current) setBrowserError({ accountId, text: () => errorText(launchError) });
    } finally {
      browserBusy.current = false;
      if (mounted.current) setPending(null);
    }
  }
  async function reorderAccounts(
    provider: PoolProvider,
    event: DragEndEvent,
  ): Promise<void> {
    if (pending !== null || event.over === null) return;
    const ids = accounts
      .filter((account) => account.provider === provider)
      .map((account) => account.id);
    const from = ids.findIndex((id) => id === event.active.id);
    const to = ids.findIndex((id) => id === event.over?.id);
    if (from < 0 || to < 0 || from === to) return;
    const accountIds = arrayMove(ids, from, to);
    setOptimisticOrder({ provider, ids: accountIds });
    try {
      await run(`order-${provider}`, async () => {
        await rpc.call("account.reorder", { provider, accountIds });
      });
    } finally {
      setOptimisticOrder(null);
    }
  }
  function toggleAccountDetails(accountId: string): void {
    if (policyUnsaved) return;
    setExpandedAccount(current => current === accountId ? null : accountId);
  }

  function closeDialog(): void {
    if (dialog?.kind === "codex-login" && codexStep !== null)
      void rpc.call("codexLogin.cancel", { sessionId: codexStep.sessionId });
    if (dialog?.kind === "grok-login" && grokStep !== null)
      void rpc.call("grokLogin.cancel", { sessionId: grokStep.sessionId }).catch(() => undefined);
    setPastedCode("");
    if (dialog?.kind === "api-key") setApiKey("");
    setDialog(null);
    setBrowserError(null);
    setBrowserNotice(null);
    setLoginStep(null);
    setCodexStep(null);
    setLoginDone(null);
    setError(null);
  }
  const hubHosts =
    status?.hosts.map((host) => host.project ? p.inProject(host.hostId, host.project.name) : host.hostName ?? host.hostId).join(", ") ||
    p.noMachines;
  const currentLabel = (provider: PoolProvider): string => {
    if (provider === "agy") {
      if (nativeAccounts === null) return nativeError === null ? p.loading : p.dataUnavailable;
      if (managedAgy) return currentGoogle ? accountFullName(currentGoogle) : p.notChosen;
    }
    if (status === null) return statusError === null ? p.loading : p.dataUnavailable;
    if (provider === "codex" && subscriptionEngaged(subscription)) return p.externalPool;
    const id = status?.activeAccounts[provider] ?? null;
    const selected = accounts.find((account) => account.id === id);
    return selected ? accountFullName(selected) : p.notChosen;
  };
  // The server keeps no selected Google account: like elsewhere, the current one took the last session.
  const currentGoogle = accounts.reduce<PoolAccount | null>((newest, account) =>
    account.native && account.enabled && (account.lastUsedAt ?? 0) > (newest?.lastUsedAt ?? 0) ? account : newest, null);
  const currentId = (provider: PoolProvider): string | null =>
    provider === "agy" && managedAgy ? currentGoogle?.id ?? null : status?.activeAccounts[provider] ?? null;
  const reserveAccounts = accounts
    .filter((account) => account.enabled && account.role === "reserve")
    .sort(
      (left, right) =>
        (left.drainOpensAt ?? Number.POSITIVE_INFINITY) -
        (right.drainOpensAt ?? Number.POSITIVE_INFINITY),
    );
  const overviewThreshold = config ?? DEFAULT_ACCOUNT_POOL_CONFIG;
  const overviewEntries = PROVIDERS.map((provider) => {
    const providerAccounts = accounts.filter((account) => account.provider === provider.id);
    const blocked = status?.accepting === false || status?.vpn?.blockedProviders.includes(provider.id);
    const external = provider.id === "codex" && subscriptionEngaged(subscription)
      ? subscription?.state === "active" && !blocked ? "ready" as const : "closed" as const : undefined;
    const kpi = summarizeProviderKpis({
      provider: provider.id,
      accounts: providerAccounts,
      loadError: provider.id === "agy" ? nativeError : null,
      routingEnabled: status?.routing[provider.id] === true,
      blocked,
      threshold: overviewThreshold,
    });
    return { id: provider.id, title: provider.title, kpi, external };
  });
  const poolOverview = summarizePoolOverview(overviewEntries);
  const emptyPool = status !== null && !remoteCodex && !subscriptionEngaged(subscription) &&
    accounts.length === 0 && nativeAccounts !== null;
  const focusProvider = (id: PoolProvider) => {
    const target = providerSections.current.get(id);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };
  const stuck = status?.uncertainNativeLeases ?? [];
  const ownsLease = (account: PoolAccount, lease: (typeof stuck)[number]) =>
    !!account.native?.executors.some(executor => executor.id === lease.executorId);
  const executorHosts = new Map(nativeAccounts?.accounts.flatMap(({ executors }) => executors.map(({ id, hostId }) => [id, hostId])));
  const leaseMachine = (executorId: string) => {
    const hostId = executorHosts.get(executorId);
    return hostId && (status?.hosts.find(host => host.hostId === hostId)?.hostName ?? hostId);
  };
  const stuckPlaces = (leases: typeof stuck) => <NativeStuckPlaces leases={leases} machine={leaseMachine} checking={leaseCheck}
    check={leaseId => void checkNativeStopped(leaseId)}
    release={leaseId => { setLeaseNotice(null); setLeaseRelease(leaseId); }} />;
  const chatsChanged = nativeChatsRevision(nativeAccounts);
  /** What stands in the common blocks of the card where the official Google client needs a control of its own. */
  const agyShared = agyRead.data && {
    status: agyRead.data, refresh: async () => { await Promise.all([agyRead.refresh(), refreshNative()]); }, time: (at: number) => t.time.zoned(moment(at)),
    rpc: {
      connect: (input: AgyConnectInput) => rpc.call("agyAccounts.connect", input),
      check: (input: AgyPlace) => rpc.call("agyAccounts.check", input),
      repair: (input: AgyPlace) => rpc.call("agyAccounts.repair", input),
      start: (input: AgyPlace & { again: boolean }) => rpc.call("agyAccounts.loginStart", input),
      progress: (input: AgyPlace & { loginId: string }) => rpc.call("agyAccounts.loginProgress", input),
      submit: (input: AgyPlace & { loginId: string; pasted: string }) => rpc.call("agyAccounts.loginSubmit", input),
      cancel: (input: AgyPlace & { loginId: string }) => rpc.call("agyAccounts.loginCancel", input),
    },
  };
  /** The machines may have changed since the page was opened, so they are read again. */
  const connectAgy = (accountId: string | null, signIn: string | null = null) => { void agyRead.refresh(); setDialog({ kind: "agy-connect", accountId, signIn }); };
  const agyMachines = (account: PoolAccount): Pick<AccountCardParts, "connection"> => {
    const view = account.native && agyRead.data?.accounts.find(item => item.accountId === account.id);
    // Nothing to show until some machine has the command.
    if (!agyShared || !view || view.exit === null && view.machines.every(machine => machine.state === null && machine.check === null)) return {};
    return { connection: { state: agyConnectionState(view, agyShared.status), exit: view.exit?.label ?? null,
      content: <AgyMachines {...agyShared} account={view} signIn={hostId => connectAgy(account.id, hostId)} /> } };
  };
  const cardParts = (account: PoolAccount): AccountCardParts => account.native ? { ...agyMachines(account), ...nativeCardParts({
    account: account.native, pending: pending !== null, hosts: status?.hosts ?? [],
    update: patch => void run(`native-${account.id}`, () => updateNative({ accountId: account.id, ...patch })),
    stuck: stuck.some(lease => ownsLease(account, lease)) ? stuckPlaces(stuck.filter(lease => ownsLease(account, lease))) : null,
    loadProjects: () => rpc.call("projects.list", null),
    probe: input => rpc.call("native.probe", input),
    callers: {
      hosts: status?.hosts ?? [],
      load: (accountId, executorId) => rpc.call("native.executorCallers", { accountId, executorId }),
      save: input => rpc.call("native.updateCallers", input),
      saved: refreshNative,
    },
    launchAddress: accountId => rpc.call("native.egress", { accountId }),
    exitSaves,
    reserve: {
      load: accountId => rpc.call("native.priorityReserve", { accountId }),
      threads: accountId => rpc.call("native.priorityThreads", { accountId }),
      save: input => rpc.call("native.updatePriorityReserve", input),
      saved: refreshNative,
    },
    chats: {
      load: accountId => rpc.call("native.accountChats", { accountId }),
      move: input => rpc.call("native.moveThread", input),
      moved: () => void waitingRead.refresh(),
    },
    chatsChanged,
  }) } : {};
  const dragged = ({ id }: { id: string | number }) => accounts.filter(account => account.id === id).map(accountFullName).join();
  /** What a screen reader says while an account is moved. */
  const dragSpeech = { screenReaderInstructions: { draggable: t.account.dragHelp }, announcements: {
    onDragStart: ({ active }: DragStartEvent) => t.account.dragStart(dragged(active)),
    onDragOver: ({ active, over }: DragOverEvent) => over ? t.account.dragOver(dragged(active), dragged(over)) : undefined,
    onDragEnd: ({ active }: DragEndEvent) => t.account.dragEnd(dragged(active)),
    onDragCancel: ({ active }: DragCancelEvent) => t.account.dragCancel(dragged(active)),
  } };
  const ultra = <GoogleUltraSection time={at => t.time.zoned(moment(at))}
    link={url => <AuthorizationUrlRow name="Google AI Ultra" url={url} openUrl={target => navigate.openUrl(target)} />}
    rpc={{
      status: () => rpc.call("googleUltra.status", null),
      projects: () => rpc.call("projects.list", null),
      start: hostId => rpc.call("googleUltra.loginStart", { hostId }),
      progress: login => rpc.call("googleUltra.loginProgress", login),
      submit: input => rpc.call("googleUltra.loginSubmit", input),
      cancel: login => rpc.call("googleUltra.loginCancel", login),
      setProject: input => rpc.call("googleUltra.setProject", input),
      logout: hostId => rpc.call("googleUltra.logout", { hostId }),
    }} />;
  return (
    <div className="w-full space-y-6 pool-overview-root">
      <div className="flex flex-wrap items-center gap-x-4 text-xs text-muted-foreground">
        {accounts.length > 0 && <a href="https://github.com/OXI-717/bb-plugins" target="_blank" rel="noopener noreferrer"
          className={cn(pageTopLink, "gap-1.5 text-muted-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-background")}>
          <Icon name="GithubLogo" className="size-4 shrink-0" aria-hidden="true" />
          <span className="underline underline-offset-2">{p.star}</span>
          <Icon name="ArrowUpRight" className="size-3 shrink-0" aria-hidden="true" />
        </a>}
        <button type="button" className={pageTopLink} onClick={() => {
          routingSection.current?.focus({ preventScroll: true });
          routingSection.current?.scrollIntoView?.({ block: "start" });
        }}>{t.routing.title}<span aria-hidden="true" className="ml-1">↓</span></button>
        <LanguageSwitch />
      </div>
      <PoolUpdatePanel />
      <PoolOverviewStrip
        overview={{ ...poolOverview, inFlight: (status?.inFlight ?? 0) + accounts.reduce((sum, account) => sum + (account.native ? account.inFlight : 0), 0) }}
        failed={status === null && statusError !== null}
        offline={status?.accepting === false}
        partial={nativeError !== null || nativeAccounts === null}
        weekly={overviewEntries.flatMap(({ title, kpi }) => {
          if (!kpi.inheritedWeekly) return [];
          const { low, high, nextStep } = kpi.inheritedWeekly;
          const range = low === high ? percent(low) : percent(low) + "–" + percent(high);
          return [p.sharedWeekly(title, range) + (nextStep === null ? "" : p.nearestStep(exactTime(nextStep)))];
        })}
        loading={status === null}
        onFocusAttention={title => {
          const entry = overviewEntries.find(item => item.title === title);
          if (entry) focusProvider(entry.id);
        }}
      />
      {status?.customUpstreams?.length ? <div role="status" className="rounded-lg border border-border px-4 py-2.5 text-sm text-foreground">
        {status.customUpstreams.map(({ name, host, allowed }) =>
          <p key={name} className="break-words">{(allowed ? t.advanced.customAddress : t.advanced.refusedAddress)(name, host)}</p>)}
      </div> : null}
      <div className="space-y-2">
      <label className="flex min-h-9 items-center gap-2 text-sm">
        <input type="checkbox" className="h-4 w-4 shrink-0" checked={config?.vpnGuardEnabled??false} disabled={config===null||pending!==null} onChange={e=>void saveRouting({vpnGuardEnabled:e.target.checked})}/>
        {p.guard}
      </label>
      <p className="text-xs text-subtle-foreground">{p.guardHelp}</p>
      </div>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-subtle-foreground/75">
        {[
          { dot: "bg-success", label: p.legend.ready },
          { dot: "bg-warning", label: p.legend.near },
          { dot: "bg-destructive", label: p.legend.blocked },
          {
            dot: "bg-muted-foreground",
            label: p.legend.idle,
          },
        ].map((entry) => (
          <span key={entry.label} className="inline-flex items-center gap-1.5">
            <span className={cn("size-1.5 rounded-full", entry.dot)} />
            {entry.label}
          </span>
        ))}
      </p>
      {browserNotice !== null && dialog === null ? <p role="status" className="text-sm text-muted-foreground">{browserNotice.text()}</p> : null}
      {browserError !== null && dialog === null ? <p role="alert" className="text-sm text-destructive-text">{browserError.text()}</p> : null}
      {[...new Set([statusError, configError])].map(text => text !== null && <p key={text} role="alert" className="text-sm text-destructive-text">{text}</p>)}
      <StaleNote since={statusRead.staleSince ?? configRead.staleSince} />
      {error === null ? null : (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-surface-destructive px-3 py-2 text-sm text-destructive-text"
        >
          {error.text()}
        </div>
      )}
      {leaseRelease !== null && (
        <NativeLeaseRelease
          key={leaseRelease}
          leaseId={leaseRelease}
          hosts={status?.hosts ?? []}
          load={leaseId => rpc.call("native.leaseDetail", { leaseId })}
          release={input => rpc.call("native.releaseUncertain", input)}
          released={notice => { setLeaseRelease(null); setLeaseNotice(said(() => notice)); void refresh(); void refreshNative(); }}
          close={() => { setLeaseRelease(null); void refresh(); }}
        />
      )}
      {emptyPool ? (
        <div className="rounded-lg border border-dashed border-border px-5 py-6 text-center">
          <h2 className="text-sm font-semibold text-foreground">
            {p.emptyTitle}
          </h2>
          <p className="mx-auto mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground">
            {p.emptyHelp}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <Button size="sm" onClick={() => void startClaude()}>
              {p.signInTo("Claude")}
            </Button>
            <Button size="sm" onClick={() => void startCodex()}>
              {p.signInTo("Codex")}
            </Button>
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            {p.emptyImport}
          </p>
        </div>
      ) : null}
      {subscription && <RemoteSubscriptionPanel
        state={subscription}
        occupied={accounts.some(account => account.provider === "codex")}
        expanded={emptyPool}
        time={at => t.time.zoned(moment(at))}
        set={input => rpc.call("remoteSubscription.set", input)}
        refresh={() => rpc.call("remoteSubscription.refresh", null)}
        clear={() => rpc.call("remoteSubscription.clear", null)}
        settled={refresh}
      />}
      {modelsRead.error !== null && <p role="alert" className="text-sm text-destructive-text">{t.modelAccess.title}: {errorText(modelsRead.error)}</p>}
      <StaleAbove.Provider value={statusRead.staleSince !== null}>
      {PROVIDERS.map((provider) => {
        const remote = provider.id === "codex" ? remoteCodex : null;
        const subscribed = provider.id === "codex" && subscriptionEngaged(subscription) ? subscription : null;
        const external = !!remote || !!subscribed;
        const managed = provider.id === "agy" && managedAgy;
        const loading = managed ? nativeAccounts === null : status === null;
        const serverAccounts = accounts.filter(
          (account) => account.provider === provider.id,
        );
        const order =
          optimisticOrder?.provider === provider.id
            ? optimisticOrder.ids
            : null;
        const providerAccounts =
          order !== null &&
          order.length === serverAccounts.length &&
          serverAccounts.every((account) => order.includes(account.id))
            ? order.flatMap((id) =>
                serverAccounts.filter((account) => account.id === id),
              )
            : serverAccounts;
        const capacities = new Set(managed ? providerAccounts.map(account => account.concurrencyLimit) : []);
        const now = Date.now();
        const resets = providerAccounts.map(account => resetCreditStatus(account, now));
        return (
          <div key={provider.id} id={`pool-provider-${provider.id}`} tabIndex={-1}
            ref={node => {
              if (node) providerSections.current.set(provider.id, node);
              else providerSections.current.delete(provider.id);
            }}>
          <SettingsSection
            title={provider.title}
            resetSummary={provider.id === "claude" ? resetCreditSummary(resets) : null}
            description={external ? t.providers.external
              : [t.providers[provider.id], t.providers.load(providerAccounts.reduce((n,a)=>n+a.inFlight,0), providerAccounts.reduce((n,a)=>n+a.queuedRequests,0)), capacities.size > 1 ? t.providers.ownCapacity : t.providers.capacity([...capacities][0] ?? config?.maxConcurrentRequestsPerAccount ?? 2)].join(" ")}
            action={
              <div className="flex flex-wrap items-center gap-2">
                {!external && <Switch
                  checked={status?.routing[provider.id] ?? true}
                  disabled={pending !== null}
                  aria-label={t.providers.routeAria(provider.title)}
                  onCheckedChange={(enabled) =>
                    void run(`routing-${provider.id}`, async () => {
                      await rpc.call("routing.set", {
                        provider: provider.id,
                        enabled,
                      });
                    })
                  }
                />}
                <label className="flex items-center gap-1 text-xs">
                  <input type="checkbox" aria-label={t.providers.vpnAria(provider.title)} checked={(config ?? DEFAULT_ACCOUNT_POOL_CONFIG).vpnOnlyProviders.includes(provider.id)} disabled={config === null || pending !== null}
                    onChange={e => void saveRouting({ vpnOnlyProviders: e.target.checked
                      ? [...(config?.vpnOnlyProviders ?? []).filter(value => value !== provider.id), provider.id]
                      : (config?.vpnOnlyProviders ?? []).filter(value => value !== provider.id) })} />{t.providers.vpnOnly}
                </label>
                {external || (managed && loading) ? null : provider.id === "agy" ? <Button size="sm" variant="outline" onClick={() => connectAgy(null)}>
                  <Icon name="Plus" className="size-3.5" />
                  {t.add.button}
                </Button> : <AddAccountMenu
                  prepare={provider.id === "claude" || provider.id === "codex" || provider.id === "grok"}
                  provider={provider.id}
                  onChoose={(choice) => void chooseAdd(provider.id, choice)}
                />}
              </div>
            }
          >
            {provider.id === "codex" && status !== null && !external && <CodexResetMonitorStatus />}
            {managed && nativeError !== null ? <p role="alert" className="py-2.5 text-sm text-destructive-text">{t.providers.loadFailed(nativeError)}</p> : null}
            {managed && <StaleNote since={nativeRead.staleSince} className="pt-2.5" />}
            {managed && nativeAccounts?.pauses?.filter(({until}) => until > now).map(({hostId, until, running, starting}) =>
              <p key={hostId} role="status" className="py-2.5 text-sm [overflow-wrap:anywhere]">
                {t.providers.paused(status?.hosts.find(host => host.hostId === hostId)?.hostName ?? hostId, new Intl.DateTimeFormat(t.locale, { hour: "2-digit", minute: "2-digit", timeZone: POOL_TIME_ZONE }).format(until), running + starting)}</p>)}
            {provider.id === "agy" && leaseNotice && <p role="status" className="py-2.5 text-sm">{leaseNotice.text()}</p>}
            {provider.id === "agy" && stuckPlaces(stuck.filter(lease => !providerAccounts.some(account => ownsLease(account, lease))))}
            {remote && <RemoteCodexForm state={remote} save={input => rpc.call("remoteCodex.set", input)} />}
            {subscribed && <RemoteSubscriptionSummary state={subscribed} />}
            {external || (managed && loading && nativeError !== null) ? null : loading ? (
              <p className="py-2.5 text-sm text-muted-foreground">{p.loading}</p>
            ) : providerAccounts.length === 0 ? (
              <p className="py-2.5 text-sm text-subtle-foreground">
                {t.providers.empty}
              </p>
            ) : (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                modifiers={accountDragModifiers}
                accessibility={dragSpeech}
                onDragEnd={(event) => void reorderAccounts(provider.id, event)}
              >
                <SortableContext
                  items={providerAccounts.map((account) => account.id)}
                  strategy={verticalListSortingStrategy}
                >
                  <div className="divide-y divide-border">
                    {providerAccounts.map((account, index) => (
                      <AccountRow
                        resetBadge={resets[index]}
                        key={account.id}
                        account={account}
                        threshold={threshold}
                        current={account.id === currentId(provider.id)}
                        pending={pending !== null}
                        refreshing={
                          pending === `refresh-${account.id}`
                        }
                        waitingChats={waitingRead.data?.waiting[account.id] ?? 0}
                        quotaCheck={quotaCheck?.accountId === account.id ? quotaCheck : null}
                        reorderDisabled={providerAccounts.length < 2}
                        onAction={(action) =>
                          void accountAction(account, action)
                        }
                        onOpen={() => toggleAccountDetails(account.id)}
                        expanded={expandedAccount === account.id}
                        details={expandedAccount === account.id ? (
                          <AccountCard
                            key={account.id}
                            parts={cardParts(account)}
                            exitSaved={() => setExitSaves(count => count + 1)}
                            onPolicyUnsavedChange={setPolicyUnsaved}
                            loadProjects={() => rpc.call("projects.list", null)}
                            saveAutopilot={async (allowed, expectedAllowed) => {
                              try {
                                const result = await rpc.call("account.setAutopilotAllowed", {accountId:account.id,allowed,expectedAllowed});
                                if (!result.account) throw Error("Account removed");
                              } finally { await refreshAll(); }
                            }}
                            saveModelRules={async (modelRules, expectedModelRules) => {
                              let result;
                              try { result = await rpc.call("account.setModelRules", { accountId: account.id, modelRules, expectedModelRules }); }
                              catch (error) { await refreshAll(); throw error; }
                              if (!result.account) throw new Error("Account removed");
                              await refreshAll();
                            }}
                            saveProjects={async (projects, expectedProjects) => {
                              let result;
                              setError(null);
                              try { result = await rpc.call("account.setProjects", { accountId: account.id, projects, expectedProjects }); }
                              catch (error) { setError(knownUpdateError(error) === null ? null : failure(error)); await refreshAll(); throw error; }
                              if (!result.account) throw new Error("Account removed");
                              await refreshAll();
                            }}
                            saveEmail={async (email,expectedEmail)=>{
                              const result=await rpc.call('account.setEmail',{accountId:account.id,email,expectedEmail});
                              if(!result.account)throw Error('Account removed');await refreshAll();
                            }}
                            savePolicy={async policy => {
                              const result = await rpc.call("account.setPolicy", { accountId: account.id, policy });
                              if (!result.account) throw new Error("Account removed");
                              await refreshAll();
                            }}
                            saveWeekly={async (change, expected) => {
                              try {
                                const result = await rpc.call("account.setWeeklyBudget", { accountId: account.id, expected, change });
                                if (!result.account) throw new Error(t.account.removed);
                              } finally {
                                await refreshAll();
                              }
                            }}
                            account={account}
                            openBrowser={(url) => void openBrowser(account.id, url)}
                            browserPending={pending === `browser-${account.id}`}
                            browserNotice={browserNotice?.accountId === account.id ? browserNotice.text() : null}
                            hosts={status?.hosts ?? []}
                            refreshError={error?.text() ?? (browserError?.accountId === account.id ? browserError.text() : null)}
                            threshold={threshold}
                            current={account.id === currentId(account.provider)}
                            drainHours={
                              config?.reserveDrainHours ??
                              DEFAULT_ACCOUNT_POOL_CONFIG.reserveDrainHours
                            }
                            pending={pending !== null}
                            refreshing={pending === `refresh-${account.id}`}
                            quotaCheck={quotaCheck?.accountId === account.id ? quotaCheck : null}
                            reauthorize={() => account.native ? connectAgy(account.id)
                              : void (account.provider === "codex" ? startCodex(account.id) : account.provider === "grok" ? startGrok(account.id) : startClaude(account.id))}
                            act={(action) => void accountAction(account, action)}
                          />
                        ) : null}
                      />
                    ))}
                  </div>
                </SortableContext>
              </DndContext>
            )}
            {modelsRead.data && OPEN_MODEL_PROVIDERS.includes(provider.id) && <ModelAccessSection provider={provider.id} title={provider.title} view={modelsRead.data}
              actions={modelActions} errorText={errorText} exactTime={exactTime} relative={relative} />}
          </SettingsSection>
          {provider.id === "agy" && <div className="mt-6">{ultra}</div>}
          </div>
        );
      })}
      </StaleAbove.Provider>
      <section ref={routingSection} tabIndex={-1} aria-label={t.routing.title}
        className="scroll-mt-4 rounded-lg border border-border px-4 outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <div className="py-2.5 text-sm font-medium text-foreground">
          {t.routing.title}
        </div>
        <div className="divide-y divide-border border-t border-border">
          <ConfigFieldRow
            compact
            label={t.routing.balance}
            description={t.routing.balanceHelp}
            error={null}
          >
            <Switch
              checked={config?.routingStrategy === "balanced"}
              disabled={config === null || pending !== null}
              aria-label={t.routing.balance}
              onCheckedChange={(enabled) =>
                void saveRouting({
                  routingStrategy: enabled ? "balanced" : "sequential",
                })
              }
            />
          </ConfigFieldRow>
          <ConfigFieldRow
            compact
            label={t.routing.failover}
            description={t.routing.failoverHelp}
            error={null}
          >
            <Switch
              checked={config?.pinnedFailover === true}
              disabled={config === null || pending !== null}
              aria-label={t.routing.failover}
              onCheckedChange={(enabled) => void saveRouting({ pinnedFailover: enabled })}
            />
          </ConfigFieldRow>
          <div className="py-2.5">
            <div className="text-sm text-foreground">{t.routing.windows}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {t.routing.windowsHelp}
            </div>
            {reserveAccounts.length === 0 ? (
              <p className="mt-2 text-xs text-subtle-foreground/75">
                {t.routing.noReserve}
              </p>
            ) : (
              PROVIDERS.flatMap((provider) => {
                const rows = reserveAccounts.filter(
                  (account) => account.provider === provider.id,
                );
                if (rows.length === 0) return [];
                return [
                  <div key={provider.id} className="mt-3 overflow-x-auto">
                    <div className="text-xs font-medium text-foreground">
                      {provider.title}
                    </div>
                    <table
                      className="mt-1 w-full text-left text-xs"
                      aria-label={t.routing.windowsAria(provider.title)}
                    >
                      <thead className="text-subtle-foreground/75">
                        <tr>
                          <th className="py-1 pr-3 font-normal">{t.routing.account}</th>
                          <th className="py-1 pr-3 font-normal">
                            {t.routing.opens}
                          </th>
                          <th className="py-1 pr-3 font-normal">
                            {t.routing.weeklyReset}
                          </th>
                          <th className="py-1 font-normal">{t.routing.ceilingNow}</th>
                        </tr>
                      </thead>
                      <tbody className="tabular-nums">
                        {rows.map((account) => {
                          const reset = weeklyResetAt(account);
                          const opens = account.drainOpensAt;
                          return (
                            <tr
                              key={account.id}
                              className="border-t border-border"
                            >
                              <td className="py-1 pr-3 align-top [overflow-wrap:anywhere]">
                                {accountFullName(account)}
                              </td>
                              <td className="py-1 pr-3 align-top">
                                {opens === null
                                  ? t.routing.resetUnknown
                                  : opens <= Date.now()
                                    ? t.routing.alreadyOpen
                                    : moment(opens)}
                              </td>
                              <td className="py-1 pr-3 align-top">
                                {reset === null ? "—" : moment(reset)}
                              </td>
                              <td className="py-1 align-top">
                                {percent(account.weeklySpending?.ceiling ?? account.capLimit)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>,
                ];
              })
            )}
          </div>
          <ConfigFieldRow
            label={t.routing.drainHours}
            description={t.routing.drainHoursHelp}
            error={null}
          >
            <Input
              type="number"
              min="1"
              max="168"
              step="1"
              aria-label={t.routing.drainHours}
              disabled={config === null || pending !== null}
              value={drainDraft}
              onChange={(event) => {
                setDrainDraft(event.target.value);
                setRoutingError(null);
              }}
              onBlur={() => void saveDrainHours()}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
            />
          </ConfigFieldRow>
          <ConfigFieldRow
            label={t.routing.restDays}
            description={t.routing.restDaysHelp}
            error={routingError?.text() ?? null}
          >
            <div>
              <div className="flex flex-wrap gap-1" aria-label={t.routing.restDays}>
                {t.time.weekdays.map((title, day) => {
                  const off = (config?.restDays ?? []).includes(day);
                  return (
                    <Button
                      key={title}
                      type="button"
                      size="sm"
                      variant={off ? undefined : "outline"}
                      aria-pressed={off}
                      disabled={config === null || pending !== null}
                      onClick={() =>
                        void saveRouting({
                          restDays: off
                            ? (config?.restDays ?? []).filter(
                                (value) => value !== day,
                              )
                            : [...(config?.restDays ?? []), day].sort(
                                (left, right) => left - right,
                              ),
                        })
                      }
                    >
                      {title}
                    </Button>
                  );
                })}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {daysOffSummary(config?.restDays ?? [])}
              </p>
            </div>
          </ConfigFieldRow>
        </div>
      </section>
      {config && <Collapsible className="rounded-lg border border-border px-4">
        <CollapsibleTrigger className="flex w-full items-center gap-2 py-2.5 text-sm font-medium text-foreground">
          <Icon name="ChevronRight" className="size-4 transition-transform [[data-state=open]>&]:rotate-90" />
          {p.weeklyRules}
        </CollapsibleTrigger>
        <CollapsibleContent className="pool-settings space-y-4 border-t border-border pb-4 pt-3">
          <p className="pool-settings-help pb-4">{p.weeklyRulesHelp}</p>
          {(["codex", "claude", "agy"] as const).map(provider => <ProviderWeeklyForm key={provider}
            title={{ codex: "Codex", claude: "Claude", agy: "Antigravity" }[provider]} rule={config.weeklyRules?.[provider]}
            save={async (expected, rule) => {
              try {
                await rpc.call("config.set", { weeklyRuleChange: { provider, expected, rule } });
              } finally {
                await Promise.all([refreshConfig(), refresh()]);
              }
            }} />)}
        </CollapsibleContent>
      </Collapsible>}
      <Collapsible className="rounded-lg border border-border px-4">
        <CollapsibleTrigger className="flex w-full items-center gap-2 py-2.5 text-sm font-medium text-foreground">
          <Icon
            name="ChevronRight"
            className="size-4 transition-transform [[data-state=open]>&]:rotate-90"
          />
          {t.advanced.title}
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="divide-y divide-border border-t border-border">
            <ConfigFieldRow
              label={t.advanced.anthropicUrl}
              description={t.advanced.anthropicUrlHelp}
              error={configErrors.anthropicUpstreamBaseUrl?.text() ?? null}
            >
              <Input
                aria-label={t.advanced.anthropicUrl}
                aria-invalid={
                  configErrors.anthropicUpstreamBaseUrl === null
                    ? undefined
                    : true
                }
                disabled={config === null || pending !== null}
                value={drafts.anthropicUpstreamBaseUrl}
                onChange={(event) =>
                  updateConfigDraft(
                    "anthropicUpstreamBaseUrl",
                    event.target.value,
                  )
                }
                onBlur={() => void saveConfigField("anthropicUpstreamBaseUrl")}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
            </ConfigFieldRow>
            <ConfigFieldRow
              label={t.advanced.codexUrl}
              description={t.advanced.codexUrlHelp}
              error={configErrors.codexUpstreamBaseUrl?.text() ?? null}
            >
              <Input
                aria-label={t.advanced.codexUrl}
                aria-invalid={
                  configErrors.codexUpstreamBaseUrl === null ? undefined : true
                }
                disabled={config === null || pending !== null}
                value={drafts.codexUpstreamBaseUrl}
                onChange={(event) =>
                  updateConfigDraft("codexUpstreamBaseUrl", event.target.value)
                }
                onBlur={() => void saveConfigField("codexUpstreamBaseUrl")}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
            </ConfigFieldRow>
            <ConfigFieldRow label={t.advanced.concurrency}
              description={t.advanced.concurrencyHelp}
              error={configErrors.maxConcurrentRequestsPerAccount?.text() ?? null}>
              <Input type="number" min="1" max="32" step="1" aria-label={t.advanced.concurrency}
                disabled={config === null || pending !== null} value={drafts.maxConcurrentRequestsPerAccount}
                onChange={event => updateConfigDraft("maxConcurrentRequestsPerAccount",event.target.value)}
                onBlur={() => void saveConfigField("maxConcurrentRequestsPerAccount")}
                onKeyDown={event => {if(event.key === "Enter") event.currentTarget.blur();}} />
            </ConfigFieldRow>
            {([
              ["fiveHourSwitchThreshold", t.advanced.fiveHour],
              ["weeklySwitchThreshold", t.advanced.weekly],
              ["switchThreshold", t.advanced.others],
            ] as const).map(([field, label]) => (
              <ConfigFieldRow key={field} label={label}
                description={field === "switchThreshold"
                  ? t.advanced.othersHelp
                  : `${config?.[field] == null ? t.advanced.inherited(thresholdPercent(threshold.switchThreshold)) : t.advanced.own} ${t.advanced.ceilingHelp}`}
                error={configErrors[field]?.text() ?? null}>
                <Input type="number" min="0" max={field === "switchThreshold" ? 1 : 100} step="any" aria-label={label}
                  className={field === "switchThreshold" ? undefined : "min-w-0 max-w-full box-border"}
                  aria-invalid={configErrors[field] === null ? undefined : true}
                  disabled={config === null || pending !== null}
                  placeholder={field === "switchThreshold" ? undefined : thresholdPercent(threshold.switchThreshold)}
                  value={drafts[field]}
                  onChange={event => updateConfigDraft(field, event.target.value)}
                  onBlur={event => {
                    if (event.currentTarget.validity.badInput) {
                      setConfigErrors(current => ({ ...current, [field]: said(() => texts().advanced.number) }));
                      return;
                    }
                    void saveConfigField(field);
                  }}
                  onKeyDown={event => {
                    if (event.key === "Enter") event.currentTarget.blur();
                    if (event.key === "Escape") {
                      event.preventDefault();
                      revertConfigField(field);
                    }
                  }} />
              </ConfigFieldRow>
            ))}
          </div>
        </CollapsibleContent>
      </Collapsible>
      <Collapsible className="rounded-lg border border-border px-4">
        <CollapsibleTrigger className="flex w-full items-center gap-2 py-2.5 text-sm font-medium text-foreground">
          <Icon
            name="ChevronRight"
            className="size-4 transition-transform [[data-state=open]>&]:rotate-90"
          />
          {p.tokens}
        </CollapsibleTrigger>
        <CollapsibleContent className="border-t border-border">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5">
            <p className="text-xs text-muted-foreground">
              {status === null ? p.loading : hubHosts}
            </p>
            <div className="flex flex-wrap gap-2">
              {status?.hosts.map((host) => (
                <Button
                  key={host.hostId}
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void run(`rotate-${host.hostId}`, async () => {
                      await rpc.call("token.rotate", { machine: host.hostId });
                    })
                  }
                >
                  {p.renewToken(host.hostName ?? host.hostId)}
                </Button>
              ))}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
      <AccountJournal load={(query) => rpc.call("journal.list", query)} loadProjects={() => rpc.call("projects.list", null)} accounts={accounts} />
      <PoolSelectedAccounts accounts={PROVIDERS.map(provider => ({
        provider: provider.title, account: currentLabel(provider.id),
      }))} />
      <PoolTechnicalDetails>
        {p.hub} {status?.accepting ? p.accepting : p.notAccepting} ·{" "}
        {p.inFlight(status?.inFlight ?? 0)} · {p.usedBy(hubHosts)}
        {statusRead.staleSince !== null ? p.staleData : null}
        {status?.vpn?.blockedProviders.length ? p.guardBlocked : null}
      </PoolTechnicalDetails>
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          // While chats move, closing would hide which of them stayed.
          if (!open && !(dialog?.kind === "native-disable" && pending !== null)) closeDialog();
        }}
      >
        {dialog?.kind === "priority" && selectedAccount !== null ? (
          <DialogFrame
            title={`${d.priority} · ${accountFullName(selectedAccount)}`}
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDialog}>
                  {t.common.cancel}
                </Button>
                <Button
                  disabled={
                    !Number.isInteger(Number(priority)) || pending !== null
                  }
                  onClick={() =>
                    void run(`priority-${selectedAccount.id}`, async () => {
                      const change = { accountId: selectedAccount.id, priority: Number(priority) };
                      await rpc.call("account.setPriority", change);
                      setDialog(null);
                    })
                  }
                >
                  {t.common.save}
                </Button>
              </>
            }
          >
            {error === null ? null : <p role="alert" className="text-sm text-destructive-text">{error.text()}</p>}
            <p className="text-sm text-muted-foreground">
              {d.priorityHelp}
            </p>
            <Input
              type="number"
              aria-label={d.priorityAria}
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
            />
          </DialogFrame>
        ) : null}
        {dialog?.kind === "role" && selectedAccount !== null ? (
          <DialogFrame
            title={`${d.role} · ${accountFullName(selectedAccount)}`}
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDialog}>
                  {t.common.cancel}
                </Button>
                <Button
                  disabled={pending !== null}
                  onClick={() =>
                    void run(`role-${selectedAccount.id}`, async () => {
                      const change = { accountId: selectedAccount.id, role: roleDraft };
                      await rpc.call("account.setRole", change);
                      setDialog(null);
                    })
                  }
                >
                  {t.common.save}
                </Button>
              </>
            }
          >
            {error === null ? null : <p role="alert" className="text-sm text-destructive-text">{error.text()}</p>}
            <p className="text-sm text-muted-foreground">
              {d.roleHelp}
            </p>
            <div className="flex gap-2">
              {(["primary", "reserve"] as const).map((role) => (
                <Button
                  key={role}
                  variant={roleDraft === role ? undefined : "outline"}
                  aria-pressed={roleDraft === role}
                  onClick={() => setRoleDraft(role)}
                >
                  {role === "primary" ? t.common.primary : t.common.reserve}
                </Button>
              ))}
            </div>
          </DialogFrame>
        ) : null}
        {dialog?.kind === "cap" && selectedAccount !== null ? (
          <DialogFrame
            title={`${d.cap} · ${accountFullName(selectedAccount)}`}
            footer={
              <>
                <Button
                  variant="outline"
                  disabled={pending !== null || selectedAccount.cap === null}
                  onClick={() =>
                    void run(`cap-${selectedAccount.id}`, async () => {
                      const change = { accountId: selectedAccount.id, cap: null };
                      await rpc.call("account.setCap", change);
                      setDialog(null);
                    })
                  }
                >
                  {d.capRemove}
                </Button>
                <span className="flex-1" />
                {/* On a phone the two go to the next line together. */}
                <span className="flex gap-2">
                  <Button variant="outline" onClick={closeDialog}>
                    {t.common.cancel}
                  </Button>
                  <Button
                    disabled={
                      pending !== null ||
                      capDraft.early.trim() === "" ||
                      capDraft.late.trim() === "" ||
                      !Number.isFinite(Number(capDraft.early)) ||
                      !Number.isFinite(Number(capDraft.late))
                    }
                    onClick={() =>
                      void run(`cap-${selectedAccount.id}`, async () => {
                        const change = { accountId: selectedAccount.id, cap: {
                          early: Number(capDraft.early) / 100,
                          late: Number(capDraft.late) / 100,
                        } };
                        await rpc.call("account.setCap", change);
                        setDialog(null);
                      })
                    }
                  >
                    {t.common.save}
                  </Button>
                </span>
              </>
            }
          >
            {error === null ? null : <p role="alert" className="text-sm text-destructive-text">{error.text()}</p>}
            <p className="text-sm text-muted-foreground">
              {d.capHelp}
              {selectedAccount.cap === null &&
              selectedAccount.role === "reserve"
                ? d.capReserve
                : ""}
              {selectedAccount.capsBothWindows ? d.capBoth : ""}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1.5 text-sm">{d.capEarlyAria}<Input
                type="number"
                min="0"
                max="100"
                step="any"
                value={capDraft.early}
                onChange={(event) =>
                  setCapDraft((current) => ({
                    ...current,
                    early: event.target.value,
                  }))
                }
              /></label>
              <label className="grid gap-1.5 text-sm">{d.capLateAria}<Input
                type="number"
                min="0"
                max="100"
                step="any"
                value={capDraft.late}
                onChange={(event) =>
                  setCapDraft((current) => ({
                    ...current,
                    late: event.target.value,
                  }))
                }
              /></label>
            </div>
          </DialogFrame>
        ) : null}
        {dialog?.kind==='draft-account'?<DialogFrame title={d.draft(PROVIDERS.find(entry=>entry.id===dialog.provider)?.title ?? dialog.provider)} footer={<Button disabled={pending!==null||!draftEmail.trim()} onClick={()=>void run('add-draft',async()=>{
          const added=await rpc.call('account.add',{provider:dialog.provider,source:{kind:'draft',email:draftEmail.trim()},label:draftLabel.trim()||draftEmail.trim(),priority:100});
          setExpandedAccount(added.id);
          setDialog(null);
        })}>{d.draftCreate}</Button>}>
          <AccountDraftForm email={draftEmail} label={draftLabel} onEmail={setDraftEmail} onLabel={setDraftLabel}/>
          {error?<p role="alert" className="text-sm text-destructive-text">{error.text()}</p>:null}
        </DialogFrame>:null}
        {dialog?.kind === "api-key" ? (
          <DialogFrame
            title={dialog.provider === "claude" ? d.anthropicKey : (dialog.provider === "devin" ? d.addPat : d.addKey)(PROVIDERS.find((entry) => entry.id === dialog.provider)?.title ?? dialog.provider)}
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDialog}>
                  {t.common.cancel}
                </Button>
                <Button
                  disabled={apiKey.trim().length === 0 || pending !== null}
                  onClick={() =>
                    void run("api-key", async () => {
                      await rpc.call("account.add", {
                        provider: dialog.provider,
                        source: { kind: "api-key", apiKey: apiKey.trim() },
                        label: null,
                        priority: 100,
                      });
                      setApiKey("");
                      setDialog(null);
                    })
                  }
                >
                  {d.keyAdd}
                </Button>
              </>
            }
          >
            {error === null ? null : <p role="alert" className="text-sm text-destructive-text">{error.text()}</p>}
            <p className="text-sm text-muted-foreground">
              {dialog.provider === "claude" ? d.keyPaid : null}
              {d.keyHelp}
            </p>
            <Input
              type="password"
              autoComplete="off"
              aria-label={dialog.provider === "devin" ? "Devin PAT" : d.keyAria(dialog.provider === "claude" ? "Anthropic" : PROVIDERS.find((entry) => entry.id === dialog.provider)?.title ?? dialog.provider)}
              placeholder={dialog.provider === "claude" ? "sk-ant-…" : dialog.provider === "devin" ? "cog_…" : undefined}
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </DialogFrame>
        ) : null}
        {dialog?.kind === "native-disable" && selectedAccount !== null ? <NativeDisableAccount name={accountFullName(selectedAccount)} accountId={selectedAccount.id}
          chats={dialog.chats} enabled={selectedAccount.enabled} busy={pending !== null} error={error?.text() ?? null} close={closeDialog}
          move={input => rpc.call("native.moveThread", input)} retry={() => void accountAction(selectedAccount, "toggle")}
          disable={then => run(`toggle-${selectedAccount.id}`, async () => {
            await rpc.call("account.disable", { id: selectedAccount.id });
            await then?.();
            void waitingRead.refresh();
          })} /> : null}
        {dialog?.kind === "remove" && selectedAccount !== null ? (
          <DialogFrame
            title={d.remove(accountFullName(selectedAccount))}
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDialog}>
                  {t.common.cancel}
                </Button>
                <Button
                  variant="destructive"
                  disabled={pending !== null}
                  onClick={() =>
                    void run(`remove-${selectedAccount.id}`, async () => {
                      await rpc.call("account.remove", {
                        id: selectedAccount.id,
                      });
                      setDialog(null);
                    })
                  }
                >
                  {t.account.remove}
                </Button>
              </>
            }
          >
            {error === null ? null : <p role="alert" className="text-sm text-destructive-text">{error.text()}</p>}
            {/* Pooler has no secret of an Antigravity account: its sign-in is on the machines. */}
            <p className="text-sm text-muted-foreground">
              {selectedAccount.provider === "agy" ? t.agyConnection.removeHelp : d.removeHelp}
            </p>
          </DialogFrame>
        ) : null}
        {dialog?.kind === "agy-connect" && !agyShared ? <DialogFrame title={t.agyConnection.title} footer={<Button variant="outline" onClick={closeDialog}>{t.common.close}</Button>}>
          {agyRead.error === null ? <p role="status" className="text-sm">{t.agyConnection.reading}</p>
            : <p role="alert" className="text-sm text-destructive-text">{t.agyConnection.unread(errorText(agyRead.error))}</p>}
        </DialogFrame> : null}
        {dialog?.kind === "agy-connect" && agyShared ? <AgyConnectDialog {...agyShared} accountId={dialog.accountId} signIn={dialog.signIn} close={closeDialog}
          nameAccount={id => accounts.flatMap(account => account.id === id ? accountFullName(account) : [])[0] ?? id}
          link={url => <AuthorizationUrlRow name="Antigravity" url={url} openUrl={target => navigate.openUrl(target)} />} /> : null}
        {dialog?.kind === "claude-login" ? (
          <LoginDialog
            provider="claude"
            firstSignIn={firstSignIn}
            grokStep={null}
            reauthorizing={reauthorizeAccountId === null ? null : status?.accounts.find(account => account.id === reauthorizeAccountId)?.email ?? t.login.thisAccount}
            loginStep={loginStep}
            codexStep={null}
            loginDone={loginDone}
            pending={pending !== null}
            pastedCode={pastedCode}
            countdown={0}
            error={error?.text() ?? (browserError?.accountId === reauthorizeAccountId ? browserError.text() : null)}
            close={closeDialog}
            openUrl={url=>{if(reauthorizeAccountId!==null){void openBrowser(reauthorizeAccountId,url);return true;}return navigate.openUrl(url);}}
            openAccountUrl={reauthorizeAccountId === null ? undefined : url => void openBrowser(reauthorizeAccountId, url)}
            browserNotice={browserNotice?.accountId === reauthorizeAccountId ? browserNotice.text() : null}
            setPastedCode={setPastedCode}
            complete={() =>
              void run("complete-claude", async () => {
                if (loginStep === null) return;
                const added = await rpc.call("login.complete", {
                  sessionId: loginStep.sessionId,
                  pasted: pastedCode,
                });
                setLoginDone(added.label);
                setLoginStep(null);
              })
            }
            restart={() => void startClaude(reauthorizeAccountId??undefined)}
          />
        ) : null}
        {dialog?.kind === "codex-login" ? (
          <LoginDialog
            provider="codex"
            firstSignIn={firstSignIn}
            loginStep={null}
            reauthorizing={reauthorizeAccountId === null ? null : (() => { const target = status?.accounts.find(account => account.id === reauthorizeAccountId); return (firstSignIn ? target?.email : null) ?? target?.label ?? t.login.thisAccount; })()}
            codexStep={codexStep}
            grokStep={null}
            loginDone={loginDone}
            pending={pending !== null}
            pastedCode=""
            countdown={countdown}
            error={error?.text() ?? (browserError?.accountId === reauthorizeAccountId ? browserError.text() : null)}
            close={closeDialog}
            openUrl={url => {
              if (reauthorizeAccountId === null) return navigate.openUrl(url);
              void openBrowser(reauthorizeAccountId, url);
              return true;
            }}
            openAccountUrl={reauthorizeAccountId === null ? undefined : url => void openBrowser(reauthorizeAccountId, url)}
            browserNotice={browserNotice?.accountId === reauthorizeAccountId ? browserNotice.text() : null}
            setPastedCode={() => {}}
            complete={() => {}}
            restart={() => void startCodex(reauthorizeAccountId ?? undefined)}
          />
        ) : null}
        {dialog?.kind === "grok-login" ? (
          <LoginDialog
            provider="grok"
            firstSignIn={firstSignIn}
            reauthorizing={reauthorizeAccountId === null ? null : status?.accounts.find(account => account.id === reauthorizeAccountId)?.email ?? t.login.thisAccount}
            loginStep={null}
            codexStep={null}
            grokStep={grokStep}
            loginDone={loginDone}
            pending={pending !== null}
            pastedCode=""
            countdown={countdown}
            error={error?.text() ?? (browserError?.accountId === reauthorizeAccountId ? browserError.text() : null)}
            close={closeDialog}
            openUrl={url => {
              if (reauthorizeAccountId === null) return navigate.openUrl(url);
              void openBrowser(reauthorizeAccountId, url);
              return true;
            }}
            openAccountUrl={reauthorizeAccountId === null ? undefined : url => void openBrowser(reauthorizeAccountId, url)}
            browserNotice={browserNotice?.accountId === reauthorizeAccountId ? browserNotice.text() : null}
            setPastedCode={() => {}}
            complete={() => {}}
            restart={() => void startGrok(reauthorizeAccountId ?? undefined)}
          />
        ) : null}
      </Dialog>
      <AccountSettingsStyle />
    </div>
  );
}

/** The pool's switch thresholds do not apply where the server states the limits itself. */
const NO_COMMON_CEILING = { fiveHour: 1, weekly: 1 };

function capSummary(account: PoolAccount): string | null {
  const curve = capCurve(account);
  if (curve === null) return null;
  const q = texts().quota;
  if (account.drainOnce) return q.liftedForNow;
  return `${percent(curve.early)} → ${percent(curve.late)}${
    account.capLimit === null ? "" : q.now(percent(account.capLimit))
  }`;
}

/** Every scale of one account, with the ceiling it is held to. */
function AccountQuotas({ account, threshold }: { account: PoolAccount; threshold: PoolThresholdConfig }) {
  const { quota: q, time } = useCopy();
  const limits = dashboardThresholds(account, threshold);
  const weeklySkipAt = weeklyCeiling(account, limits);
  const shared = (
    utilization: number | null,
    resetAt: number | null,
    status: string | null,
  ): FamilyQuota => ({
    utilization,
    resetAt,
    status,
    observedAt: account.observedAt ?? 0,
    source: "header",
  });
  const scoped = usesScopedQuota(account);
  const slots = scoped ? scopedQuotaSlots(account, threshold) : quotaSlots(account, threshold);
  const collection = quotaCollectionState(account, slots);
  return collection !== null ? <QuotaEmpty state={collection} failure={account.quotaFailure} /> : scoped ? (
          <div className="flex flex-wrap gap-2">
            {slots.map(slot => <QuotaValue key={slot.key} slot={slot} refreshing={false} />)}
          </div>
        ) : account.quotaGroups ? <>{account.quotaGroups.flatMap(group => group.scales.map(({ window, utilization, resetAt, limit }) => (
          <QuotaDetail key={`${group.key}:${window}`} label={`${group.name} · ${(window === "fiveHour" ? time.hours(5) : time.days(7)).replace(" ", "\u00a0")}`}
            quota={shared(utilization, resetAt, null)} threshold={limit} stale={account.quotaStale?.[window]} notStarted={resetAt === null} />
        )))}</> : <>
          {account.limitWindows.map(window => (
            <QuotaDetail
              key={window.slot}
              label={windowLongLabel(window, account.provider)}
              quota={window}
              threshold={thresholdFor(limits, window.windowMinutes)}
              skipAt={window.windowMinutes === 10080 ? weeklySkipAt
                : (window.windowMinutes ?? 0) >= 1_440 && account.capLimit !== null ? Math.min(limits.other, account.capLimit) : undefined}
            />
          ))}
          {!(account.provider === "kimi" && account.limitWindows.length > 0) &&
            !account.limitWindows.some(window => window.windowMinutes === 300 || (window.windowMinutes === null && account.provider === "codex" && window.slot === "primary")) &&
            (account.fiveHourUtilization !== null || account.fiveHourResetAt !== null || account.fiveHourStatus !== null) &&
            <QuotaDetail label={time.hours(5)} quota={shared(account.fiveHourUtilization, account.fiveHourResetAt, account.fiveHourStatus)} threshold={limits.fiveHour} stale={account.quotaStale?.fiveHour} />}
          {!account.limitWindows.some(window => window.windowMinutes === 10080 || (window.windowMinutes === null && account.provider === "codex" && window.slot === "secondary")) &&
            (account.sevenDayUtilization !== null || account.sevenDayResetAt !== null || account.sevenDayStatus !== null) &&
            <QuotaDetail label={account.provider === "cursor" ? q.cycle : time.days(7)} quota={shared(account.sevenDayUtilization, account.sevenDayResetAt, account.sevenDayStatus)} threshold={weeklySkipAt} stale={account.quotaStale?.weekly} />}
          {modelFamilySchema.options.map(family => {
            const quota = account.familyWeekly[family];
            return quota && <QuotaDetail key={family} label={q.families[family]} quota={quota} threshold={limits.familyWeekly ?? limits.weekly} />;
          })}
        </>;
}

function AccountCard({
  account,
  parts,
  exitSaved,
  openBrowser,
  browserPending,
  browserNotice,
  saveEmail,
  savePolicy,
  saveWeekly,
  saveProjects,
  saveModelRules,
  saveAutopilot,
  loadProjects,
  onPolicyUnsavedChange,
  hosts,
  refreshError,
  threshold,
  current,
  drainHours,
  act,
  pending,
  refreshing,
  quotaCheck,
  reauthorize,
}: {
  account: PoolAccount;
  parts: AccountCardParts;
  exitSaved: () => void;
  openBrowser: (url?: string) => void;
  browserPending: boolean;
  browserNotice: string | null;
  saveEmail:(email:string|null,expectedEmail:string|null)=>Promise<void>;
  saveAutopilot: (allowed:boolean, expectedAllowed:boolean) => Promise<void>;
  saveProjects: (projects: AccountProjects, expectedProjects: AccountProjects | null) => Promise<void>;
  saveModelRules: (rules: ModelRules, expected: ModelRules | null) => Promise<void>;
  loadProjects: () => Promise<Array<{ id: string; name: string }>>;
  savePolicy: (policy: AccountPolicy) => Promise<void>;
  saveWeekly: (change: WeeklyBudgetChange["change"], expected: WeeklyBudgetChange["expected"]) => Promise<void>;
  onPolicyUnsavedChange: (unsaved: boolean) => void;
  hosts: PoolStatus["hosts"];
  refreshError: string | null;
  threshold: PoolThresholdConfig;
  current: boolean;
  drainHours: number;
  act: (action: "toggle" | "refresh" | "remove" | "drain" | "lend" | "role" | "priority" | "cap") => void;
  pending: boolean;
  refreshing: boolean;
  quotaCheck: QuotaCheck | null;
  reauthorize: () => void;
}) {
  const t = useCopy(), c = t.card, a = t.account;
  const [autopilotPending, setAutopilotPending] = useState(false);
  const [autopilotError, setAutopilotError] = useState(false);
  const [browserUrl, setBrowserUrl] = useState("");
  const [showBrowserUrl, setShowBrowserUrl] = useState(false);
  const [emailUnsaved,setEmailUnsaved]=useState(false);
  const [projectsUnsaved, setProjectsUnsaved] = useState(false);
  const [rulesUnsaved, setRulesUnsaved] = useState(false);
  const [quotaUnsaved, setQuotaUnsaved] = useState(false);
  useEffect(() => { onPolicyUnsavedChange(projectsUnsaved || rulesUnsaved || quotaUnsaved || emailUnsaved); }, [projectsUnsaved, rulesUnsaved, quotaUnsaved,emailUnsaved, onPolicyUnsavedChange]);
  const inheritedDrainHours = drainHours;
  drainHours = reserveHours(account, drainHours);
  const cap = capSummary(account);
  const noQuota = quotaCollectionState(account, usesScopedQuota(account) ? scopedQuotaSlots(account, threshold) : quotaSlots(account, threshold)) !== null;
  const providerId = parts.accountId ??
    (account.provider === "claude"
      ? account.accountUuid
      : account.codexAccountId);
  const role = account.role === "reserve" ? t.common.reserve : t.common.primary;
  const lent = drainsAllProjects(account);
  const projectAccess = lent ? a.allProjectsForNow : account.projects?.onlySelected ? c.onlySelected : c.allProjects;
  const storedError = account.error && accountErrorText(account.error);
  // A check that fails for the stored reason would only repeat it.
  const refreshText = refreshError === null ? null : knownAccountError(refreshError) ?? refreshError;
  const checked = quotaCheck && !refreshing ? quotaCheckText(account, quotaCheck, { shownAbove: storedError }) : null;
  const status = statusPresentation(account, threshold);
  return (
    <section id={`pool-account-${account.id}`} aria-label={accountFullName(account)} className="pool-settings pool-account-card mb-3 space-y-3">
      {storedError && <p role="alert" className="text-sm text-destructive-text">{storedError}</p>}
      {[account.notice, checked?.failed ? undefined : account.quotaReason].map(text => text && <p key={text} role="alert" className="text-sm text-destructive-text">{serverText(t, text)}</p>)}
      {refreshText !== null && refreshText !== storedError ? <p role="alert" className="text-sm text-destructive-text">{refreshText}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <SettingsBadge>{tier(account)}</SettingsBadge>
        <SettingsBadge>{status.badge ?? status.label}</SettingsBadge>
        <SettingsBadge>{role}</SettingsBadge>
        {current && <SettingsBadge>{a.current}</SettingsBadge>}
        {lent && <SettingsBadge>{a.allProjectsForNow}</SettingsBadge>}
      </div>
      {account.closedChats && <p role="status" className={cn("text-sm", account.closedChats.lasting > 0 ? "text-warning-text" : "text-muted-foreground")}>{closedChatsText(account.closedChats)}</p>}
      {parts.waitingChats}
      <TeamKeysNotice account={account} threshold={threshold} />
      <div className="space-y-3">
        <AccountQuotas account={account} threshold={threshold} />
      </div>
      <CodexDay day={account.codexDay} />
      <WeeklyBudgetForm account={account} cap={account.weeklyBudget || account.weeklySpending?.inherited ? null : cap} noQuota={noQuota} save={saveWeekly} deadline={timestamp => t.time.zoned(moment(timestamp))} />
      <details>
        <summary>{c.access} <span>{role} · {projectAccess}</span></summary>
        <div className="space-y-3 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="basis-full sm:basis-auto">{c.rolePriority(role, account.priority)}</span>
            <Button size="sm" variant="outline" disabled={pending || projectsUnsaved || rulesUnsaved || quotaUnsaved || emailUnsaved} onClick={() => act("role")}>{c.changeRole}</Button>
            <Button size="sm" variant="outline" disabled={pending || projectsUnsaved || rulesUnsaved || quotaUnsaved || emailUnsaved} onClick={() => act("priority")}>{c.changePriority}</Button>
          </div>
          {account.role === "reserve" && !account.drainOnce ? (
            <p className="text-sm text-muted-foreground">
              {c.reserveHelp(drainHours)}
            </p>
          ) : null}
          <section className="pool-settings-section">
            <label className="pool-settings-toggle">
              <input type="checkbox" checked={account.autopilotAllowed} disabled={pending || autopilotPending}
                onChange={async event => {
                  const allowed = event.target.checked;
                  setAutopilotPending(true); setAutopilotError(false);
                  try { await saveAutopilot(allowed, account.autopilotAllowed); }
                  catch { setAutopilotError(true); }
                  finally { setAutopilotPending(false); }
                }} />
              {c.autopilot}
            </label>
            <p className="pool-settings-help">{c.autopilotHelp}</p>
            {autopilotError && <p role="alert">{c.autopilotError}</p>}
          </section>
          <AccountEgressForm key={account.id} accountId={account.id} provider={account.provider} unavailable={exitUnavailable(account) && parts.connection?.exit ? a.exitFixed(parts.connection.exit) : exitUnavailable(account)} scope={account.exitScope} hosts={hosts} saved={exitSaved} />
          <section className="pool-settings-section">
            <label className="pool-settings-field pool-settings-inline pool-settings-number"><span>{c.concurrency}</span>
              {parts.capacity ?? <><output aria-label={c.concurrency}>{c.concurrencyShared(account.concurrencyLimit)}</output>
                <span className="pool-settings-help">{c.concurrencyHelp}</span></>}
            </label>
          </section>
          {modelRulesApply(account.provider) && <AccountModelRulesForm account={account} save={saveModelRules} onUnsavedChange={setRulesUnsaved} />}
          <AccountProjectsForm account={account} loadProjects={loadProjects} save={saveProjects} onUnsavedChange={setProjectsUnsaved} />
          <AccountPolicyForm account={account} thresholds={account.limits ? NO_COMMON_CEILING : poolThresholds(threshold, account.provider)} drainHours={inheritedDrainHours} save={savePolicy} onUnsavedChange={setQuotaUnsaved} />
          <section className="pool-settings-section">
          <label className="pool-settings-toggle">
            <input type="checkbox" checked={account.drainOnce === true} disabled={pending}
              onChange={() => act("drain")} />
            {c.drain}
          </label>
          <p className="pool-settings-help">
            {c.drainHelp}
          </p>
          {account.drainOnce === true && (
            <div className="ml-6 grid gap-2 border-l-2 border-warning pl-3">
              <label className="pool-settings-toggle">
                <input type="checkbox" checked={account.drainAllProjects === true} disabled={pending}
                  onChange={() => act("lend")} />
                {c.lend}
              </label>
              <p className="pool-settings-help">
                {c.lendHelp}
              </p>
            </div>
          )}
          </section>
        </div>
      </details>
      {parts.connection && <AgyMachinesBlock {...parts.connection} />}
      <details open={account.draft || account.awaitsSignIn ? true : undefined}>
        <summary>{c.actions}</summary>
        <div className="space-y-3 pb-3">
          <div className="pool-settings-footer">
          <Button size="sm" variant="outline" aria-busy={refreshing} disabled={pending || !!account.draft} onClick={() => act("refresh")}>
            {refreshing ? a.refreshing : a.refresh}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" aria-label={c.otherActions}>
                {c.more} <Icon name="MoreHorizontal" className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={pending || !!account.draft} onSelect={() => act("toggle")}>
                {account.enabled ? a.disable : a.enable}
              </DropdownMenuItem>
              {canSignInAgain(account) && (
                <DropdownMenuItem disabled={pending || projectsUnsaved || quotaUnsaved || emailUnsaved} onSelect={reauthorize}>
                  {account.draft || account.awaitsSignIn ? c.signIn : c.signInAgain}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={pending} className="text-destructive-text" onSelect={() => act("remove")}>
                {a.remove}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {account.draft || account.awaitsSignIn ? <Button size="sm" disabled={pending || projectsUnsaved || rulesUnsaved || quotaUnsaved || emailUnsaved} onClick={reauthorize}>{c.signIn}</Button>:null}
          </div>
          {checked && <p role="status" className={cn("text-sm [overflow-wrap:anywhere]", checked.failed ? "text-destructive-text" : "text-muted-foreground")}>{checked.text}</p>}
          <section className="pool-browser-section">
            <div className="pool-browser-actions">
              <Button size="sm" variant="outline" disabled={pending || !!browserUnavailable(account)} onClick={() => openBrowser()}>
                <Icon name="ExternalLink" className="size-4" />
                {browserPending && !showBrowserUrl ? c.opening : a.openBrowser}
              </Button>
              <button type="button" className="pool-settings-link" aria-expanded={showBrowserUrl} aria-controls="pool-browser-link" onClick={() => setShowBrowserUrl(value => !value)} disabled={browserPending || !!browserUnavailable(account)}>
                {showBrowserUrl ? c.hideLink : c.otherLink}
              </button>
            </div>
            <p className="pool-settings-help">{browserUnavailable(account) ?? c.browserHelp}</p>
            {showBrowserUrl && <div id="pool-browser-link" className="pool-browser-link">
              <label className="pool-settings-field" htmlFor="pool-browser-url">
                {c.link}
                <Input id="pool-browser-url" className="pool-settings-control" type="url" autoComplete="off" placeholder="https://…" value={browserUrl} onChange={event => setBrowserUrl(event.target.value)} disabled={browserPending} />
              </label>
              <Button size="sm" variant="outline" disabled={pending || !browserUrl.trim()} onClick={() => openBrowser(browserUrl)}>
                {browserPending ? c.opening : c.openLink}
              </Button>
            </div>}
            {browserNotice === null ? null : <p role="status" className="pool-settings-help">{browserNotice}</p>}
          </section>
          {(account.kind === "api-key" || account.manualEmail) && <AccountEmailForm email={account.email} save={saveEmail} onUnsavedChange={setEmailUnsaved} />}
        </div>
      </details>
      <AccountSpecifics provider={PROVIDERS.find(({ id }) => id === account.provider)!.title} items={[...savedResets(account), ...parts.specifics ?? []]} open={!!account.stuckSessions} />
      <details>
        <summary>{c.diagnostics}</summary>
        <dl className="grid grid-cols-[minmax(0,7rem)_1fr] gap-x-3 gap-y-2 pb-3 text-sm">
        {!account.email?.includes("@") ? null : (
          <>
            <dt className="text-muted-foreground">{c.email}</dt>
            <dd className="break-all">{account.email}</dd>
          </>
        )}
        <dt className="text-muted-foreground">{c.kind}</dt>
        <dd>
          {account.kind === "oauth"
            ? `OAuth · ${account.provider === "claude" ? "claude.ai" : account.provider === "agy" ? "Google" : account.provider === "grok" ? "xAI" : "ChatGPT"}`
            : a.apiKey}
        </dd>
        <dt className="text-muted-foreground">{c.priority}</dt>
        <dd>{account.priority}</dd>
        <dt className="text-muted-foreground">{c.requests}</dt>
        <dd>{account.unavailable?.includes("requests") ? notAvailable("requests")
          : c.requestCount(account.successfulRequests.toLocaleString(t.locale))}</dd>
        <dt className="text-muted-foreground">{c.used}</dt>
        <dd>
          {account.lastUsedAt === null
            ? t.time.never
            : `${relative(account.lastUsedAt)}${account.lastUsedHostName === null ? "" : ` · ${account.lastUsedHostName}`}`}
        </dd>
        <dt className="text-muted-foreground">{c.quotaAt}</dt>
        <dd>
          {account.observedAt === null
            ? t.time.never
            : relative(account.observedAt)}
        </dd>
        {providerId === null || providerId === undefined ? null : (
          <>
            <dt className="text-muted-foreground">{c.accountId}</dt>
            <dd className="font-mono text-xs">{`${providerId.slice(0, 4)}…${providerId.slice(-4)}`}</dd>
          </>
        )}
        </dl>
      </details>
    </section>
  );
}

/** Manual resets of the limit: only Claude and Codex have them. */
function savedResets(account: AccountSummary): AccountSpecific[] {
  if (account.provider !== "codex" && account.provider !== "claude") return [];
  const r = texts().savedResets;
  return [{ title: r.title, ...(account.resetCredits ? { hint: String(account.resetCredits.availableCount) } : {}), content: <div className="space-y-2 text-sm">
    {account.resetCredits === null ? (
      <div className="text-muted-foreground">{r.unavailable}</div>
    ) : (
      <>
        <div>{r.count(account.resetCredits.availableCount, relative(account.resetCredits.observedAt))}</div>
        {account.resetCredits.credits === null ? (
          <div className="text-muted-foreground">{r.noDates}</div>
        ) : account.resetCredits.credits.map((credit, index) => (
          <div key={index} className="text-muted-foreground">
            <div>{credit.title ?? r.full}{credit.remaining === undefined ? "" : r.remaining(credit.remaining)}</div>
            <div>{savedResetDeadline(credit.expiresAt)}</div>
            {credit.limitTypes?.length ? <div>{r.renews(credit.limitTypes.map(resetLimitLabel).join(", "))}</div> : null}
            {credit.usableNow === false ? <div>{credit.requiresLimit ? r.needsLimit : r.notNow}</div> : null}
          </div>
        ))}
      </>
    )}
  </div> }];
}

function LoginDialog({
  provider,
  reauthorizing = null,
  firstSignIn = false,
  loginStep,
  codexStep,
  grokStep,
  loginDone,
  pending,
  pastedCode,
  countdown,
  error,
  close,
  openUrl,
  openAccountUrl,
  browserNotice = null,
  setPastedCode,
  complete,
  restart,
}: {
  provider: PoolProvider;
  reauthorizing?: string | null;
  firstSignIn?: boolean;
  loginStep: OAuthLoginStart | null;
  codexStep: CodexDeviceLoginStart | null;
  grokStep: GrokDeviceLoginStart | null;
  loginDone: string | null;
  pending: boolean;
  pastedCode: string;
  countdown: number;
  error: string | null;
  close: () => void;
  openUrl: (url: string) => boolean;
  openAccountUrl?: (url: string) => void;
  browserNotice?: string | null;
  setPastedCode: (value: string) => void;
  complete: () => void;
  restart: () => void;
}) {
  const t = useCopy().login;
  const name = provider === "claude" ? "Claude" : provider === "grok" ? "Grok" : "Codex";
  const url =
    provider === "claude"
      ? loginStep?.authorizeUrl
      : provider === "grok"
        ? grokStep?.verificationUri
        : codexStep?.verificationUri;
  const deviceStep = provider === "grok" ? grokStep : codexStep;
  return (
    <DialogFrame
      title={reauthorizing === null || firstSignIn ? t.title(name) : t.againTitle(name)}
      className="sm:max-w-xl"
      footer={
        loginDone !== null ? (
          <>
            <span className="flex-1" />
            {reauthorizing === null ? <Button variant="outline" onClick={restart}>{t.addMore}</Button> : null}
            <Button onClick={close}>{t.done}</Button>
          </>
        ) : provider === "claude" ? (
          <>
            <span className="flex-1" />
            <Button
              disabled={
                loginStep === null || pastedCode.trim().length === 0 || pending
              }
              onClick={complete}
            >
              {t.finish}
            </Button>
          </>
        ) : null
      }
    >
      <StepIndicator step={loginDone === null ? 2 : 3} />
      {loginDone !== null ? (
        <div>
          <h3 className="text-base font-semibold">{reauthorizing === null ? t.connected : firstSignIn ? t.signedIn : t.renewed} {loginDone}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {reauthorizing === null ? t.connectedHelp(name) : firstSignIn ? t.signedInHelp : t.renewedHelp}
          </p>
        </div>
      ) : url === undefined ? (
        error !== null ? (
          <div className="space-y-3">
            <p className="text-sm text-destructive-text">{error}</p>
            <Button variant="outline" onClick={restart}>
              {t.again}
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t.starting}</p>
        )
      ) : (
        <>
          {error === null ? null : <div className="space-y-2">
            <p role="alert" className="text-sm text-destructive-text">{error}</p>
            <Button variant="outline" disabled={pending} onClick={restart}>{t.again}</Button>
          </div>}
          <p className="text-sm text-muted-foreground">
            {provider === "claude"
              ? t.claudeSteps
              : provider === "grok"
                ? t.grokSteps
                : t.codexSteps}
          </p>
          {reauthorizing === null ? null : <p className="text-sm text-muted-foreground">{t.exactly(reauthorizing)}</p>}
          {deviceStep === null ? null : (
            <UserCodeBlock userCode={deviceStep.userCode} />
          )}
          <AuthorizationUrlRow name={name} url={url} openUrl={openUrl} />
          {openAccountUrl === undefined ? null : <div className="space-y-1">
            <Button variant="outline" disabled={pending} onClick={() => openAccountUrl(url)}>{t.openProfile}</Button>
            <p className="text-sm text-muted-foreground">{t.openProfileHelp}</p>
            {browserNotice === null ? null : <p role="status" className="text-sm text-muted-foreground">{browserNotice}</p>}
          </div>}
          {provider === "claude" ? (
            <Input
              aria-label={t.claudeCodeAria}
              placeholder={t.claudeCodePlaceholder}
              value={pastedCode}
              onChange={(event) => setPastedCode(event.target.value)}
            />
          ) : (
            <p className="text-center text-sm text-muted-foreground">
              {t.waiting(`${Math.floor(countdown / 60)}:${String(countdown % 60).padStart(2, "0")}`)}
            </p>
          )}
        </>
      )}
    </DialogFrame>
  );
}

export function ThreadAccountIndicator({ threadId, isCompactViewport }: { threadId: string; isCompactViewport: boolean }) {
  return <UnlockedThreadAccountIndicator key={threadId} threadId={threadId} isCompactViewport={isCompactViewport} />;
}

function UnlockedThreadAccountIndicator({ threadId, isCompactViewport }: { threadId: string; isCompactViewport: boolean }) {
  const t = useCopy(), th = t.thread;
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const [compact, buttonRef] = useCompactHeader(isCompactViewport);
  const [switchError,setSwitchError]=useState(false);
  const [switching,setSwitching]=useState(false);
  const [open, setOpen] = useState(false);
  const [remoteThread, setRemoteThread] = useState<string | null>(null);
  const unsupported = remoteThread === threadId;
  const statusRead = useKeptData<ThreadAccountStatus>(() => rpc.call("thread.account", { threadId }).catch(error => {
    if (typeof error !== "object" || error === null || !("serverCode" in error) || error.serverCode !== "federation_plugin_not_federated") throw error;
    setRemoteThread(threadId);
    return { state: "unsupported", account: null, lastUsedAt: null };
  }), { key: unsupported ? null : threadId });
  const status = statusRead.data, error = statusRead.error !== null, stale = useStaleText(statusRead.staleSince);
  // The ceilings on the scales come from the pool settings. Without them the dialog shows no scales.
  const { data: config } = useKeptData<AccountPoolConfig>(() => rpc.call("config.get", null), { key: open ? "open" : null, poll: false });
  // The route can change while thread.account remains "unobserved", so every reading of the status asks for the choices too.
  const pickable = open && !error && status !== null && status.state !== "bypassed" && status.state !== "unsupported";
  const picker = useKeptData<import('./src/rpc.js').ThreadAccountChoices>(
    () => rpc.call("thread.accountChoices", { threadId }), { key: pickable ? threadId : null, poll: false, again: status });
  const choices = picker.data?.available === false ? null : picker.data;
  const nativeChoices = picker.data?.available === false ? picker.data.native ?? null : null;
  const pickerShown = useRef(false);
  pickerShown.current = choices !== null;
  useEffect(() => { if (choices === null) setSwitchError(false); }, [choices]);
  const selectionError = switchError ? th.switchError : picker.error === null ? null : th.loadError;
  const switchAccount=async(accountId:string|null)=>{
    setSwitching(true);setSwitchError(false);
    try{
      const result=await rpc.call('thread.switchAccount',{threadId,accountId});
      // The choice may be gone by now: the chat left the pool or the dialog was closed.
      if(pickerShown.current)picker.set(result);
    }catch{
      if(pickerShown.current)setSwitchError(true);
    }finally{
      setSwitching(false);
    }
  };
  if (unsupported || status?.state === "unsupported") return null;
  const account = status?.account;
  const choice = choices?.accounts.find(item=>item.id===account?.id);
  const availability = choice ? th.states[choice.state] : account === null || account === undefined ? "" : !account.enabled ? th.states.disabled : account.eligible ? th.available : th.unavailable;
  const native = !error && status?.native ? nativeThreadView(status.native) : null;
  const quotaAccount: PoolAccount | null = native ? native.summary : account ?? null;
  const observed = !error && status?.state === "observed";
  const heading = native ? native.name : error ? th.checkFailed : status === null ? th.checking : status.state === "bypassed" ? th.outside : status.state === "unobserved" ? th.noData : account ? accountFullName(account) : th.removed;
  const state = native ? native.state : observed ? availability : "";
  const label = state ? `${heading} · ${state}` : heading;
  const role = native ? native.account && { name: native.account.role, provider: "agy", observedAt: native.summary?.observedAt ?? null }
    : account ? { name: account.role ?? "primary", provider: account.provider, observedAt: account.observedAt } : null;
  const details = native ? native.details : status?.state === "observed"
    ? [th.lastRequest(label, status.lastUsedAt === null ? "" : new Date(status.lastUsedAt).toLocaleString(t.locale)),
      !choices?.pinned ? th.byRules : choices.mode === "manual" ? th.pinnedManually : th.pinnedAutomatically, th.active(account?.inFlight ?? 0)].join(" ")
    : th.onlyConfirmed;
  return <>
    <button
      type="button"
      ref={buttonRef}
      data-compact={compact ? "true" : undefined}
      className={
        compact
          ? cn("inline-flex size-7 shrink-0 items-center justify-center rounded hover:bg-muted", native?.waits ? "text-warning-text" : "text-muted-foreground")
          : cn("flex shrink min-w-0 text-xs", status?.native?.closed || status?.native?.autoMove ? "max-w-64" : "max-w-60", native?.waits ? "text-warning-text" : "text-muted-foreground")
      }
      title={stale ? `${details} ${stale}.` : details}
      aria-label={th.aria(label)}
      onClick={() => setOpen(true)}
    >
      {compact ? (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M8 2.25 14 5.5 8 8.75 2 5.5 8 2.25Z" />
          <path d="M2 8.5 8 11.75 14 8.5" />
          <path d="M2 11.25 8 14.25 14 11.25" />
        </svg>
      ) : <>
        <span className="min-w-0 truncate">{heading}</span>
        {state && <span className="shrink-0 whitespace-pre"> · {native ? native.short : state}</span>}
      </>}
    </button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogFrame title={th.title} footer={<Button variant="outline" onClick={() => setOpen(false)}>{t.common.close}</Button>}>
        <p className={cn("break-words", native?.waits && "text-warning-text")}>{label}</p>
        {native && nativeChoices && <NativeThreadMove threadId={threadId} choices={nativeChoices} phase={status?.native?.phase ?? "ended"} autoMove={status?.native?.autoMove}
          move={input=>rpc.call('native.moveThread',input)}
          moved={result=>{
            picker.set({available:false,currentAccountId:null,mode:'auto',pinned:false,accounts:[],native:result});
            // Until the server is read again, the header must not go on about the account the chat has left.
            const target=result.accounts.find(item=>item.accountId===result.currentAccountId);
            if(status?.native&&target&&!target.keepsHistory){
              const {closed:_closed,refused:_refused,autoMove:_autoMove,...left}=status.native;
              statusRead.set({...status,native:{...left,historyLost:{reason:'moved',at:Date.now(),pending:true,to:target.label??t.common.googleAccount}}});
            }
            void statusRead.refresh();
          }} />}
        <p className="text-sm text-muted-foreground">{native && status?.native?.autoMove && nativeChoices?.currentAccountId ? native.rest : details}</p>
        <StaleNote since={statusRead.staleSince ?? picker.staleSince} />
        {quotaAccount && config && <AccountQuotas account={quotaAccount} threshold={config} />}
        {!error && status?.state!=='bypassed' && (choices||selectionError) && <section aria-label={th.choiceAria} className="min-w-0 space-y-2">
          <p className="text-sm">{th.account}{choices ? (choices.mode==='manual'?th.manual:th.automatic) : ''}</p>
          {selectionError && <p role="alert" className="text-sm text-destructive">{selectionError}</p>}
          {choices && <div className="max-h-[35dvh] overflow-y-auto space-y-1" role="group" aria-label={th.listAria}>
            <button type="button" className="w-full min-h-11 rounded-md border p-3 text-left text-sm aria-pressed:bg-accent aria-pressed:font-medium" aria-pressed={choices.mode==='auto'} disabled={switching} onClick={()=>void switchAccount(null)}>{th.automaticDefault}</button>
            {choices.accounts.map(item=><button type="button" key={item.id} className="w-full min-h-11 rounded-md border p-3 text-left text-sm aria-pressed:bg-accent aria-pressed:font-medium break-words disabled:opacity-50" aria-pressed={choices.mode==='manual'&&choices.currentAccountId===item.id} disabled={switching||!item.selectable} onClick={()=>void switchAccount(item.id)}>
              {item.label} · {th.states[item.state]}{item.until===null?'':th.until(new Date(item.until).toLocaleString(t.locale,{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}))}{item.assigned?th.assignedExit:''}
            </button>)}
          </div>}
        </section>}

        {role && <p className="text-sm">{role.name === null ? th.projectOff : role.name === "reserve" ? t.common.reserve : t.common.primary}{native && role.name !== null ? th.inProject : ""} · {PROVIDERS.find(({ id }) => id === role.provider)?.title ?? role.provider}{th.quotaAt(role.observedAt === null ? th.never : new Date(role.observedAt).toLocaleString(t.locale))}</p>}
      </DialogFrame>
    </Dialog>
  </>;
}

export default definePluginApp((app) => {
  app.slots.experimental_threadHeaderAction({ id: "pool-account", title: "Thread account", component: ThreadAccountIndicator });
  app.slots.settingsSection({
    id: "accounts",
    component: AccountPoolSettings,
  });
});
