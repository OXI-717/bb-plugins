import {AccountDraftForm} from './account-draft-form';
import {useCompactHeader} from './narrow-header';
import { PROVIDER_BUDGET_MAX_AGE_MS } from "./src/contracts";
import {AccountSpecifics, type AccountSpecific} from './account-specifics';
import {accountMachines, nativeCardParts, type AccountCardParts} from './native-account-settings';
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
import { ProviderWeeklyForm, WeeklyBudgetForm, weeklyModeLabel } from "./weekly-budget-form";
import type { WeeklyBudgetChange } from "./src/contracts.js";
import { AccountPolicyForm } from "./account-policy-form";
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
  type DragEndEvent,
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
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/components/ui/dialog";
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
import { NATIVE_KEPT_REASON, NativeLeaseRelease, NativeStuckPlaces } from "./native-lease-release";
import { blockingResetAt, thresholdFor } from "./src/quota.js";
import { DEFAULT_RESERVE_CAP } from "./src/balancer.js";
import {
  ACCOUNT_POOL_ACCOUNTS_CHANGED,
  ACCOUNT_POOL_CONFIG_CHANGED,
  ACCOUNT_POOL_NATIVE_CHANGED,
} from "./src/realtime.js";
import type { GrokDeviceLoginStart } from "./src/grok-device-login.js";

type DialogState =
  | {
      kind: "priority" | "role" | "cap" | "remove";
      accountId: string;
    }
  | { kind: "claude-login" | "codex-login" | "agy-login" | "grok-login" }
  | { kind: "draft-account"; provider: "claude" | "codex" | "grok" | "agy"; signIn: boolean }
  | { kind: "native-login"; accountId: string }
  | { kind: "api-key"; provider: PoolProvider }
  | null;

const THREAD_ACCOUNT_STATE={ready:'готов',exhausted:'лимит исчерпан',held:'придержан провайдером',disabled:'выключен',error:'ошибка'} as const;
type ConfigField = Exclude<
  keyof AccountPoolConfig,
  "weeklyRules" | "pinnedFailover" | "codexHostCatalogs" | "codexScopedReplayProjectId" | "codexScopedReplayWindowMs" | "claudeRequestStartIntervalMs" | "nativeQuotaRefreshSeconds" | "busyOverflow" | "routingStrategy" | "reserveDrainHours" | "restDays" | "vpnOnlyProviders" | "vpnStatusFile" | "browserHostId" | "vpnGuardEnabled" | "vpnPolicyVersion"
>;

const PROVIDERS: Array<{
  id: PoolProvider;
  title: string;
  description: string;
}> = [
  {
    id: "claude",
    title: "Claude",
    description: "Треды Claude Code на всех машинах идут через эти аккаунты.",
  },
  {
    id: "codex",
    title: "Codex",
    description: "Треды Codex идут через эти аккаунты ChatGPT.",
  },
  {
    id: "kimi",
    title: "Kimi For Coding",
    description:
      "Треды opencode с подпиской Kimi идут через эти ключи: на машине остаётся только токен хаба.",
  },
  {
    id: "zai",
    title: "Z.ai Coding Plan",
    description:
      "Треды opencode с подпиской z.ai идут через эти ключи: на машине остаётся только токен хаба.",
  },
  {
    id: "agy",
    title: "Antigravity",
    description: "Треды Antigravity на всех машинах идут через эти аккаунты.",
  },
  {
    id: "neuraldeep",
    title: "NeuralDeep",
    description: "Ключ хранится на сервере пула; машины получают только токен пула.",
  },
  {
    id: "opencode-go",
    title: "OpenCode Go",
    description:
      "Треды opencode с подпиской Go идут через эти ключи: на машине остаётся только токен хаба.",
  },
  {
    id: "cursor",
    title: "Cursor",
    description:
      "Треды Cursor идут через этот ключ: машина получает токен хаба вместо ключа подписки.",
  },
  {
    id: "devin",
    title: "Devin",
    description: "Devin CLI использует PAT аккаунтов через пул; на клиенте остаётся только токен хаба.",
  },
  {
    id: "grok",
    title: "Grok",
    description: "Подписки Grok Code хранятся на сервере пула; ACP-сессии получают только ограниченный токен пула.",
  },
];
const FAMILY_LABELS: Record<ModelFamily, string> = {
  fable: "Fable, неделя",
  sonnet: "Sonnet, неделя",
  opus: "Opus, неделя",
  haiku: "Haiku, неделя",
  other: "Прочие, неделя",
};

function errorText(error: unknown): string {
  return knownUpdateError(error) ?? (error instanceof Error ? error.message : String(error));
}

function httpUrlError(value: string): string | null {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:"
      ? null
      : "Нужен адрес http или https.";
  } catch {
    return "Нужен корректный адрес.";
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
const WEEKDAY_LABELS = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

function daysOffSummary(restDays: readonly number[]): string {
  if (restDays.length === 0) return "Все дни идут в счёт до сброса.";
  const names = [...restDays]
    .sort((left, right) => left - right)
    .map((day) => WEEKDAY_LABELS[day] ?? String(day));
  return `${names.join(", ")} не идут в счёт до сброса.`;
}

const POOL_TIME_ZONE = "Europe/Moscow";

function moment(timestamp: number): string {
  const parts = new Intl.DateTimeFormat("ru-RU", {
    timeZone: POOL_TIME_ZONE,
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(timestamp);
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("day")}.${part("month")} ${part("hour")}:${part("minute")} (${part("weekday")})`;
}

function accountFullName(account: PoolAccount): string {
  // Where the provider does not tell the address, the owner has given the account a name.
  return account.email?.trim() || (account.manualEmail && account.label.trim()) || "Email не указан";
}
function relative(timestamp: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - timestamp) / 60_000));
  if (minutes < 1) return "только что";
  if (minutes < 60) return `${minutes} мин назад`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} ч назад` : `${Math.round(hours / 24)} дн назад`;
}
function windowShortLabel(
  window: LimitWindow,
  provider: PoolProvider = "codex",
): string {
  if (window.windowMinutes === null) {
    if (provider === "codex") return window.slot === "primary" ? "5Ч" : "7Д";
    return window.slot === "primary" ? "ЛИМИТ" : "ЛИМИТ 2";
  }
  if (window.windowMinutes % 1_440 === 0)
    return `${window.windowMinutes / 1_440}Д`;
  if (window.windowMinutes % 60 === 0) return `${window.windowMinutes / 60}Ч`;
  return `${window.windowMinutes}М`;
}
const russianPlural = new Intl.PluralRules("ru");
function counted(count: number, one: string, few: string, many: string): string {
  const rule = russianPlural.select(count);
  return `${count} ${rule === "one" ? one : rule === "few" ? few : many}`;
}
function windowLongLabel(
  window: LimitWindow,
  provider: PoolProvider = "codex",
): string {
  if (window.windowMinutes === null) {
    if (provider === "codex")
      return window.slot === "primary" ? "5 часов" : "7 дней";
    return window.slot === "primary" ? "Лимит" : "Второй лимит";
  }
  if (window.windowMinutes % 1_440 === 0)
    return counted(window.windowMinutes / 1_440, "день", "дня", "дней");
  if (window.windowMinutes % 60 === 0) return counted(window.windowMinutes / 60, "час", "часа", "часов");
  return `${window.windowMinutes} мин`;
}
function exactTime(timestamp: number): string {
  return `${new Intl.DateTimeFormat("ru-RU", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: POOL_TIME_ZONE,
  }).format(timestamp)} МСК`;
}
function resetLabel(timestamp: number | null, now = Date.now()): string {
  if (timestamp === null) return "";
  const exact = exactTime(timestamp);
  const remaining = timestamp - now;
  if (remaining <= 0) return `сброс ${exact} · ждём свежих квот`;
  const minutes = Math.ceil(remaining / 60_000);
  const hours = Math.floor(minutes / 60);
  const duration = hours >= 24
    ? `${Math.floor(hours / 24)} д ${hours % 24} ч`
    : hours > 0 ? `${hours} ч ${minutes % 60} мин` : `${minutes} мин`;
  return `сброс ${exact} · через ${duration}`;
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

function ResetTime({ timestamp, now }: { timestamp: number | null; now: number }) {
  return timestamp === null
    ? <span>Сброс неизвестен</span>
    : <time dateTime={new Date(timestamp).toISOString()}>{resetLabel(timestamp, now)}</time>;
}

function pageLocale(): "ru" | "en" {
  return typeof document !== "undefined" && /^en(?:-|$)/i.test(document.documentElement.lang) ? "en" : "ru";
}

function dashboardThresholds(account: PoolAccount, threshold: PoolThresholdConfig): QuotaThresholds {
  return account.limits ?? policyThresholds(account, threshold, account);
}

function savedResetDeadline(timestamp: number | null): string {
  if (timestamp === null) return "срок неизвестен";
  const date = new Intl.DateTimeFormat("ru-RU", {
    day: "numeric", month: "long", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23", timeZone: POOL_TIME_ZONE,
  }).format(timestamp);
  return `${timestamp <= Date.now() ? "истёк" : "действует до"} ${date} МСК`;
}

function resetLimitLabel(limit: string): string {
  const labels: Record<string, string> = {
    five_hour: "5 часов", seven_day: "недельный лимит",
    seven_day_fable: "Fable · неделя", seven_day_opus: "Opus · неделя",
    seven_day_sonnet: "Sonnet · неделя", seven_day_haiku: "Haiku · неделя",
  };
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
} {
  if(account.draft||account.awaitsSignIn)return {label:"Ожидает входа",dot:"bg-muted-foreground"};
  if (account.enabled && !account.drainOnce && !scheduleAllows(account.policy, Date.now())) return { label: "Вне расписания", dot: "bg-muted-foreground" };
  if (account.status === "ready" && account.capReached) {
    const resetAt = account.opensAt ?? weeklyResetAt(account);
    return {
      label: `Потолок${resetAt === null ? "" : ` · ${resetLabel(resetAt)}`}`,
      dot: "bg-warning",
    };
  }
  if (account.status === "ready" && account.stuckSessions) return { label: "Ошибка", dot: "bg-destructive" };
  if (account.status === "ready" && !account.eligible)
    return {
      label:
        account.role === "reserve" ? "Резерв · в запасе" : "Сейчас не выбран",
      dot: "bg-muted-foreground",
    };
  if (account.status === "held")
    return {
      label: `Пауза${account.heldUntil === null ? "" : ` · повтор в ${new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: POOL_TIME_ZONE }).format(account.heldUntil)}`}`,
      dot: "bg-warning",
    };
  if (account.status === "exhausted") {
    const resetAt = account.opensAt ?? blockingResetAt(account, null, dashboardThresholds(account, threshold), Date.now());
    return {
      label: `Исчерпан${resetAt === null ? "" : ` · ${resetLabel(resetAt)}`}`,
      dot: "bg-destructive",
    };
  }
  if (account.status === "error")
    return { label: account.error?.includes("[OAUTH_REAUTH_REQUIRED]") ? "Нужна авторизация" : "Ошибка", dot: "bg-destructive" };
  if (account.status === "disabled")
    return { label: "Выключен", dot: "bg-muted-foreground" };
  return { label: "В работе", dot: "bg-success" };
}
function tier(account: AccountSummary): string {
  return (
    account.subscriptionType ??
    (account.kind === "api-key" ? "API-ключ" : "OAuth")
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
  return proof.windows.map((window, index) => {
    const session = window.id === "session";
    return {
      key: window.id,
      label: account.provider === "agy" ? `Окно ${index + 1}` : session ? "Сессия" : "Неделя",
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
    key: "five-hour", label: "5Ч", utilization: account.fiveHourUtilization, status: account.fiveHourStatus,
    limit: limits.fiveHour, resetAt: account.fiveHourResetAt, stale: account.quotaStale?.fiveHour,
  };
  const weekly = {
    key: "seven-day", label: account.provider === "cursor" ? "ЦИКЛ" : "7Д", utilization: account.sevenDayUtilization, status: account.sevenDayStatus,
    limit: weeklyLimit, resetAt: account.sevenDayResetAt, weekly: true, stale: account.quotaStale?.weekly,
  };
  const hasShortWindow = generic.some(slot => slot.label === "5Ч") || (account.provider === "kimi" && generic.length > 0);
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
      key: family, label: FAMILY_LABELS[family], utilization: quota.utilization, status: quota.status,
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
  const now = useResetClock(slot.resetAt);
  const expired = slot.resetAt !== null && slot.resetAt <= now;
  const tone = quotaToneClass(slot, expired || !!slot.stale);
  const blocked = tone === "text-destructive-text";
  const exhausted = !expired && !slot.stale && (slot.status?.toLowerCase() === "rejected" || (slot.utilization ?? 0) >= 1);
  const remaining = expired ? null : slot.requests
    ? `${slot.requests.remaining} из ${slot.requests.limit} запр.`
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
        {slot.label}{slot.stale ? " · устарело" : ""}
      </div>
      <div className="text-xs font-semibold">
        <span className={tone}>{percent(expired ? null : slot.utilization)}</span>
        {slot.weekly && <> · потолок {percent(slot.limit)}{ratio === null ? "" : ` · ${ratio} от потолка`}</>}
        {exhausted && <span className="ml-1">· лимит достигнут</span>}
        {blocked && !exhausted && <span className="ml-1">· потолок достигнут</span>}
      </div>
      {remaining !== null && <div className={cn("text-xs", slot.stale ? "text-muted-foreground" : "text-foreground")}>Осталось {remaining}</div>}
      <div className="text-2xs text-muted-foreground"><ResetTime timestamp={slot.resetAt} now={now} /></div>
    </div>
  );
}

const restrictAccountDragToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});
const accountDragModifiers: Modifier[] = [restrictAccountDragToVerticalAxis];

/** The sign-in of these accounts stays with their own client, so Pooler has no browser profile for them. */
const browserUnavailable = (account: PoolAccount) => account.unavailable?.includes("browser") ? `Недоступно. ${NATIVE_UNAVAILABLE_TEXT.browser}` : undefined;

/** Accounts of the official Google client say themselves whether they can choose an exit; for the others the provider decides. */
const exitUnavailable = (account: PoolAccount) => account.native === undefined ? undefined
  : account.unavailable?.includes("proxy") ? "Выбор выхода работает для аккаунтов, которые запускаются на сервере Pooler." : null;

/** Pooler can sign the same account in again. A Google account it holds itself can only be added anew. */
const canSignInAgain = (account: PoolAccount) =>
  account.kind === "oauth" && (["claude", "codex", "grok"].includes(account.provider) || account.native !== undefined);

/** A finished check of the quota: what the page knew before it and why it failed. */
type QuotaCheck = { accountId: string; observedAt: number | null; error: string | null };
/** What a check gave, in the same words for every provider. The row and the card say it. */
function quotaCheckText(account: PoolAccount, check: QuotaCheck, { shownAbove, inRow }: { shownAbove?: string | null; inRow?: boolean } = {}): { failed: boolean; text: string } {
  // The server names the reason with a fixed code; the text of the error itself can be technical.
  const failure = account.quotaCollection === "error" && account.quotaFailure ? quotaFailureText(account.quotaFailure) : null;
  const reason = (check.error && knownAccountError(check.error)) ?? (failure ? `${failure[0]!.toUpperCase()}${failure.slice(1)}.` : null) ?? check.error ?? account.quotaReason;
  // The scales of a closed row have just said it.
  if (failure && inRow && reason?.toLowerCase() === `${failure}.`.toLowerCase()) return { failed: true, text: "Новые квоты не получены." };
  if (reason) return { failed: true, text: `Новые квоты не получены. ${reason === shownAbove ? "Причина вверху карточки." : reason}` };
  if (account.quotaCollection === "error") return { failed: true, text: "Новые квоты не получены. Причина не сообщена, Pooler повторит сам." };
  if (account.observedAt === null) return { failed: false, text: "Источник не отдал данных о квотах." };
  return { failed: false, text: check.observedAt === null || account.observedAt > check.observedAt ? "Квоты обновлены."
    : `Новых данных нет, последние получены ${relative(account.observedAt)}.` };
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
  return curve === null
    ? `потолок сейчас ${percent(account.capLimit)}`
    : `потолок сейчас ${percent(account.capLimit)} (${percent(curve.early)}→${percent(curve.late)})`;
}

function AccountRow({
  account,
  resetBadge,
  threshold,
  current,
  pending,
  refreshing,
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
  /** The last finished check of this account. The closed row says its result, the open card does it by the button. */
  quotaCheck: QuotaCheck | null;
  onAction: (action: AccountAction) => void;
  onOpen: () => void;
  expanded: boolean;
  details: ReactNode;
  reorderDisabled: boolean;
}) {
  const cap = !account.weeklySpending ? capText(account) : null;
  const status = statusPresentation(account, threshold);
  const slots = usesScopedQuota(account) ? scopedQuotaSlots(account, threshold) : quotaSlots(account, threshold);
  const collection = quotaCollectionState(account, slots);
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
  } = useSortable({ id: account.id, disabled: pending || reorderDisabled });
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
        enabled={account.enabled}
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
            aria-label={`Переместить ${name}`}
            {...attributes}
            {...listeners}
          >
            <Icon name="DragDropVertical" aria-hidden="true" />
          </Button>
        }
        badges={
          <>
            <SettingsBadge>{tier(account)}</SettingsBadge>
            <SettingsBadge>{weeklyModeLabel(account)}</SettingsBadge>
            {account.weeklySpending?.mode === "scheduled" && account.weeklySpending.nextChangeAt !== null &&
              account.weeklySpending.nextChangeAt !== account.weeklySpending.resetAt &&
              <SettingsBadge>Ступень · {moment(account.weeklySpending.nextChangeAt)} МСК</SettingsBadge>}
            {account.policy?.enabled ? <SettingsBadge>Свои настройки</SettingsBadge> : null}
            {drainsAllProjects(account) ? <SettingsBadge>Временно все проекты</SettingsBadge>
              : account.projects?.rules.length ? <SettingsBadge>{account.projects.onlySelected ? "Только проекты" : "Роли проектов"} · {account.projects.rules.length}</SettingsBadge> : null}
            {account.role === "reserve" ? <SettingsBadge>Резерв</SettingsBadge> : null}
            <SettingsBadge>Приоритет {account.priority}</SettingsBadge>
            {current ? <SettingsBadge>Текущий</SettingsBadge> : null}
          </>
        }
        description={null}
        status={
          <>
            <AccountRowStatus {...status} />
            {account.lastUsedAt === null ? null : (
              <span>использован {relative(account.lastUsedAt)}</span>
            )}
            {cap === null ? null : <span>{cap}</span>}
            {collection === null && cooldown > 0 && <span>Пауза при сборе · {cooldown} с</span>}
            {refreshing ? <span role="status">обновляю квоты…</span> : null}
            {checked && <span role="status" className={cn("[overflow-wrap:anywhere]", checked.failed && "text-destructive-text")}>{checked.text}</span>}
          </>
        }
        metrics={collection !== null ? <QuotaEmpty state={collection} failure={account.quotaFailure} />
          : slots.map(slot => <QuotaValue key={slot.key} slot={slot} refreshing={refreshing} />)}
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0 data-[state=open]:bg-state-active"
                aria-label={`Действия: ${name}`}
              >
                <Icon name="MoreHorizontal" className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem disabled={pending || !!browserUnavailable(account)} title={browserUnavailable(account)} onSelect={() => onAction("browser")}>
                <Icon name="ExternalLink" />
                Открыть в браузере
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={pending || !!account.draft}
                onSelect={() => onAction("toggle")}
              >
                <Icon name={account.enabled ? "Circle" : "CircleCheck"} />
                {account.enabled ? "Выключить" : "Включить"}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={pending}
                onSelect={() => onAction("priority")}
              >
                <Icon name="ListView" />
                Задать приоритет…
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={pending}
                onSelect={() => onAction("role")}
              >
                <Icon name="ListView" />
                Задать роль…
              </DropdownMenuItem>
              {!account.weeklyBudget && !account.weeklySpending?.inherited && <DropdownMenuItem disabled={pending} onSelect={() => onAction("cap")}>
                <Icon name="ListView" />
                Задать плавный недельный потолок…
              </DropdownMenuItem>}
              <DropdownMenuItem
                disabled={pending}
                onSelect={() => onAction("refresh")}
              >
                <Icon name="RotateCcw" />
                Обновить квоты
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={pending}
                onSelect={() => onAction("remove")}
              >
                <Icon name="Trash2" />
                Удалить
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
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline">
          <Icon name="Plus" className="size-3.5" />
          Добавить аккаунт
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {prepare?<DropdownMenuItem onSelect={()=>onChoose('draft')}>
          <span><span className="block">Добавить без входа…</span><span className="block text-xs text-muted-foreground">Сначала имя, выход и проекты, затем авторизация</span></span>
        </DropdownMenuItem>:null}
        {(provider === "claude" || provider === "codex" || provider === "agy" || provider === "grok") ? <DropdownMenuItem
          className="items-start py-2"
          onSelect={() => onChoose("login")}
        >
          <Icon name="UserRound" className="mt-0.5" />
          <span>
            <span className="block">
              Вход в {provider === "claude" ? "Claude" : provider === "agy" ? "Antigravity" : provider === "grok" ? "Grok" : "Codex"}
            </span>
            <span className="block text-xs text-muted-foreground">
              {provider === "claude"
                ? "Откроет claude.ai, код вставите обратно"
                : provider === "agy" ? prepare ? "Вход в Google через официальный клиент" : "Вход в Google, код вставите обратно"
                : provider === "grok" ? "Откроет xAI с кодом устройства" : "Откроет ChatGPT с кодом устройства"}
            </span>
          </span>
        </DropdownMenuItem> : null}
        {(provider === "claude" || provider === "codex") ? <DropdownMenuItem
          className="items-start py-2"
          onSelect={() => onChoose("import")}
        >
          <Icon name="Download" className="mt-0.5" />
          <span>
            <span className="block">Импорт с этой машины</span>
            <span className="block text-xs text-muted-foreground">
              Скопирует вход {provider === "claude" ? "~/.claude" : "Codex"} с
              хоста сервера
            </span>
          </span>
        </DropdownMenuItem> : null}
        {provider !== "codex" && provider !== "agy" ? (
          <>
            {provider === "claude" ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem
              className="items-start py-2"
              onSelect={() => onChoose("api-key")}
            >
              <Icon name="Lock" className="mt-0.5" />
              <span>
                <span className="block">{provider === "devin" ? "Добавить PAT…" : "Добавить API-ключ…"}</span>
                <span className="block text-xs text-muted-foreground">
                  {provider === "claude" ? "Платный запасной вариант, выбирается последним" : provider === "grok" ? "Для биллинга xAI API; ключ хранится на сервере пула" : "Ключ хранится на сервере пула"}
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
  return (
    <div className="flex gap-1.5" aria-label={`Шаг ${step} из 3`}>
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
}: {
  label: string;
  quota: FamilyQuota | null;
  threshold: number;
  skipAt?: number;
  stale?: boolean;
}) {
  const resetAt = quota?.resetAt ?? null;
  const now = useResetClock(resetAt);
  const utilization = resetAt !== null && resetAt <= now ? null : quota?.utilization ?? null;
  const limit = skipAt ?? threshold;
  return (
    <div className="grid grid-cols-[7rem_1fr] items-center gap-3 text-sm">
      <div className="text-muted-foreground [overflow-wrap:anywhere]">{label}{stale ? " · устарело" : ""}</div>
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
          {utilization !== null ? ` · осталось ${remainingQuota(utilization)}` : ""}
          {" · "}<ResetTime timestamp={resetAt} now={now} />
          {" · потолок "}{percent(limit)}
          {utilization !== null && limit > 0 ? ` · ${percent(utilization / limit)} от потолка` : ""}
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
          aria-label="Код устройства Codex"
        >
          {userCode}
        </span>
        <Button
          type="button"
          variant="ghost"
          aria-label="Скопировать код входа Codex"
          className="col-start-3 size-11 justify-self-start text-muted-foreground hover:text-foreground sm:size-9"
          onClick={copy}
        >
          <Icon name={copyState === "copied" ? "Check" : "Copy"} />
        </Button>
      </div>
      <span aria-live="polite" className="sr-only">
        {copyState === "copied"
          ? "Код входа скопирован"
          : copyState === "manual"
            ? "Браузер заблокировал копирование. Код выделен — скопируйте вручную."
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
          aria-label={`Ссылка авторизации ${name}`}
        />
        <Button
          variant="outline"
          className="shrink-0"
          aria-label={`Скопировать ссылку авторизации ${name}`}
          onClick={copy}
        >
          {copyState === "copied" ? "Скопировано" : "Копировать"}
        </Button>
        <Button className="shrink-0" onClick={() => openUrl(url)}>
          Открыть
        </Button>
      </div>
      <span aria-live="polite" className="sr-only">
        {copyState === "copied"
          ? "Ссылка авторизации скопирована"
          : copyState === "manual"
            ? "Браузер заблокировал копирование. Ссылка выделена — скопируйте вручную."
            : ""}
      </span>
    </div>
  );
}

function DialogFrame({
  title,
  children,
  footer,
  className,
}: {
  title: string;
  children: ReactNode;
  footer: ReactNode;
  className?: string;
}) {
  return (
    <DialogContent
      hideCloseButton
      className={cn(
        "max-h-[85vh] grid-rows-[auto_minmax(0,1fr)_auto]",
        className,
      )}
    >
      <DialogHeader className="flex-row items-start justify-between gap-4 space-y-0">
        <DialogTitle>{title}</DialogTitle>
        <DialogClose aria-label="Закрыть" className="shrink-0 cursor-pointer rounded-sm opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2">
          <Icon name="X" className="size-4" />
        </DialogClose>
      </DialogHeader>
      <div className="min-h-0 space-y-5 overflow-y-auto">{children}</div>
      {footer === null ? null : (
        <DialogFooter className="pool-settings-footer flex-row items-center gap-2 sm:space-x-0">
          {footer}
        </DialogFooter>
      )}
    </DialogContent>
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

function AccountPoolSettings() {
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const navigate = useBbNavigate();
  const [status, setStatus] = useState<(PoolStatus & { remoteCodex?: RemoteCodexStatus; remoteSubscription?: RemoteSubscriptionStatus }) | null>(null);
  const remoteCodex = status?.remoteCodex;
  // The server reports a subscription only when there is one. The administrator's pin leaves no place for it.
  const subscription = status === null || remoteCodex ? undefined : status.remoteSubscription ?? NO_SUBSCRIPTION;
  const [nativeAccounts, setNativeAccounts] = useState<NativeAccounts | null>(null);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [leaseCheck, setLeaseCheck] = useState<string | null>(null);
  const [leaseNotice, setLeaseNotice] = useState<string | null>(null);
  const [leaseRelease, setLeaseRelease] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const statusIsCached = status !== null && statusError !== null;
  const statusRequest = useRef(0);
  const providerSections = useRef(new Map<PoolProvider, HTMLDivElement>());
  const routingSection = useRef<HTMLElement>(null);
  const [config, setConfig] = useState<AccountPoolConfig | null>(null);
  const [configEdits, setConfigEdits] = useState<Partial<Record<ConfigField, string>>>({});
  const [configErrors, setConfigErrors] = useState<
    Record<ConfigField, string | null>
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
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const browserBusy = useRef(false);
  const [browserNotice, setBrowserNotice] = useState<{ accountId: string; text: string } | null>(null);
  const [browserError, setBrowserError] = useState<{ accountId: string; text: string } | null>(null);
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
  const [agyStep,setAgyStep]=useState<{sessionId:string;authorizeUrl:string;expiresAt:number}|null>(null);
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
  const [routingError, setRoutingError] = useState<string | null>(null);
  const [countdown, setCountdown] = useState(0);
  const mounted = useRef(true);
  const threshold = config ?? DEFAULT_ACCOUNT_POOL_CONFIG;
  const drafts = { ...configDrafts(threshold), ...configEdits };
  const applyConfig = useCallback((next: AccountPoolConfig) => {
    setConfig(next);
    setDrainDraft(String(next.reserveDrainHours));
  }, []);
  const refresh = useCallback(async () => {
    const request = ++statusRequest.current;
    try {
      const next = await rpc.call("status.get", null);
      if (!mounted.current || request !== statusRequest.current) return;
      setStatus(next);
      setStatusError(null);
    } catch (loadError) {
      if (mounted.current && request === statusRequest.current) setStatusError(errorText(loadError));
    }
  }, [rpc]);
  async function checkNativeStopped(leaseId: string) {
    setLeaseCheck(leaseId);
    setLeaseNotice(null);
    try {
      const { state, reason } = await rpc.call("native.checkStopped", { leaseId });
      if (!mounted.current) return;
      setLeaseNotice({
        released: "Остановка подтверждена. Место освобождено.",
        absent: "Место уже освобождено.",
        kept: `Остановка не подтверждена. Место остаётся занятым.${reason ? ` Причина: ${NATIVE_KEPT_REASON[reason]}.` : ""}`,
      }[state]);
      await Promise.all([refresh(), refreshNative()]);
    } catch {
      if (mounted.current) setLeaseNotice("Проверка недоступна. Обновите статус и повторите попытку.");
    } finally {
      if (mounted.current) setLeaseCheck(null);
    }
  }
  const nativeRequest = useRef(0);
  const refreshNative = useCallback(async () => {
    const request = ++nativeRequest.current;
    try {
      const next = await rpc.call("native.accounts", null);
      if (mounted.current && request === nativeRequest.current) { setNativeAccounts(next); setNativeError(null); }
    } catch (loadError) {
      if (mounted.current && request === nativeRequest.current) { setNativeAccounts(null); setNativeError(errorText(loadError)); }
    }
  }, [rpc]);
  useEffect(() => {
    void refreshNative();
    const timer = window.setInterval(() => void refreshNative(), 15_000);
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void refreshNative();
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [refreshNative]);
  useRealtime(ACCOUNT_POOL_NATIVE_CHANGED, () => { void refreshNative(); });
  const refreshConfig = useCallback(async () => {
    try {
      const next = await rpc.call("config.get", null);
      if (mounted.current) applyConfig(next);
    } catch (loadError) {
      if (mounted.current) setError(errorText(loadError));
    }
  }, [applyConfig, rpc]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    void refreshConfig();
    return () => {
      mounted.current = false;
    };
  }, [refresh, refreshConfig]);
  useRealtime(ACCOUNT_POOL_ACCOUNTS_CHANGED, () => {
    void refresh();
  });
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(timer);
  }, [refresh]);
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
          setError(result.message);
        } else timer = setTimeout(poll, codexStep.intervalMs);
      } catch (pollError) {
        if (!cancelled) setError(errorText(pollError));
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
          setError(result.message);
        } else timer = setTimeout(poll, grokStep.intervalMs);
      } catch (pollError) {
        if (!cancelled) setError(errorText(pollError));
      }
    };
    timer = setTimeout(poll, grokStep.intervalMs);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [grokStep, loginDone, refresh, rpc]);
  // The server lists either signed-in Google accounts or those of the official client, never both.
  const managedAgy = nativeAccounts?.managed !== false;
  const accounts: PoolAccount[] = [
    ...(status?.accounts ?? []).filter(account => !managedAgy || account.provider !== "agy"),
    ...(managedAgy ? nativeAccounts?.accounts ?? [] : []).map(nativeSummary)
      .sort((left, right) => left.priority - right.priority),
  ];
  const selectedAccount =
    dialog?.kind === "priority" ||
    dialog?.kind === "role" ||
    dialog?.kind === "cap" ||
    dialog?.kind === "remove"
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
      setError(errorText(actionError));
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
    let failure: string | null = null;
    try { await rpc.call("account.refreshUsage", { accountId: account.id }); }
    catch (cause) { failure = errorText(cause); }
    // The reason of a failed check can also come with the accounts.
    await refreshAll().catch(() => undefined);
    setQuotaCheck({ accountId: account.id, observedAt: account.observedAt, error: failure });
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
        setConfigErrors(previous => ({...previous,[field]: "Нужно целое число от 1 до 32."}));
        return;
      }
      update = {maxConcurrentRequestsPerAccount:value};
    } else if (field === "switchThreshold" || field === "fiveHourSwitchThreshold" || field === "weeklySwitchThreshold") {
      const raw = draft.trim();
      const legacy = field === "switchThreshold";
      const value = raw === "" && !legacy ? null : Number(raw) / (legacy ? 1 : 100);
      if (value !== null && (!Number.isFinite(value) || value <= 0 || value > 1)) {
        setConfigErrors(current => ({ ...current, [field]: legacy ? "Должно быть больше 0 и не больше 1." : "Должно быть больше 0 и не больше 100%." }));
        return;
      }
      update = { [field]: value };
    } else {
      const value = draft.trim();
      const validationError = httpUrlError(value);
      if (validationError !== null) {
        setConfigErrors((current) => ({
          ...current,
          [field]: validationError,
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
        [field]: errorText(saveError),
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
  async function startAgy():Promise<void>{
    if(agyStep)void rpc.call('agyLogin.cancel',{sessionId:agyStep.sessionId}).catch(()=>undefined);
    setAgyStep(null);setPastedCode('');setLoginDone(null);setDialog({kind:'agy-login'});
    await run('agy-login',async()=>setAgyStep(await rpc.call('agyLogin.start',null)));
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
    // The official Google client signs in on the machine of an account, so the account comes first.
    const signsInLater=provider==='agy'&&managedAgy;
    if(choice==='draft'||signsInLater){if(provider!=='claude'&&provider!=='codex'&&provider!=='grok'&&!signsInLater)return;setDraftEmail("");setDraftLabel("");setError(null);
      setDialog({kind:"draft-account",provider:signsInLater?'agy':provider as 'claude'|'codex'|'grok',signIn:choice==='login'});return;}
    if (choice === "login") {
      if (provider === "agy") await startAgy();
      else if (provider === "grok") await startGrok();
      else if (provider === "claude") await startClaude();
      else await startCodex();
      return;
    }
    if (choice === "api-key") {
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
      setRoutingError(errorText(saveError));
    } finally {
      setPending(null);
    }
  }
  async function saveDrainHours(): Promise<void> {
    if (config === null) return;
    const raw = drainDraft.trim();
    const value = Number(raw);
    if (raw === "" || !Number.isFinite(value) || value <= 0 || value > 168) {
      setRoutingError("Часы расхода: больше 0 и не больше 168.");
      return;
    }
    if (value === config.reserveDrainHours) return;
    await saveRouting({ reserveDrainHours: value });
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
      setCapDraft({ early: String(curve.early), late: String(curve.late) });
      setDialog({ kind: "cap", accountId: account.id });
      return;
    }
    if (action === "remove") {
      setDialog({ kind: "remove", accountId: account.id });
      return;
    }
    if (action === "refresh") return checkQuota(account);
    await run(`${action}-${account.id}`, async () => {
      if (action === "toggle")
        await rpc.call(account.enabled ? "account.disable" : "account.enable", {
          id: account.id,
        });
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
      if (mounted.current) setBrowserNotice({ accountId, text: "Браузер открыт на машине Pooler." });
    } catch (launchError) {
      if (mounted.current) setBrowserError({ accountId, text: errorText(launchError) });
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
    if(dialog?.kind==="agy-login"&&agyStep)void rpc.call("agyLogin.cancel",{sessionId:agyStep.sessionId}).catch(()=>undefined);
    if (dialog?.kind === "grok-login" && grokStep !== null)
      void rpc.call("grokLogin.cancel", { sessionId: grokStep.sessionId }).catch(() => undefined);
    setAgyStep(null);setPastedCode("");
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
    status?.hosts.map((host) => host.hostName ?? host.hostId).join(", ") ||
    "машин нет";
  const currentLabel = (provider: PoolProvider): string => {
    if (provider === "agy") {
      if (nativeAccounts === null) return nativeError === null ? "Загрузка…" : "Данные недоступны";
      if (managedAgy) return currentGoogle ? accountFullName(currentGoogle) : "Не выбран";
    }
    if (status === null) return statusError === null ? "Загрузка…" : "Данные недоступны";
    if (provider === "codex" && subscriptionEngaged(subscription)) return "Внешний пул";
    const id = status?.activeAccounts[provider] ?? null;
    const selected = accounts.find((account) => account.id === id);
    return selected ? accountFullName(selected) : "Не выбран";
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
  const stuck = statusIsCached ? [] : status?.uncertainNativeLeases ?? [];
  const ownsLease = (account: PoolAccount, lease: (typeof stuck)[number]) =>
    !!account.native?.executors.some(executor => executor.id === lease.executorId);
  const stuckPlaces = (leases: typeof stuck) => <NativeStuckPlaces leases={leases} checking={leaseCheck}
    check={leaseId => void checkNativeStopped(leaseId)}
    release={leaseId => { setLeaseNotice(null); setLeaseRelease(leaseId); }} />;
  /** What stands in the common blocks of the card where the official Google client needs a control of its own. */
  const cardParts = (account: PoolAccount): AccountCardParts => account.native ? nativeCardParts({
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
  }) : {};
  return (
    <div className="w-full space-y-6 pool-overview-root">
      <div className="flex flex-wrap items-center gap-x-4 text-xs text-muted-foreground">
        {accounts.length > 0 && <a href="https://github.com/OXI-717/bb-plugins" target="_blank" rel="noopener noreferrer"
          className={cn(pageTopLink, "gap-1.5 text-muted-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-background")}>
          <Icon name="GithubLogo" className="size-4 shrink-0" aria-hidden="true" />
          <span className="underline underline-offset-2">Звезда на GitHub</span>
          <Icon name="ArrowUpRight" className="size-3 shrink-0" aria-hidden="true" />
        </a>}
        <button type="button" className={pageTopLink} onClick={() => {
          routingSection.current?.focus({ preventScroll: true });
          routingSection.current?.scrollIntoView?.({ block: "start" });
        }}>Маршрутизация<span aria-hidden="true" className="ml-1">↓</span></button>
      </div>
      <PoolUpdatePanel />
      <PoolOverviewStrip
        overview={{ ...poolOverview, inFlight: (status?.inFlight ?? 0) + accounts.reduce((sum, account) => sum + (account.native ? account.inFlight : 0), 0) }}
        failure={statusError === null ? undefined : statusIsCached ? "stale" : "failed"}
        offline={status?.accepting === false}
        partial={nativeError !== null || nativeAccounts === null}
        weekly={overviewEntries.flatMap(({ title, kpi }) => {
          if (!kpi.inheritedWeekly) return [];
          const { low, high, nextStep } = kpi.inheritedWeekly;
          const range = low === high ? percent(low) : percent(low) + "–" + percent(high);
          return [title + " · общий потолок на неделю " + range +
            (nextStep === null ? "" : " · ближайшая ступень " + exactTime(nextStep))];
        })}
        loading={status === null}
        onFocusAttention={title => {
          const entry = overviewEntries.find(item => item.title === title);
          if (entry) focusProvider(entry.id);
        }}
      />
      <div className="space-y-2">
      <label className="flex min-h-9 items-center gap-2 text-sm">
        <input type="checkbox" className="h-4 w-4 shrink-0" checked={config?.vpnGuardEnabled??false} disabled={config===null||pending!==null} onChange={e=>void saveRouting({vpnGuardEnabled:e.target.checked})}/>
        Подчиняться VPN Guard
      </label>
      <p className="text-xs text-subtle-foreground">VPN Guard определяет, какие запросы Pooler может отправить. Проверка действует для всех провайдеров, кроме Kimi и Z.ai.</p>
      </div>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-subtle-foreground/75">
        {[
          { dot: "bg-success", label: "берёт трафик" },
          { dot: "bg-warning", label: "близко к лимиту или потолку" },
          { dot: "bg-destructive", label: "заблокирован до сброса" },
          {
            dot: "bg-muted-foreground",
            label: "в запасе, выключен или без данных",
          },
        ].map((entry) => (
          <span key={entry.label} className="inline-flex items-center gap-1.5">
            <span className={cn("size-1.5 rounded-full", entry.dot)} />
            {entry.label}
          </span>
        ))}
      </p>
      {browserNotice !== null && dialog === null ? <p role="status" className="text-sm text-muted-foreground">{browserNotice.text}</p> : null}
      {browserError !== null && dialog === null ? <p role="alert" className="text-sm text-destructive-text">{browserError.text}</p> : null}
      {statusError !== null && <p role="alert" className="text-sm text-destructive-text">{statusError}</p>}
      {error === null ? null : (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-surface-destructive px-3 py-2 text-sm text-destructive-text"
        >
          {error}
        </div>
      )}
      {leaseRelease !== null && (
        <NativeLeaseRelease
          key={leaseRelease}
          leaseId={leaseRelease}
          hosts={status?.hosts ?? []}
          load={leaseId => rpc.call("native.leaseDetail", { leaseId })}
          release={input => rpc.call("native.releaseUncertain", input)}
          released={notice => { setLeaseRelease(null); setLeaseNotice(notice); void refresh(); void refreshNative(); }}
          close={() => { setLeaseRelease(null); void refresh(); }}
        />
      )}
      {emptyPool && !statusIsCached ? (
        <div className="rounded-lg border border-dashed border-border px-5 py-6 text-center">
          <h2 className="text-sm font-semibold text-foreground">
            В пуле нет аккаунтов
          </h2>
          <p className="mx-auto mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground">
            Добавьте аккаунт, чтобы Pooler мог направлять через него запросы.
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <Button size="sm" onClick={() => void startClaude()}>
              Войти в Claude
            </Button>
            <Button size="sm" onClick={() => void startCodex()}>
              Войти в Codex
            </Button>
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            либо импортируйте вход этой машины через меню «Добавить аккаунт»
            нужного провайдера
          </p>
        </div>
      ) : null}
      {subscription && <RemoteSubscriptionPanel
        state={subscription}
        occupied={accounts.some(account => account.provider === "codex")}
        expanded={emptyPool}
        time={at => `${moment(at)} МСК`}
        set={input => rpc.call("remoteSubscription.set", input)}
        refresh={() => rpc.call("remoteSubscription.refresh", null)}
        clear={() => rpc.call("remoteSubscription.clear", null)}
        settled={refresh}
      />}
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
            description={external ? "Подключение через внешний пул."
              : `${provider.description} В работе: ${providerAccounts.reduce((n,a)=>n+a.inFlight,0)}; в очереди: ${providerAccounts.reduce((n,a)=>n+a.queuedRequests,0)}. ${capacities.size > 1 ? "Предел у каждого аккаунта свой." : `Предел на аккаунт: ${[...capacities][0] ?? config?.maxConcurrentRequestsPerAccount ?? 2}.`}`}
            action={
              <div className="flex flex-wrap items-center gap-2">
                {!external && <Switch
                  checked={status?.routing[provider.id] ?? true}
                  disabled={pending !== null}
                  aria-label={`Направлять треды ${provider.title}`}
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
                  <input type="checkbox" aria-label={`Только через VPN ${provider.title}`} checked={(config ?? DEFAULT_ACCOUNT_POOL_CONFIG).vpnOnlyProviders.includes(provider.id)} disabled={config === null || pending !== null}
                    onChange={e => void saveRouting({ vpnOnlyProviders: e.target.checked
                      ? [...(config?.vpnOnlyProviders ?? []).filter(value => value !== provider.id), provider.id]
                      : (config?.vpnOnlyProviders ?? []).filter(value => value !== provider.id) })} />Только VPN
                </label>
                {external || (managed && loading) ? null : <AddAccountMenu
                  prepare={managed || provider.id === "claude" || provider.id === "codex" || provider.id === "grok"}
                  provider={provider.id}
                  onChoose={(choice) => void chooseAdd(provider.id, choice)}
                />}
              </div>
            }
          >
            {provider.id === "codex" && status !== null && !external && <CodexResetMonitorStatus />}
            {managed && nativeError !== null ? <p role="alert" className="py-2.5 text-sm text-destructive-text">Не удалось загрузить аккаунты: {nativeError}</p> : null}
            {provider.id === "agy" && leaseNotice && <p role="status" className="py-2.5 text-sm">{leaseNotice}</p>}
            {provider.id === "agy" && stuckPlaces(stuck.filter(lease => !providerAccounts.some(account => ownsLease(account, lease))))}
            {remote && <RemoteCodexForm state={remote} save={input => rpc.call("remoteCodex.set", input)} />}
            {subscribed && <RemoteSubscriptionSummary state={subscribed} />}
            {external || (managed && nativeError !== null) ? null : loading ? (
              <p className="py-2.5 text-sm text-muted-foreground">Загрузка…</p>
            ) : providerAccounts.length === 0 ? (
              <p className="py-2.5 text-sm text-subtle-foreground">
                Аккаунтов пока нет.
              </p>
            ) : (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                modifiers={accountDragModifiers}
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
                              catch (error) { setError(knownUpdateError(error)); await refreshAll(); throw error; }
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
                                if (!result.account) throw new Error("Аккаунт удалён.");
                              } finally {
                                await refreshAll();
                              }
                            }}
                            account={account}
                            openBrowser={(url) => void openBrowser(account.id, url)}
                            browserPending={pending === `browser-${account.id}`}
                            browserNotice={browserNotice?.accountId === account.id ? browserNotice.text : null}
                            hosts={status?.hosts ?? []}
                            refreshError={error ?? (browserError?.accountId === account.id ? browserError.text : null)}
                            threshold={threshold}
                            current={account.id === currentId(account.provider)}
                            drainHours={
                              config?.reserveDrainHours ??
                              DEFAULT_ACCOUNT_POOL_CONFIG.reserveDrainHours
                            }
                            close={() => toggleAccountDetails(account.id)}
                            pending={pending !== null}
                            refreshing={pending === `refresh-${account.id}`}
                            quotaCheck={quotaCheck?.accountId === account.id ? quotaCheck : null}
                            reauthorize={() => account.native ? setDialog({ kind: "native-login", accountId: account.id })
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
          </SettingsSection>
          </div>
        );
      })}
      <section ref={routingSection} tabIndex={-1} aria-label="Маршрутизация"
        className="scroll-mt-4 rounded-lg border border-border px-4 outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <div className="py-2.5 text-sm font-medium text-foreground">
          Маршрутизация
        </div>
        <div className="divide-y divide-border border-t border-border">
          <ConfigFieldRow
            compact
            label="Балансировка"
            description="Учитывает загрузку и остаток квоты доступных аккаунтов. При выключенной балансировке Pooler выбирает по приоритету. На выбор аккаунта Antigravity не влияет."
            error={null}
          >
            <Switch
              checked={config?.routingStrategy === "balanced"}
              disabled={config === null || pending !== null}
              aria-label="Балансировка"
              onCheckedChange={(enabled) =>
                void saveRouting({
                  routingStrategy: enabled ? "balanced" : "sequential",
                })
              }
            />
          </ConfigFieldRow>
          <ConfigFieldRow
            compact
            label="Переход между выходами"
            description="По умолчанию при исчерпании квоты тред может перейти только на аккаунт с тем же сетевым выходом. Если включить, Pooler временно выберет доступный аккаунт проекта с его собственным выходом. После сброса квоты тред вернётся на исходный аккаунт. Ручной выбор сохраняется всегда."
            error={null}
          >
            <Switch
              checked={config?.pinnedFailover === true}
              disabled={config === null || pending !== null}
              aria-label="Переход между выходами"
              onCheckedChange={(enabled) => void saveRouting({ pinnedFailover: enabled })}
            />
          </ConfigFieldRow>
          <div className="py-2.5">
            <div className="text-sm text-foreground">Окна расхода</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              Когда каждый резервный аккаунт подключается к основным — в рабочих
              часах до его недельного сброса.
            </div>
            {reserveAccounts.length === 0 ? (
              <p className="mt-2 text-xs text-subtle-foreground/75">
                Резервных аккаунтов пока нет.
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
                      aria-label={`Окна расхода ${provider.title}`}
                    >
                      <thead className="text-subtle-foreground/75">
                        <tr>
                          <th className="py-1 pr-3 font-normal">Аккаунт</th>
                          <th className="py-1 pr-3 font-normal">
                            Откроется (UTC+3)
                          </th>
                          <th className="py-1 pr-3 font-normal">
                            Недельный сброс (UTC+3)
                          </th>
                          <th className="py-1 font-normal">Потолок сейчас</th>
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
                                  ? "сброс неизвестен"
                                  : opens <= Date.now()
                                    ? "уже открыто"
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
            label="Часы расхода резерва"
            description="Рабочие часы до недельного сброса, когда резервные аккаунты подключаются к основным."
            error={null}
          >
            <Input
              type="number"
              min="1"
              max="168"
              step="1"
              aria-label="Часы расхода резерва"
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
            label="Выходные"
            description="Дни, которые пул считает нерабочими: их часы не двигают аккаунт к сбросу, поэтому на выходных потолки остаются низкими."
            error={routingError}
          >
            <div>
              <div className="flex flex-wrap gap-1" aria-label="Выходные">
                {WEEKDAY_LABELS.map((title, day) => {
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
      {config && <Collapsible className="pool-settings rounded-lg border border-border px-4">
        <CollapsibleTrigger className="flex w-full items-center gap-2 py-2.5 text-sm font-medium">
          <Icon name="ChevronRight" className="size-4 transition-transform [[data-state=open]>&]:rotate-90" />
          Общие недельные правила
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-4 pb-4">
          <p className="pool-settings-help">Для аккаунтов без личного недельного правила. Ступени отсчитываются от сброса каждого аккаунта. Чтобы вернуть прежние пороги, выберите «Снять общее правило» и сохраните.</p>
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
          Дополнительно
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="divide-y divide-border border-t border-border">
            <ConfigFieldRow
              label="Базовый URL upstream Anthropic"
              description="QA-переопределение для трафика Anthropic."
              error={configErrors.anthropicUpstreamBaseUrl}
            >
              <Input
                aria-label="Базовый URL upstream Anthropic"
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
              label="Базовый URL upstream Codex"
              description="QA-переопределение для трафика ChatGPT Codex."
              error={configErrors.codexUpstreamBaseUrl}
            >
              <Input
                aria-label="Базовый URL upstream Codex"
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
            <ConfigFieldRow label="Одновременных запросов на аккаунт"
              description="Предел запросов Pooler на аккаунт для всех машин и клиентов. Свой предел аккаунта, если он есть, задаётся в его карточке."
              error={configErrors.maxConcurrentRequestsPerAccount}>
              <Input type="number" min="1" max="32" step="1" aria-label="Одновременных запросов на аккаунт"
                disabled={config === null || pending !== null} value={drafts.maxConcurrentRequestsPerAccount}
                onChange={event => updateConfigDraft("maxConcurrentRequestsPerAccount",event.target.value)}
                onBlur={() => void saveConfigField("maxConcurrentRequestsPerAccount")}
                onKeyDown={event => {if(event.key === "Enter") event.currentTarget.blur();}} />
            </ConfigFieldRow>
            {([
              ["fiveHourSwitchThreshold", "Фиксированный потолок 5 ч, %"],
              ["weeklySwitchThreshold", "Фиксированный потолок 7 д, %"],
              ["switchThreshold", "Порог для остальных окон"],
            ] as const).map(([field, label]) => (
              <ConfigFieldRow key={field} label={label}
                description={field === "switchThreshold"
                  ? "Доля использованной квоты. Действует для расчётного цикла Cursor и для окон 5 ч и 7 д без отдельного потолка. На аккаунты Antigravity не действует."
                  : `${config?.[field] == null ? `Унаследован потолок ${thresholdPercent(threshold.switchThreshold)}%.` : "Задан отдельный потолок."} Пустое поле возвращает общий порог. На аккаунты Antigravity не действует.`}
                error={configErrors[field]}>
                <Input type="number" min="0" max={field === "switchThreshold" ? 1 : 100} step="any" aria-label={label}
                  className={field === "switchThreshold" ? undefined : "min-w-0 max-w-full box-border"}
                  aria-invalid={configErrors[field] === null ? undefined : true}
                  disabled={config === null || pending !== null}
                  placeholder={field === "switchThreshold" ? undefined : thresholdPercent(threshold.switchThreshold)}
                  value={drafts[field]}
                  onChange={event => updateConfigDraft(field, event.target.value)}
                  onBlur={event => {
                    if (event.currentTarget.validity.badInput) {
                      setConfigErrors(current => ({ ...current, [field]: "Введите число." }));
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
          Токены машин
        </CollapsibleTrigger>
        <CollapsibleContent className="border-t border-border">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5">
            <p className="text-xs text-muted-foreground">
              {status === null ? "Загрузка…" : hubHosts}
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
                  Обновить {host.hostName ?? host.hostId}
                </Button>
              ))}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
      <PoolSelectedAccounts accounts={PROVIDERS.map(provider => ({
        provider: provider.title, account: currentLabel(provider.id),
      }))} />
      <PoolTechnicalDetails>
        Хаб {status?.accepting ? "принимает" : "не принимает"} ·{" "}
        {status?.inFlight ?? 0} в работе · используют {hubHosts}
        {statusIsCached ? " · устаревшие данные" : null}
        {status?.vpn?.blockedProviders.length ? " · защищённые провайдеры заблокированы политикой сети" : null}
      </PoolTechnicalDetails>
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
      >
        {dialog?.kind === "priority" && selectedAccount !== null ? (
          <DialogFrame
            title="Приоритет"
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDialog}>
                  Отмена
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
                  Сохранить
                </Button>
              </>
            }
          >
            {error === null ? null : <p role="alert" className="text-sm text-destructive-text">{error}</p>}
            <p className="text-sm text-muted-foreground">
              Меньшие числа идут первыми в порядке переключения. При равенстве —
              в порядке добавления. Текущие разговоры остаются на своём
              аккаунте.
            </p>
            <Input
              type="number"
              aria-label="Приоритет аккаунта"
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
            />
          </DialogFrame>
        ) : null}
        {dialog?.kind === "role" && selectedAccount !== null ? (
          <DialogFrame
            title="Роль"
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDialog}>
                  Отмена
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
                  Сохранить
                </Button>
              </>
            }
          >
            {error === null ? null : <p role="alert" className="text-sm text-destructive-text">{error}</p>}
            <p className="text-sm text-muted-foreground">
              Основные аккаунты берут трафик как обычно. Резервные включаются,
              только когда ни один основной не подходит или близок недельный сброс, и всегда остаются под
              своим недельным потолком.
            </p>
            <div className="flex gap-2">
              {(["primary", "reserve"] as const).map((role) => (
                <Button
                  key={role}
                  variant={roleDraft === role ? undefined : "outline"}
                  aria-pressed={roleDraft === role}
                  onClick={() => setRoleDraft(role)}
                >
                  {role === "primary" ? "Основной" : "Резерв"}
                </Button>
              ))}
            </div>
          </DialogFrame>
        ) : null}
        {dialog?.kind === "cap" && selectedAccount !== null ? (
          <DialogFrame
            title="Недельный потолок"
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
                  Убрать потолок
                </Button>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDialog}>
                  Отмена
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
                        early: Number(capDraft.early),
                        late: Number(capDraft.late),
                      } };
                      await rpc.call("account.setCap", change);
                      setDialog(null);
                    })
                  }
                >
                  Сохранить
                </Button>
              </>
            }
          >
            {error === null ? null : <p role="alert" className="text-sm text-destructive-text">{error}</p>}
            <p className="text-sm text-muted-foreground">
              Пул перестаёт трогать аккаунт, когда недельный расход достигает
              предела, который растёт от значения в начале недели к значению у
              сброса по мере рабочего времени. Доли от 0 до 1.
              {selectedAccount.cap === null &&
              selectedAccount.role === "reserve"
                ? " Резервные аккаунты работают от 0.15 до 0.98, пока потолок не задан."
                : ""}
              {selectedAccount.capsBothWindows ? " Тот же потолок действует и на окно 5 часов. Остаток после него расходуют только приоритетные треды." : ""}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <Input
                type="number"
                min="0"
                max="1"
                step="0.01"
                aria-label="Потолок в начале недели"
                value={capDraft.early}
                onChange={(event) =>
                  setCapDraft((current) => ({
                    ...current,
                    early: event.target.value,
                  }))
                }
              />
              <Input
                type="number"
                min="0"
                max="1"
                step="0.01"
                aria-label="Потолок к сбросу"
                value={capDraft.late}
                onChange={(event) =>
                  setCapDraft((current) => ({
                    ...current,
                    late: event.target.value,
                  }))
                }
              />
            </div>
          </DialogFrame>
        ) : null}
        {dialog?.kind==='draft-account'?<DialogFrame title={`Новый аккаунт ${PROVIDERS.find(entry=>entry.id===dialog.provider)?.title}`} footer={<Button disabled={pending!==null||!draftEmail.trim()} onClick={()=>void run('add-draft',async()=>{
          const added=await rpc.call('account.add',{provider:dialog.provider,source:{kind:'draft',email:draftEmail.trim()},label:draftLabel.trim()||draftEmail.trim(),priority:100});
          setExpandedAccount(added.id);
          setDialog(dialog.signIn?{kind:'native-login',accountId:added.id}:null);
        })}>Создать и настроить</Button>}>
          <AccountDraftForm email={draftEmail} label={draftLabel} onEmail={setDraftEmail} onLabel={setDraftLabel}/>
          {error?<p role="alert" className="text-sm text-destructive-text">{error}</p>:null}
        </DialogFrame>:null}
        {dialog?.kind === "api-key" ? (
          <DialogFrame
            title={dialog.provider === "claude" ? "Добавить API-ключ Anthropic" : `Добавить ${dialog.provider === "devin" ? "PAT" : "API-ключ"} ${PROVIDERS.find((entry) => entry.id === dialog.provider)?.title ?? dialog.provider}`}
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDialog}>
                  Отмена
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
                  Добавить ключ
                </Button>
              </>
            }
          >
            <p className="text-sm text-muted-foreground">
              {dialog.provider === "claude" ? "Платный запасной вариант; " : null}
              Ключ хранится в защищённом каталоге секретов пула аккаунтов.
            </p>
            <Input
              type="password"
              autoComplete="off"
              aria-label={dialog.provider === "devin" ? "Devin PAT" : `API-ключ ${dialog.provider === "claude" ? "Anthropic" : PROVIDERS.find((entry) => entry.id === dialog.provider)?.title ?? dialog.provider}`}
              placeholder={dialog.provider === "claude" ? "sk-ant-…" : dialog.provider === "devin" ? "cog_…" : undefined}
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </DialogFrame>
        ) : null}
        {dialog?.kind === "remove" && selectedAccount !== null ? (
          <DialogFrame
            title={`Удалить ${accountFullName(selectedAccount)}?`}
            footer={
              <>
                <span className="flex-1" />
                <Button variant="outline" onClick={closeDialog}>
                  Отмена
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
                  Удалить
                </Button>
              </>
            }
          >
            <p className="text-sm text-muted-foreground">
              Файл секрета аккаунта будет удалён. Если других аккаунтов в пуле
              нет, треды вернутся к входу своей машины.
            </p>
          </DialogFrame>
        ) : null}
        {dialog?.kind === "native-login" ? <DialogFrame title="Вход в Antigravity" footer={<Button onClick={closeDialog}>Готово</Button>}>
          <p>Вход в Google выполняет официальный клиент Antigravity на машине аккаунта{accounts.flatMap(account => account.id === dialog.accountId && account.native ? `: ${accountMachines(account.native, status?.hosts ?? [])}` : [])}. Pooler не получает пароль и код.</p>
          <p>Сначала выберите выход в разделе «Доступ и маршрут»: вход пойдёт через него. Затем войдите в клиенте на этой машине и включите аккаунт.</p>
          <p>Проверить вход можно кнопкой «Проверить аккаунт» в блоке «Особенности Antigravity» карточки.</p>
        </DialogFrame> : null}
        {dialog?.kind==='agy-login'?<DialogFrame title="Вход в Antigravity" footer={loginDone?<Button onClick={closeDialog}>Готово</Button>:<Button disabled={!agyStep||!pastedCode.trim()||pending!==null} onClick={()=>void run('agy-complete',async()=>{
          if(!agyStep)return;
          const added=await rpc.call('agyLogin.complete',{sessionId:agyStep.sessionId,pasted:pastedCode});
          setPastedCode('');setAgyStep(null);setLoginDone(added.label);
        })}>Завершить</Button>}>
          {loginDone?<p>Аккаунт добавлен: {loginDone}</p>:<>
            <p>Авторизуйте личную подписку Antigravity в Google. Вход сохранится на сервере пула.</p>
            <p>После подтверждения Google покажет код авторизации. Скопируйте код в это поле и нажмите «Завершить». Адрес из строки браузера копировать не нужно.</p>
            <Button variant="outline" disabled={!agyStep||pending!==null} onClick={()=>agyStep&&run("agy-browser",async()=>{await rpc.call("agyLogin.openBrowser",{sessionId:agyStep.sessionId});})}>Открыть Google в Helium</Button>
            <Input aria-label="Код авторизации Google" value={pastedCode} autoComplete="off" spellCheck={false} type="password" onChange={e=>setPastedCode(e.target.value)}/>
            <p>Вход действует 10 минут. Нужна уже активированная личная подписка Antigravity; корпоративный вход не поддерживается.</p>
          </>}
          {error?<p role="alert">{error}</p>:null}
        </DialogFrame>:null}
        {dialog?.kind === "claude-login" ? (
          <LoginDialog
            provider="claude"
            firstSignIn={firstSignIn}
            grokStep={null}
            reauthorizing={reauthorizeAccountId === null ? null : status?.accounts.find(account => account.id === reauthorizeAccountId)?.email ?? "этого аккаунта"}
            loginStep={loginStep}
            codexStep={null}
            loginDone={loginDone}
            pending={pending !== null}
            pastedCode={pastedCode}
            countdown={0}
            error={error ?? (browserError?.accountId === reauthorizeAccountId ? browserError.text : null)}
            close={closeDialog}
            openUrl={url=>{if(reauthorizeAccountId!==null){void openBrowser(reauthorizeAccountId,url);return true;}return navigate.openUrl(url);}}
            openAccountUrl={reauthorizeAccountId === null ? undefined : url => void openBrowser(reauthorizeAccountId, url)}
            browserNotice={browserNotice?.accountId === reauthorizeAccountId ? browserNotice.text : null}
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
            reauthorizing={reauthorizeAccountId === null ? null : (() => { const target = status?.accounts.find(account => account.id === reauthorizeAccountId); return (firstSignIn ? target?.email : null) ?? target?.label ?? "этого аккаунта"; })()}
            codexStep={codexStep}
            grokStep={null}
            loginDone={loginDone}
            pending={pending !== null}
            pastedCode=""
            countdown={countdown}
            error={error ?? (browserError?.accountId === reauthorizeAccountId ? browserError.text : null)}
            close={closeDialog}
            openUrl={url => {
              if (reauthorizeAccountId === null) return navigate.openUrl(url);
              void openBrowser(reauthorizeAccountId, url);
              return true;
            }}
            openAccountUrl={reauthorizeAccountId === null ? undefined : url => void openBrowser(reauthorizeAccountId, url)}
            browserNotice={browserNotice?.accountId === reauthorizeAccountId ? browserNotice.text : null}
            setPastedCode={() => {}}
            complete={() => {}}
            restart={() => void startCodex(reauthorizeAccountId ?? undefined)}
          />
        ) : null}
        {dialog?.kind === "grok-login" ? (
          <LoginDialog
            provider="grok"
            firstSignIn={firstSignIn}
            reauthorizing={reauthorizeAccountId === null ? null : status?.accounts.find(account => account.id === reauthorizeAccountId)?.email ?? "этого аккаунта"}
            loginStep={null}
            codexStep={null}
            grokStep={grokStep}
            loginDone={loginDone}
            pending={pending !== null}
            pastedCode=""
            countdown={countdown}
            error={error ?? (browserError?.accountId === reauthorizeAccountId ? browserError.text : null)}
            close={closeDialog}
            openUrl={url => {
              if (reauthorizeAccountId === null) return navigate.openUrl(url);
              void openBrowser(reauthorizeAccountId, url);
              return true;
            }}
            openAccountUrl={reauthorizeAccountId === null ? undefined : url => void openBrowser(reauthorizeAccountId, url)}
            browserNotice={browserNotice?.accountId === reauthorizeAccountId ? browserNotice.text : null}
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
  if (account.drainOnce) return "Временно снят — до исчерпания";
  return `${percent(curve.early)} → ${percent(curve.late)}${
    account.capLimit === null ? "" : ` · сейчас ${percent(account.capLimit)}`
  }`;
}

/** Every scale of one account, with the ceiling it is held to. */
function AccountQuotas({ account, threshold }: { account: PoolAccount; threshold: PoolThresholdConfig }) {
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
        ) : account.quotaGroups ? <>{account.quotaGroups.map(row => (
          <QuotaDetail key={JSON.stringify([row.group, row.window])} label={`${row.window === "fiveHour" ? "5 часов" : "7 дней"} · ${row.group}`}
            quota={shared(row.utilization, row.resetAt, null)} threshold={row.limit} stale={account.quotaStale?.[row.window]} />
        ))}</> : <>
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
            <QuotaDetail label="5 часов" quota={shared(account.fiveHourUtilization, account.fiveHourResetAt, account.fiveHourStatus)} threshold={limits.fiveHour} stale={account.quotaStale?.fiveHour} />}
          {!account.limitWindows.some(window => window.windowMinutes === 10080 || (window.windowMinutes === null && account.provider === "codex" && window.slot === "secondary")) &&
            (account.sevenDayUtilization !== null || account.sevenDayResetAt !== null || account.sevenDayStatus !== null) &&
            <QuotaDetail label={account.provider === "cursor" ? "Расчётный период" : "7 дней"} quota={shared(account.sevenDayUtilization, account.sevenDayResetAt, account.sevenDayStatus)} threshold={weeklySkipAt} stale={account.quotaStale?.weekly} />}
          {modelFamilySchema.options.map(family => {
            const quota = account.familyWeekly[family];
            return quota && <QuotaDetail key={family} label={FAMILY_LABELS[family]} quota={quota} threshold={limits.familyWeekly ?? limits.weekly} />;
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
  close,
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
  close: () => void;
  act: (action: "toggle" | "refresh" | "remove" | "drain" | "lend" | "role" | "priority" | "cap") => void;
  pending: boolean;
  refreshing: boolean;
  quotaCheck: QuotaCheck | null;
  reauthorize: () => void;
}) {
  const [autopilotPending, setAutopilotPending] = useState(false);
  const [autopilotError, setAutopilotError] = useState<string|null>(null);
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
  const role = account.role === "reserve" ? "Резерв" : "Основной";
  const lent = drainsAllProjects(account);
  const projectAccess = lent ? "Временно все проекты" : account.projects?.onlySelected ? "Только выбранные проекты" : "Все проекты";
  const storedError = account.error && accountErrorText(account.error);
  // A check that fails for the stored reason would only repeat it.
  const refreshText = refreshError === null ? null : knownAccountError(refreshError) ?? refreshError;
  const checked = quotaCheck && !refreshing ? quotaCheckText(account, quotaCheck, { shownAbove: storedError }) : null;
  return (
    <section id={`pool-account-${account.id}`} aria-label={accountFullName(account)} className="pool-settings pool-account-card mb-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="pool-settings-heading [overflow-wrap:anywhere]">{accountFullName(account)}</h3>
        <Button size="sm" variant="ghost" className="pool-settings-link" onClick={close}>Свернуть</Button>
      </div>
      {storedError && <p role="alert" className="text-sm text-destructive-text">{storedError}</p>}
      {[account.notice, checked?.failed ? undefined : account.quotaReason].map(text => text && <p key={text} role="alert" className="text-sm text-destructive-text">{text}</p>)}
      {refreshText !== null && refreshText !== storedError ? <p role="alert" className="text-sm text-destructive-text">{refreshText}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <SettingsBadge>{tier(account)}</SettingsBadge>
        <SettingsBadge>{statusPresentation(account, threshold).label}</SettingsBadge>
        <SettingsBadge>{role}</SettingsBadge>
        {current && <SettingsBadge>Текущий</SettingsBadge>}
        {lent && <SettingsBadge>Временно все проекты</SettingsBadge>}
      </div>
      {account.closedChats && <p role="status" className={cn("text-sm", account.closedChats.lasting > 0 ? "text-warning-text" : "text-muted-foreground")}>{closedChatsText(account.closedChats)}</p>}
      <TeamKeysNotice account={account} threshold={threshold} locale={pageLocale()} />
      <div className="space-y-3">
        <AccountQuotas account={account} threshold={threshold} />
      </div>
      <WeeklyBudgetForm account={account} cap={account.weeklyBudget || account.weeklySpending?.inherited ? null : cap} noQuota={noQuota} save={saveWeekly} deadline={timestamp => moment(timestamp) + " МСК"} />
      <details>
        <summary>Доступ и маршрут <span>{role} · {projectAccess}</span></summary>
        <div className="space-y-3 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <span>{role} · приоритет {account.priority}</span>
            <Button size="sm" variant="outline" disabled={pending || projectsUnsaved || rulesUnsaved || quotaUnsaved || emailUnsaved} onClick={() => act("role")}>Изменить роль</Button>
            <Button size="sm" variant="outline" disabled={pending || projectsUnsaved || rulesUnsaved || quotaUnsaved || emailUnsaved} onClick={() => act("priority")}>Изменить приоритет</Button>
          </div>
          {account.role === "reserve" && !account.drainOnce ? (
            <p className="text-sm text-muted-foreground">
              {`Используется, только когда ни один основной аккаунт не подходит, или за ${drainHours} рабочих часов до его недельного сброса.`}
            </p>
          ) : null}
          <section className="pool-settings-section">
            <label className="pool-settings-toggle">
              <input type="checkbox" checked={account.autopilotAllowed} disabled={pending || autopilotPending}
                onChange={async event => {
                  const allowed = event.target.checked;
                  setAutopilotPending(true); setAutopilotError(null);
                  try { await saveAutopilot(allowed, account.autopilotAllowed); }
                  catch { setAutopilotError("Не удалось сохранить разрешение. Обновите данные и повторите."); }
                  finally { setAutopilotPending(false); }
                }} />
              Разрешить автопилоту
            </label>
            <p className="pool-settings-help">Для клиентов с назначением «автопилот». Ограничения проектов и квот сохраняются; ручная работа не меняется.</p>
            {autopilotError && <p role="alert">{autopilotError}</p>}
          </section>
          <AccountEgressForm key={account.id} accountId={account.id} provider={account.provider} unavailable={exitUnavailable(account)} scope={account.exitScope} hosts={hosts} saved={exitSaved} />
          <section className="pool-settings-section">
            <label className="pool-settings-field pool-settings-inline pool-settings-number"><span>Одновременная работа</span>
              {parts.capacity ?? <><output aria-label="Одновременная работа">{account.concurrencyLimit} · общий предел пула</output>
                <span className="pool-settings-help">Запросов на всех машинах. Меняется в «Дополнительно» внизу страницы.</span></>}
            </label>
          </section>
          {modelRulesApply(account.provider) && <AccountModelRulesForm account={account} save={saveModelRules} onUnsavedChange={setRulesUnsaved} />}
          <AccountProjectsForm account={account} loadProjects={loadProjects} save={saveProjects} onUnsavedChange={setProjectsUnsaved} />
          <AccountPolicyForm account={account} thresholds={account.limits ? NO_COMMON_CEILING : poolThresholds(threshold, account.provider)} drainHours={inheritedDrainHours} save={savePolicy} onUnsavedChange={setQuotaUnsaved} />
          <section className="pool-settings-section">
          <label className="pool-settings-toggle">
            <input type="checkbox" checked={account.drainOnce === true} disabled={pending}
              onChange={() => act("drain")} />
            Использовать до исчерпания
          </label>
          <p className="pool-settings-help">
            Приоритет внутри разрешённых этому аккаунту проектов — без ограничения по роли, расписанию, недельному потолку и досрочному переключению.
            Ограничение «Только выбранные проекты» сохраняется, а аккаунты, назначенные проекту, остаются впереди общих.
            Выключится при первом исчерпанном лимите провайдера. Сброс лимита выполняется вручную.
          </p>
          {account.drainOnce === true && (
            <div className="ml-6 grid gap-2 border-l-2 border-warning pl-3">
              <label className="pool-settings-toggle">
                <input type="checkbox" checked={account.drainAllProjects === true} disabled={pending}
                  onChange={() => act("lend")} />
                Временно пустить во все проекты с высшим приоритетом
              </label>
              <p className="pool-settings-help">
                Временно снимает ограничение «Только выбранные проекты» и ставит аккаунт выше аккаунтов, привязанных к другим проектам,
                в том числе для запросов без проекта. Разговоры с сохранённым домашним аккаунтом или с ручным выбором аккаунта остаются на нём.
                Не включайте для клиентских аккаунтов под NDA.
                Выключится вместе с «Использовать до исчерпания» при первом исчерпанном лимите.
              </p>
            </div>
          )}
          </section>
        </div>
      </details>
      <details open={account.draft || account.awaitsSignIn ? true : undefined}>
        <summary>Аккаунт и действия</summary>
        <div className="space-y-3 pb-3">
          <div className="pool-settings-footer">
          <Button size="sm" variant="outline" aria-busy={refreshing} disabled={pending || !!account.draft} onClick={() => act("refresh")}>
            {refreshing ? "Обновляю квоты…" : "Обновить квоты"}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" aria-label="Другие действия аккаунта">
                Ещё <Icon name="MoreHorizontal" className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={pending || !!account.draft} onSelect={() => act("toggle")}>
                {account.enabled ? "Выключить" : "Включить"}
              </DropdownMenuItem>
              {canSignInAgain(account) && (
                <DropdownMenuItem disabled={pending || projectsUnsaved || quotaUnsaved || emailUnsaved} onSelect={reauthorize}>
                  {account.draft || account.awaitsSignIn ? "Войти в аккаунт" : "Авторизоваться заново"}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={pending} className="text-destructive-text" onSelect={() => act("remove")}>
                Удалить
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {account.draft || account.awaitsSignIn ? <Button size="sm" disabled={pending || projectsUnsaved || rulesUnsaved || quotaUnsaved || emailUnsaved} onClick={reauthorize}>Войти в аккаунт</Button>:null}
          </div>
          {checked && <p role="status" className={cn("text-sm [overflow-wrap:anywhere]", checked.failed ? "text-destructive-text" : "text-muted-foreground")}>{checked.text}</p>}
          <section className="pool-browser-section">
            <div className="pool-browser-actions">
              <Button size="sm" variant="outline" disabled={pending || !!browserUnavailable(account)} onClick={() => openBrowser()}>
                <Icon name="ExternalLink" className="size-4" />
                {browserPending && !showBrowserUrl ? "Открываю…" : "Открыть в браузере"}
              </Button>
              <button type="button" className="pool-settings-link" aria-expanded={showBrowserUrl} aria-controls="pool-browser-link" onClick={() => setShowBrowserUrl(value => !value)} disabled={browserPending || !!browserUnavailable(account)}>
                {showBrowserUrl ? "Скрыть ссылку" : "Открыть другую ссылку"}
              </button>
            </div>
            <p className="pool-settings-help">{browserUnavailable(account) ?? "Отдельный профиль · на машине Pooler"}</p>
            {showBrowserUrl && <div id="pool-browser-link" className="pool-browser-link">
              <label className="pool-settings-field" htmlFor="pool-browser-url">
                Ссылка для открытия
                <Input id="pool-browser-url" className="pool-settings-control" type="url" autoComplete="off" placeholder="https://…" value={browserUrl} onChange={event => setBrowserUrl(event.target.value)} disabled={browserPending} />
              </label>
              <Button size="sm" variant="outline" disabled={pending || !browserUrl.trim()} onClick={() => openBrowser(browserUrl)}>
                {browserPending ? "Открываю…" : "Открыть ссылку"}
              </Button>
            </div>}
            {browserNotice === null ? null : <p role="status" className="pool-settings-help">{browserNotice}</p>}
          </section>
          {(account.kind === "api-key" || account.manualEmail) && <AccountEmailForm email={account.email} save={saveEmail} onUnsavedChange={setEmailUnsaved} />}
        </div>
      </details>
      <AccountSpecifics provider={PROVIDERS.find(({ id }) => id === account.provider)!.title} items={[...savedResets(account), ...parts.specifics ?? []]} open={!!account.stuckSessions} />
      <details>
        <summary>Диагностика</summary>
        <dl className="grid grid-cols-[minmax(0,7rem)_1fr] gap-x-3 gap-y-2 pb-3 text-sm">
        {!account.email?.includes("@") ? null : (
          <>
            <dt className="text-muted-foreground">Почта</dt>
            <dd className="break-all">{account.email}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Тип</dt>
        <dd>
          {account.kind === "oauth"
            ? `OAuth · ${account.provider === "claude" ? "claude.ai" : account.provider === "agy" ? "Google" : account.provider === "grok" ? "xAI" : "ChatGPT"}`
            : "API-ключ"}
        </dd>
        <dt className="text-muted-foreground">Приоритет</dt>
        <dd>{account.priority}</dd>
        <dt className="text-muted-foreground">Запросы через пул</dt>
        <dd>{account.unavailable?.includes("requests") ? `Недоступно. ${NATIVE_UNAVAILABLE_TEXT.requests}`
          : `${account.successfulRequests.toLocaleString("ru-RU")} успешных с момента начала учёта`}</dd>
        <dt className="text-muted-foreground">Использован</dt>
        <dd>
          {account.lastUsedAt === null
            ? "Никогда"
            : `${relative(account.lastUsedAt)}${account.lastUsedHostName === null ? "" : ` · ${account.lastUsedHostName}`}`}
        </dd>
        <dt className="text-muted-foreground">Квоты обновлены</dt>
        <dd>
          {account.observedAt === null
            ? "Никогда"
            : relative(account.observedAt)}
        </dd>
        {providerId === null || providerId === undefined ? null : (
          <>
            <dt className="text-muted-foreground">ID аккаунта</dt>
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
  return [{ title: "Сохранённые сбросы", ...(account.resetCredits ? { hint: String(account.resetCredits.availableCount) } : {}), content: <div className="space-y-2 text-sm">
    {account.resetCredits === null ? (
      <div className="text-muted-foreground">Данные о ручных сбросах пока недоступны.</div>
    ) : (
      <>
        <div>Доступно: {account.resetCredits.availableCount} · проверено {relative(account.resetCredits.observedAt)}</div>
        {account.resetCredits.credits === null ? (
          <div className="text-muted-foreground">Сроки действия не удалось получить.</div>
        ) : account.resetCredits.credits.map((credit, index) => (
          <div key={index} className="text-muted-foreground">
            <div>{credit.title ?? "Полный сброс"}{credit.remaining === undefined ? "" : ` · сбросов: ${credit.remaining}`}</div>
            <div>{savedResetDeadline(credit.expiresAt)}</div>
            {credit.limitTypes?.length ? <div>Обновляет: {credit.limitTypes.map(resetLimitLabel).join(", ")}</div> : null}
            {credit.usableNow === false ? <div>{credit.requiresLimit ? "Можно использовать при достижении лимита" : "Сейчас нельзя применить"}</div> : null}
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
      title={reauthorizing === null || firstSignIn ? `Вход в ${name}` : `Повторная авторизация ${name}`}
      className="sm:max-w-xl"
      footer={
        loginDone !== null ? (
          <>
            <span className="flex-1" />
            {reauthorizing === null ? <Button variant="outline" onClick={restart}>Добавить ещё</Button> : null}
            <Button onClick={close}>Готово</Button>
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
              Завершить
            </Button>
          </>
        ) : null
      }
    >
      <StepIndicator step={loginDone === null ? 2 : 3} />
      {loginDone !== null ? (
        <div>
          <h3 className="text-base font-semibold">{reauthorizing === null ? "Подключён" : firstSignIn ? "Вход выполнен:" : "Авторизация обновлена:"} {loginDone}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {reauthorizing === null ? `Аккаунт добавлен в пул ${name}. Квоты обновляются в фоне.` : firstSignIn ? "Аккаунт пока выключен и не получает запросы. Проверьте настройки и включите его в карточке: «Ещё» → «Включить»." : "Настройки сохранены. Выключенный аккаунт остаётся выключенным; роль и проекты не меняются."}
          </p>
        </div>
      ) : url === undefined ? (
        error !== null ? (
          <div className="space-y-3">
            <p className="text-sm text-destructive-text">{error}</p>
            <Button variant="outline" onClick={restart}>
              Попробовать снова
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Запускаю вход…</p>
        )
      ) : (
        <>
          {error === null ? null : <div className="space-y-2">
            <p role="alert" className="text-sm text-destructive-text">{error}</p>
            <Button variant="outline" disabled={pending} onClick={restart}>Попробовать снова</Button>
          </div>}
          <p className="text-sm text-muted-foreground">
            {provider === "claude"
              ? "Войдите на claude.ai и вставьте код с последней страницы."
              : provider === "grok"
                ? "Откройте страницу проверки, войдите в xAI и введите этот код."
                : "Откройте страницу проверки, войдите в ChatGPT и введите этот код."}
          </p>
          {reauthorizing === null ? null : <p className="text-sm text-muted-foreground">Войдите именно в {reauthorizing}. Вход в другой аккаунт не заменит эту подписку.</p>}
          {deviceStep === null ? null : (
            <UserCodeBlock userCode={deviceStep.userCode} />
          )}
          <AuthorizationUrlRow name={name} url={url} openUrl={openUrl} />
          {openAccountUrl === undefined ? null : <div className="space-y-1">
            <Button variant="outline" disabled={pending} onClick={() => openAccountUrl(url)}>Открыть в профиле аккаунта</Button>
            <p className="text-sm text-muted-foreground">Окно откроется на машине Pooler.</p>
            {browserNotice === null ? null : <p role="status" className="text-sm text-muted-foreground">{browserNotice}</p>}
          </div>}
          {provider === "claude" ? (
            <Input
              aria-label="Код авторизации Claude"
              placeholder="Вставьте code#state сюда"
              value={pastedCode}
              onChange={(event) => setPastedCode(event.target.value)}
            />
          ) : (
            <p className="text-center text-sm text-muted-foreground">
              Жду авторизацию… осталось {Math.floor(countdown / 60)}:
              {String(countdown % 60).padStart(2, "0")}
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
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const [compact, buttonRef] = useCompactHeader(isCompactViewport);
  const [status, setStatus] = useState<ThreadAccountStatus | null>(null);
  const [choices,setChoices]=useState<import('./src/rpc.js').ThreadAccountChoices|null>(null);
  const [selectionError,setSelectionError]=useState<string|null>(null);
  const [switching,setSwitching]=useState(false);
  const [nativeChoices,setNativeChoices]=useState<NativeThreadChoices|null>(null);

  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  // The ceilings on the scales come from the pool settings. Without them the dialog shows no scales.
  const [config, setConfig] = useState<AccountPoolConfig | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    rpc.call("config.get", null).then(next => { if (live) setConfig(next); }).catch(() => undefined);
    return () => { live = false; };
  }, [open, rpc]);
  useEffect(() => {
    let disposed = false;
    let running = false;
    setStatus(null);
    setError(false);
    const refresh = async () => {
      if (running) return;
      running = true;
      try {
        const result = await rpc.call("thread.account", { threadId });
        if (!disposed) { setStatus(result); setError(false); }
      } catch (error) {
        if (disposed) return;
        if (typeof error === "object" && error !== null &&
            "serverCode" in error && error.serverCode === "federation_plugin_not_federated") {
          clearInterval(timer);
          setOpen(false);
          setStatus({ state: "unsupported", account: null, lastUsedAt: null });
          return;
        }
        setError(true);
      } finally { running = false; }
    };
    const timer = setInterval(() => void refresh(), 15000);
    void refresh();
    return () => { disposed = true; clearInterval(timer); };
  }, [rpc, threadId]);
  // The route can change while thread.account remains "unobserved". Poll
  // choices while open, but only invalidate a switch when its context ends.
  const pickerContext=useRef(0);
  const completedSwitches=useRef(0);
  useEffect(()=>{
    const clearPicker=()=>{
      pickerContext.current++;
      setChoices(null);
      setNativeChoices(null);
      setSelectionError(null);
    };
    if(!open || error || !status || status.state==='bypassed' || status.state==='unsupported'){
      clearPicker();
      return;
    }
    let disposed=false;
    const before=completedSwitches.current;
    rpc.call('thread.accountChoices',{threadId}).then(value=>{
      if(disposed)return;
      if(value.available===false){
        clearPicker();
        // A read started before a move completed may still name the old account.
        if(before===completedSwitches.current)setNativeChoices(value.native??null);
        return;
      }
      // A read started before the switch completed may still show the old pin.
      if(before!==completedSwitches.current)return;
      setChoices(value);
      setSelectionError(null);
    }).catch(()=>{
      if(disposed || before!==completedSwitches.current)return;
      setChoices(null);
      setSelectionError('Не удалось загрузить аккаунты');
    });
    return ()=>{disposed=true;};
  },[open,rpc,threadId,status,error]);
  const switchAccount=async(accountId:string|null)=>{
    const context=pickerContext.current;
    setSwitching(true);setSelectionError(null);
    try{
      const result=await rpc.call('thread.switchAccount',{threadId,accountId});
      if(context===pickerContext.current){setChoices(result);setSelectionError(null);}
    }catch{
      if(context===pickerContext.current)setSelectionError('Не удалось переключить аккаунт. Попробуйте ещё раз.');
    }finally{
      if(context===pickerContext.current)completedSwitches.current++;
      setSwitching(false);
    }
  };
  if (status?.state === "unsupported") return null;
  const account = status?.account;
  const choice = choices?.accounts.find(item=>item.id===account?.id);
  const availability = choice ? THREAD_ACCOUNT_STATE[choice.state] : account === null || account === undefined ? "" : !account.enabled ? "выключен" : account.eligible ? "доступен" : "сейчас недоступен";
  const native = !error && status?.native ? nativeThreadView(status.native) : null;
  const quotaAccount: PoolAccount | null = native ? native.summary : account ?? null;
  const observed = !error && status?.state === "observed";
  const heading = native ? native.name : error ? "Пул: ошибка проверки" : status === null ? "Пул: проверка…" : status.state === "bypassed" ? "Вне пула" : status.state === "unobserved" ? "Пул: ещё нет данных" : account ? accountFullName(account) : "Удалённый аккаунт";
  const state = native ? native.state : observed ? availability : "";
  const label = state ? `${heading} · ${state}` : heading;
  const role = native ? native.account && { name: native.account.role, provider: "agy", observedAt: native.summary?.observedAt ?? null }
    : account ? { name: account.role ?? "primary", provider: account.provider, observedAt: account.observedAt } : null;
  const details = native ? native.details : status?.state === "observed"
    ? `Последний подтверждённый запрос: ${label}. ${status.lastUsedAt === null ? "" : new Date(status.lastUsedAt).toLocaleString("ru-RU")}. ${choices?.pinned ? 'Тред закреплён за аккаунтом ('+(choices.mode==='manual'?'вручную':'автоматически')+').' : 'Аккаунт выбирается по правилам пула.'} Активных запросов аккаунта: ${account?.inFlight ?? 0}.`
    : "Аккаунт выбирается при запросе. Здесь отображаются только подтверждённые данные пула.";
  return <>
    <button
      type="button"
      ref={buttonRef}
      data-compact={compact ? "true" : undefined}
      className={
        compact
          ? "inline-flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted"
          : "flex max-w-60 shrink min-w-0 text-xs text-muted-foreground"
      }
      title={details}
      aria-label={`Подписка треда: ${label}`}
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
        {state && <span className="shrink-0 whitespace-pre"> · {state}</span>}
      </>}
    </button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogFrame title="Подписка треда" footer={<Button onClick={() => setOpen(false)}>Закрыть</Button>}>
        <p className="break-words">{label}</p><p className="text-sm text-muted-foreground">{details}</p>
        {quotaAccount && config && <AccountQuotas account={quotaAccount} threshold={config} />}
        {native && nativeChoices && <NativeThreadMove key={nativeChoices.currentAccountId} threadId={threadId} choices={nativeChoices} phase={status?.native?.phase ?? "ended"}
          move={input=>rpc.call('native.moveThread',input)}
          moved={result=>{
            completedSwitches.current++;
            setNativeChoices(result);
            rpc.call('thread.account',{threadId}).then(setStatus,()=>{/* The next poll reads it. */});
          }} />}
        {!error && status?.state!=='bypassed' && (choices||selectionError) && <section aria-label="Выбор аккаунта" className="min-w-0 space-y-2">
          <p className="text-sm">Аккаунт треда{choices ? ' · '+(choices.mode==='manual'?'выбран вручную':'автоматически') : ''}</p>
          {selectionError && <p role="alert" className="text-sm text-destructive">{selectionError}</p>}
          {choices && <div className="max-h-[35dvh] overflow-y-auto space-y-1" role="group" aria-label="Аккаунты треда">
            <button type="button" className="w-full min-h-11 rounded-md border p-3 text-left text-sm aria-pressed:bg-accent aria-pressed:font-medium" aria-pressed={choices.mode==='auto'} disabled={switching} onClick={()=>void switchAccount(null)}>Автоматически (по умолчанию)</button>
            {choices.accounts.map(item=><button type="button" key={item.id} className="w-full min-h-11 rounded-md border p-3 text-left text-sm aria-pressed:bg-accent aria-pressed:font-medium break-words disabled:opacity-50" aria-pressed={choices.mode==='manual'&&choices.currentAccountId===item.id} disabled={switching||!item.selectable} onClick={()=>void switchAccount(item.id)}>
              {item.label} · {THREAD_ACCOUNT_STATE[item.state]}{item.until===null?'':' до '+new Date(item.until).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}{item.assigned?' · назначенный выход':''}
            </button>)}
          </div>}
        </section>}

        {role && <p className="text-sm">{role.name === null ? "Проект отключён" : role.name === "reserve" ? "Резерв" : "Основной"}{native && role.name !== null ? " в этом проекте" : ""} · {PROVIDERS.find(({ id }) => id === role.provider)?.title ?? role.provider} · квоты обновлены {role.observedAt === null ? "никогда" : new Date(role.observedAt).toLocaleString("ru-RU")}</p>}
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
