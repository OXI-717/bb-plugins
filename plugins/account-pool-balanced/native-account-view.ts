import { EMPTY_FAMILY_WEEKLY, type AccountSummary } from "./src/contracts.js";
import type { NativeAccounts, NativeAccountUpdate, NativeThreadAccount, NativeUnavailable } from "./src/native-accounts.js";
import type { QuotaThresholds } from "./src/account-policy.js";
import type { NativeAccountAdmission, NativeQuotaReason } from "./src/native-quota-wire.js";

export type NativeAccount = NativeAccounts["accounts"][number];

/** One account as the settings page and the thread header draw it. Every provider fills the same
 * fields, and the markup asks only them, never which provider it is. `native` is for the few
 * controls and requests that only the official Google client needs. */
export type PoolAccount = AccountSummary & {
  /** What the client of this account does not allow. */
  unavailable?: NativeUnavailable[];
  native?: NativeAccount;
  /** Which scales come from an old reading and must not look current. */
  quotaStale?: { fiveHour: boolean; weekly: boolean };
  /** The limits in force, when the server states them itself. */
  limits?: QuotaThresholds;
  /** Scales of single groups of models, when there is more than one group. */
  quotaGroups?: Array<{ group: string; window: "fiveHour" | "weekly"; utilization: number; resetAt: number | null; limit: number }>;
  /** When a closed account opens, when the server knows it. */
  opensAt?: number | null;
  /** A smooth ceiling of its own holds the short window too, and only priority threads go past it. */
  capsBothWindows?: boolean;
  /** What went wrong and what to do about it. */
  notice?: string;
  /** Why the last check of the quota failed and what to do about it. */
  quotaReason?: string;
  /** One exit holds for the whole account, not only for new chats. */
  exitScope?: "account";
  /** The provider does not tell the address, so the owner writes it. */
  manualEmail?: boolean;
  /** Chats still open on an account that is closed to them, and how many of these do not stop on their own. */
  closedChats?: { open: number; lasting: number };
  /** Sessions whose end nobody confirmed. */
  stuckSessions?: number;
  /** The account was prepared here and has never worked. */
  awaitsSignIn?: boolean;
};

const TIME_ZONE = "Europe/Moscow";
export const NATIVE_NAME = "Аккаунт Google";

/** The common summary comes from the server. Its scales are read here only for the thread header, which gets no summary. */
export function nativeSummary(native: NativeAccount): PoolAccount {
  const { fiveHour = null, weekly = null } = native.quotaWindows ?? {};
  // A failed reading leaves the previous one on the page, whatever its age.
  const failed = native.quotaStatus?.error != null;
  const observedAt = weekly?.observedAt ?? fiveHour?.observedAt ?? null;
  const rows = native.quota?.rows ?? [];
  const summary: PoolAccount = native.summary ? { ...native.summary, successfulRequests: native.summary.successfulRequests ?? 0 } : {
    id: native.accountId, provider: "agy", kind: "oauth", label: native.label ?? NATIVE_NAME, email: native.label ?? NATIVE_NAME,
    accountUuid: null, subscriptionType: null, rateLimitTier: null, createdAt: 0,
    lastUsedAt: null, lastUsedHostId: null, lastUsedHostName: null,
    enabled: native.executors.some(executor => executor.enabled), autopilotAllowed: false,
    priority: native.priority ?? 0, role: native.role ?? "primary", projects: native.projects,
    cap: native.cap ?? null, capLimit: null, capReached: false, drainOpensAt: null,
    fiveHourUtilization: fiveHour?.utilization ?? null, fiveHourResetAt: fiveHour?.resetAt ?? null, fiveHourStatus: null,
    sevenDayUtilization: weekly?.utilization ?? null, sevenDayResetAt: weekly?.resetAt ?? null, sevenDayStatus: null,
    representativeClaim: null, familyWeekly: EMPTY_FAMILY_WEEKLY, limitWindows: [],
    observedAt, heldUntil: null, error: null, successfulRequests: 0, resetCredits: null,
    inFlight: native.active, queuedRequests: native.queued, concurrencyLimit: native.maxConcurrentSessions ?? 1,
    status: "ready", eligible: false,
  };
  return {
    ...summary, native,
    // As for every provider, an account whose places are all taken works: the others wait in its queue.
    eligible: summary.eligible || (summary.enabled && native.admission?.state === "slots-full" && !native.uncertain),
    ...(failed && !fiveHour && !weekly ? { quotaCollection: "error" as const } : {}),
    quotaStale: { fiveHour: !!fiveHour && (failed || fiveHour.stale), weekly: !!weekly && (failed || weekly.stale) },
    limits: { other: 1, fiveHour: fiveHour?.limit ?? 1, weekly: weekly?.limit ?? 1 },
    ...(new Set(rows.map(row => row.group)).size > 1 ? { quotaGroups: rows.map(({ group, window, remainingPercent, resetAt }) => ({
      group, window, utilization: 1 - remainingPercent / 100, resetAt,
      limit: native.quotaWindows?.[window]?.groups?.find(entry => entry.group === group)?.limit ?? 1,
    })) } : {}),
    opensAt: native.admission?.opensAt ?? null, capsBothWindows: true,
    ...(native.uncertain ? { notice: `Остановка сеанса не подтверждена, занято мест: ${native.uncertain}. Проверьте их в блоке «Особенности Antigravity».` } : {}),
    ...(native.quotaStatus?.error ? { quotaReason: quotaReason(native.quotaStatus) } : {}),
    stuckSessions: native.uncertain, manualEmail: true, exitScope: "account",
    awaitsSignIn: !summary.enabled && observedAt === null && summary.lastUsedAt === null,
  };
}

const single = (count: number) => count % 10 === 1 && count % 100 !== 11;
/** What becomes of the chats that the owner has closed the account to. */
export function closedChatsText({ open, lasting }: NonNullable<PoolAccount["closedChats"]>) {
  if (lasting === 0) return `Ещё открыто чатов: ${open}. ${single(open) ? "Остановится" : "Остановятся"} после ответа.`;
  const rest = single(lasting) ? "сам не остановится, закройте его вручную" : "сами не остановятся, закройте их вручную";
  return `Ещё открыто чатов: ${open}, ${lasting < open ? `из них ${lasting} ` : ""}${rest}.`;
}

/** Hours and minutes; the date only when it is not today. */
function clock(at: number, now: number) {
  const format = (value: number, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("ru-RU", { timeZone: TIME_ZONE, ...options }).format(value);
  const day = { day: "numeric", month: "short" } as const;
  const time = format(at, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return format(at, day) === format(now, day) ? time : `${format(at, day)}, ${time}`;
}

/** What the server decided about new sessions, in the words of the common account picker. Nothing is computed here. */
export function admissionText({ state, opensAt }: NativeAccountAdmission, now = Date.now()) {
  const until = opensAt === null ? "" : ` до ${clock(opensAt, now)}`;
  switch (state) {
    // Without a reading the account still works.
    case "open": case "quota-unknown": return "готов";
    case "reserve-only": return `потолок${until}`;
    case "exhausted": return `лимит исчерпан${until}`;
    case "schedule": return `вне расписания${until}`;
    case "slots-full": return `все места заняты${until}`;
  }
}
/** What failed and what to do about it. */
const QUOTA_ERROR = {
  "collection-failed": "Машина аккаунта не отдала квоты. Проверьте, что она включена, и нажмите «Обновить квоты» в разделе «Аккаунт и действия». Pooler и сам повторит через несколько минут.",
  "invalid-report": "Машина аккаунта прислала непонятный ответ о квотах. Обновите на ней Antigravity и нажмите «Обновить квоты» в разделе «Аккаунт и действия».",
  "storage-unavailable": "Pooler не смог прочитать или сохранить квоты. Проверьте свободное место на сервере BB и нажмите «Обновить квоты» в разделе «Аккаунт и действия».",
} as const;
/** The reason is known: what happened, and what to do. */
const QUOTA_REASON: Record<NativeQuotaReason, string> = {
  "unsupported-machine": "На машине аккаунта квоты прочитать нельзя. Квоты читает только машина с Linux. Подключите этот аккаунт на сервере Pooler: для замера его можно оставить выключенным.",
  "launcher-missing": "На машине аккаунта нет пускателя Antigravity. Установите пускатель Antigravity на эту машину.",
  "launcher-outdated": "Пускатель Antigravity на машине аккаунта устарел и не умеет читать квоты выключенного аккаунта. Обновите его.",
  "profile-missing": "На машине аккаунта нет его профиля. Подключите аккаунт на этой машине заново или удалите его из Pooler.",
  "guard-denied": "VPN Guard не разрешил проверку. Проверьте VPN на машине аккаунта и решение VPN Guard.",
  "guard-unanswered": "VPN Guard не ответил. Pooler повторит через несколько минут. Если не поможет, проверьте VPN Guard.",
  "admission-failed": "Проверка не дождалась допуска Pooler. Pooler повторит через несколько минут. Если не поможет, посмотрите занятые места аккаунта.",
  "client-failed": "Antigravity не показал квоты. Pooler повторит через несколько минут. Если не поможет, проверьте вход в Antigravity на машине аккаунта.",
  "client-timeout": "Antigravity не ответил вовремя. Pooler повторит через несколько минут. Если не поможет, проверьте сеть аккаунта.",
  "report-unreadable": "Ответ Antigravity не удалось разобрать. Обновите пускатель Antigravity на машине аккаунта: формат ответа мог измениться.",
};
const quotaReason = (status: NonNullable<NativeAccount["quotaStatus"]>) =>
  status.error === null ? undefined : status.error === "collection-failed" && status.reason ? QUOTA_REASON[status.reason] : QUOTA_ERROR[status.error];

export type NativePatch = Omit<NativeAccountUpdate, "expectedRevision">;

/** The words for a refusal that the server gives as a code, or null for any other text. */
export function knownUpdateError(cause: unknown): string | null {
  const text = cause instanceof Error ? cause.message : "";
  if (text.includes("native-reserve-exceeds-capacity")) return "Предел должен быть больше числа сеансов, которые держим для приоритетных тредов. Сначала уменьшите это число.";
  if (text.includes("native-executor-busy")) return "Изменить проекты, машины или снизить предел сеансов можно, когда аккаунт освободится.";
  if (text.includes("An account with this name exists already")) return "Аккаунт с таким именем уже есть.";
  if (text.includes("No more Google accounts can be added")) return "Больше аккаунтов Antigravity добавить нельзя.";
  if (text.includes("native-account-enabled")) return "Сначала выключите аккаунт, затем удалите.";
  if (text.includes("native-projects-ambiguous")) return "Одним и тем же проектам подойдут два аккаунта Antigravity. Сначала задайте им приоритет.";
  if (text.includes("native-selection-changed") || text.includes("native-projects-changed")) return "Настройки изменились в другой сессии. Обновите данные и повторите.";
  return null;
}

/** The agent never loses its memory of a chat without a word about it. */
function lostText({ reason, at, pending, to }: NonNullable<NativeThreadAccount["historyLost"]>, running: boolean) {
  const target = to ? `аккаунт «${to}»` : reason === "moved" ? "этот аккаунт" : "другой аккаунт";
  if (pending && running && to) return `Чат переносят на ${target}: процесс на прежнем аккаунте остановится после ответа, и дальше агент не будет помнить прежнюю переписку.`;
  if (pending) return `${reason === "moved" ? "Чат переносят" : "Аккаунт чата удалён"}: следующее сообщение пойдёт на ${target}, и агент не будет помнить прежнюю переписку.`;
  return `${reason === "moved" ? "Чат перенесён на другой аккаунт" : "Прежний аккаунт чата удалён"}: агент не помнит переписку до ${clock(at, Date.now())}.`;
}

/** The account of one thread: its name, whether it is available and why the thread waits. */
export function nativeThreadView({ phase, waitReason, since, account, refused, pinned, historyLost }: NativeThreadAccount) {
  const name = account ? account.label ?? NATIVE_NAME
    // A thread refused before its first session never had an account.
    : refused && refused.reason !== "account-unavailable" ? "Antigravity" : "Удалённый аккаунт";
  const at = clock(since, Date.now());
  const rule = historyLost ? "" : pinned && !refused ? " Тред закреплён за аккаунтом: здесь его история."
    : phase === "ended" ? " Аккаунт выбирается по правилам пула." : "";
  const open = account ? ` Открытых сеансов аккаунта: ${account.used} из ${account.capacity}.` : "";
  const view = (state: string, details: string) => ({
    name, state, account,
    details: `${details}${rule}${open}${historyLost ? ` ${lostText(historyLost, phase === "active")}` : ""}`,
    summary: account && nativeSummary({
      accountId: "thread", executors: [], projects: { onlySelected: false, rules: [] }, projectsRevision: "", mixedProjects: false,
      active: account.used, queued: 0, uncertain: 0,
      quota: account.quota, quotaStatus: account.quotaStatus, quotaWindows: account.quotaWindows,
    }),
  });
  const available = account?.admission ? admissionText(account.admission) : account ? "доступен" : "сейчас недоступен";
  if (refused) {
    const from = refused.opensAt === null ? "" : ` Новый сеанс с ${clock(refused.opensAt, Date.now())}.`;
    const last = `Последний запуск (${clock(refused.at, Date.now())}) не начался:`;
    if (refused.reason === "account-unavailable")
      return view("аккаунт недоступен", `${last} история этого чата на аккаунте, который выключен или закрыт для треда. Включите его или начните новый чат.${from}`);
    if (refused.reason === "schedule") return view("вне расписания", `${last} аккаунт работает по расписанию.${from}`);
    if (refused.reason === "exhausted") return view("лимит исчерпан", `${last} квота исчерпана.${from}`);
    return view("ждёт остатка", `${last} остаток оставлен приоритетным тредам.${from}`);
  }
  if (phase === "active") return view(available, `Последний подтверждённый сеанс: ${name}. Открыт с ${at}.`);
  if (phase === "uncertain") return view("стоп не подтверждён", "Остановка сеанса не подтверждена. Место аккаунта занято до проверки.");
  if (phase === "ended") return view(available, `Последний подтверждённый сеанс: ${name}. Начат ${at}, завершён.`);
  if (waitReason === "guard-unavailable") return view("ждёт проверки VPN", `Тред ждёт с ${at}: VPN Guard ещё не разрешил запуск.`);
  const reason = waitReason === "uncertain" ? "остановка другого сеанса аккаунта не подтверждена"
    : waitReason === "diagnostic" ? "идёт проверка аккаунта"
      : waitReason === "account-capacity" ? "все доступные треду места заняты" : "впереди другие треды";
  return view("ждёт места", `Тред ждёт с ${at}: ${reason}.`);
}
