import { EMPTY_FAMILY_WEEKLY, type AccountSummary } from "./src/contracts.js";
import type { NativeAccounts, NativeAccountUpdate, NativeThreadAccount } from "./src/native-accounts.js";
import type { NativeAccountAdmission, NativeQuotaReason } from "./src/native-quota-wire.js";

export type NativeAccount = NativeAccounts["accounts"][number];

/** One account as the settings page and the thread header draw it. A Google account
 * is shown through the same fields as the others; `native` keeps what only it has. */
export type PoolAccount = AccountSummary & {
  native?: NativeAccount;
  /** Which scales come from an old reading and must not look current. */
  quotaStale?: { fiveHour: boolean; weekly: boolean };
};

const TIME_ZONE = "Europe/Moscow";
export const NATIVE_NAME = "Аккаунт Google";

export function nativePriority(account: NativeAccount) {
  return account.priority ?? (account.executors.some(executor => executor.preferred) ? 0 : 10);
}

export function nativeSummary(native: NativeAccount): PoolAccount {
  const { fiveHour = null, weekly = null } = native.quotaWindows ?? {};
  // A failed reading leaves the previous one on the page, whatever its age.
  const failed = native.quotaStatus?.error != null;
  const working = native.executors.filter(executor => executor.enabled);
  const enabled = working.length > 0;
  // An account that is off keeps its permission, and the owner must see it to withdraw it.
  const machines = enabled ? working : native.executors;
  const state = native.admission?.state;
  return {
    id: native.accountId, provider: "agy", kind: "oauth", label: native.label ?? NATIVE_NAME, email: native.label ?? NATIVE_NAME,
    accountUuid: null, subscriptionType: "Google", rateLimitTier: null, createdAt: 0,
    lastUsedAt: null, lastUsedHostId: null, lastUsedHostName: null,
    enabled, autopilotAllowed: machines.length > 0 && machines.every(executor => executor.autopilotAllowed),
    priority: nativePriority(native), role: native.role ?? "primary", projects: native.projects,
    cap: native.cap ?? null, capLimit: weekly?.limit ?? null, capReached: state === "reserve-only", drainOpensAt: null,
    fiveHourUtilization: fiveHour?.utilization ?? null, fiveHourResetAt: fiveHour?.resetAt ?? null, fiveHourStatus: null,
    sevenDayUtilization: weekly?.utilization ?? null, sevenDayResetAt: weekly?.resetAt ?? null, sevenDayStatus: null,
    representativeClaim: null, familyWeekly: EMPTY_FAMILY_WEEKLY, limitWindows: [],
    observedAt: weekly?.observedAt ?? fiveHour?.observedAt ?? null, heldUntil: null, error: null,
    ...(failed && !fiveHour && !weekly ? { quotaCollection: "error" as const } : {}),
    successfulRequests: 0, resetCredits: null,
    inFlight: nativeSessions(native), queuedRequests: native.queued, concurrencyLimit: native.maxConcurrentSessions ?? 1,
    status: !enabled ? "disabled" : state === "exhausted" ? "exhausted" : "ready",
    eligible: enabled && state === "open" && native.uncertain === 0 &&
      !native.leases?.some(lease => lease.phase === "queued" && lease.waitReason === "guard-unavailable"),
    native, quotaStale: { fiveHour: !!fiveHour && (failed || fiveHour.stale), weekly: !!weekly && (failed || weekly.stale) },
  };
}

/** Hours and minutes; the date only when it is not today. */
function clock(at: number, now: number) {
  const format = (value: number, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("ru-RU", { timeZone: TIME_ZONE, ...options }).format(value);
  const day = { day: "numeric", month: "short" } as const;
  const time = format(at, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return format(at, day) === format(now, day) ? time : `${format(at, day)}, ${time}`;
}

/** What the server decided about new sessions, in one phrase. Nothing is computed here. */
export function admissionText({ state, opensAt }: NativeAccountAdmission, now = Date.now()) {
  const from = opensAt === null ? null : clock(opensAt, now);
  switch (state) {
    case "open": return "В работе";
    // Without a time the limit is zero: ordinary threads never start here.
    case "reserve-only": return from ? `Остаток для приоритетных тредов, обычные с ${from}` : "Только приоритетные треды";
    case "exhausted": return `Исчерпан${from ? `, новые сеансы с ${from}` : ""}`;
    case "schedule": return `По расписанию${from ? `, новые сеансы с ${from}` : ""}`;
    case "quota-unknown": return "Остаток неизвестен, выбирается последним";
    case "slots-full": return `Все места заняты${from ? `, свободно с ${from}` : ""}`;
  }
}
/** Which group of models and which window hold new sessions back; null when none does or the server does not say. */
export function closedByText({ admission }: Pick<NativeAccount, "admission">) {
  const by = admission?.closedBy;
  return by ? `Новые сеансы закрыла группа моделей «${by.group}», окно ${by.window === "fiveHour" ? "5 часов" : "7 дней"}.` : null;
}
const DOTS: Record<NativeAccountAdmission["state"], string> = {
  "open": "bg-success", "reserve-only": "bg-warning", "exhausted": "bg-destructive", "schedule": "bg-warning", "quota-unknown": "bg-warning", "slots-full": "bg-warning",
};
export function nativeStatus(native: NativeAccount) {
  if (!native.executors.some(executor => executor.enabled)) return { label: "Выключен", dot: "bg-muted-foreground" };
  if (!native.admission) return { label: "Состояние неизвестно", dot: "bg-muted-foreground" };
  return { label: admissionText(native.admission), dot: DOTS[native.admission.state] };
}

const QUOTA_ERROR = {
  "collection-failed": ["машина аккаунта не отдала квоты",
    "Pooler повторит через несколько минут. Если не поможет, проверьте, что машина включена, и нажмите «Проверить аккаунт» в блоке «Дополнительно»."],
  "invalid-report": ["машина аккаунта прислала непонятный ответ",
    "Pooler повторит через несколько минут. Если не поможет, обновите Antigravity на машине аккаунта."],
  "storage-unavailable": ["Pooler не смог прочитать или сохранить замеры",
    "Проверьте свободное место на сервере BB и журнал Pooler."],
} as const;
const RETRY = "Pooler повторит через несколько минут.";
/** The reason is known: what happened, and what to do. */
const QUOTA_REASON: Record<NativeQuotaReason, readonly [string, string]> = {
  "unsupported-machine": ["на машине аккаунта квоты прочитать нельзя", "Квоты читает только машина с Linux. Подключите этот аккаунт на сервере Pooler: для замера его можно оставить выключенным."],
  "launcher-missing": ["на машине аккаунта нет пускателя Antigravity", "Установите пускатель Antigravity на эту машину."],
  "launcher-outdated": ["нужно обновить пускатель на машине аккаунта", "Обновите пускатель Antigravity на этой машине: прежний не умеет читать квоты выключенного аккаунта."],
  "profile-missing": ["на машине аккаунта нет его профиля", "Подключите аккаунт на этой машине заново или удалите его из Pooler."],
  "guard-denied": ["VPN Guard не разрешил проверку", "Проверьте VPN на машине аккаунта и решение VPN Guard."],
  "guard-unanswered": ["VPN Guard не ответил", `${RETRY} Если не поможет, проверьте VPN Guard.`],
  "admission-failed": ["проверка не дождалась допуска Pooler", `${RETRY} Если не поможет, посмотрите занятые места аккаунта.`],
  "client-failed": ["Antigravity не показал квоты", `${RETRY} Если не поможет, проверьте вход в Antigravity на машине аккаунта.`],
  "client-timeout": ["Antigravity не ответил вовремя", `${RETRY} Если не поможет, проверьте сеть аккаунта.`],
  "report-unreadable": ["ответ Antigravity не удалось разобрать", "Обновите пускатель Antigravity на машине аккаунта: формат ответа мог измениться."],
};
const quotaProblem = (status: NativeAccount["quotaStatus"]) =>
  status?.error === "collection-failed" && status.reason ? QUOTA_REASON[status.reason] : status?.error ? QUOTA_ERROR[status.error] : null;
/** What to do about a failed reading; null while there is nothing to do. */
export function readingAdvice({ quotaStatus }: Pick<NativeAccount, "quotaStatus">) {
  return quotaProblem(quotaStatus)?.[1] ?? null;
}
/** When the scales were read. An old reading says so before its time. */
export function readingText({ quotaWindows, quotaStatus }: Pick<NativeAccount, "quotaWindows" | "quotaStatus">, now = Date.now()) {
  const problem = quotaProblem(quotaStatus)?.[0] ?? null;
  const read = [quotaWindows?.fiveHour, quotaWindows?.weekly].filter(window => window != null);
  if (read.length === 0) return problem ? `Замера нет: ${problem}` : "Ждём первый замер квоты";
  const old = problem !== null || read.some(window => window.stale);
  return `${old ? "Замер устарел" : "Замер"} · ${clock(Math.min(...read.map(window => window.observedAt)), now)}${problem ? ` · ${problem}` : ""}`;
}
/** The share each window may use now, or null while the account has no limit. */
export function limitsText({ quotaWindows }: Pick<NativeAccount, "quotaWindows">) {
  const parts = ([["5 ч", quotaWindows?.fiveHour], ["7 д", quotaWindows?.weekly]] as const)
    .flatMap(([name, window]) => window?.limit == null ? [] : [`${name} до ${Math.round(window.limit * 100)}%`]);
  return parts.length ? parts.join(", ") : null;
}

/** Who may use up the account, in words: the settings of the card, not a decision about one session. */
export function spendersText(native: NativeAccount) {
  if (!native.executors.some(executor => executor.enabled)) return "никто, аккаунт выключен.";
  const { projects: { onlySelected, rules }, cap } = native;
  const role = native.role ?? "primary";
  const where = onlySelected && rules.length > 0 ? `выбранных проектов (${rules.length})` : "всех проектов";
  const own = rules.filter(rule => rule.role !== "inherit" && rule.role !== role).length;
  const closed = cap != null && cap.late === 0;
  return [
    closed ? `только приоритетные треды ${where}.`
      : `обычные чаты ${where}${role === "reserve" ? ", когда основные аккаунты недоступны" : ""}.`,
    ...(cap && !closed ? ["После предела только приоритетные треды."] : []),
    ...(own > 0 ? [`Проектов со своей ролью: ${own}.`] : []),
    native.executors.some(executor => executor.enabled && executor.autopilotAllowed) ? "Автопилот допущен." : "Автопилот не допущен.",
  ].join(" ");
}

const running = (native: NativeAccount) => native.leases?.filter(lease => lease.phase === "active" && lease.kind !== "catalog") ?? [];
/** How long ago the newest open session began. The server does not tell when a request was last sent. */
export function newestSessionAge(native: NativeAccount) {
  const ages = running(native).map(lease => lease.ageMs);
  return ages.length ? Math.min(...ages) : null;
}

/** Sessions that hold a place. Reading the list of models does not take one. */
function nativeSessions(native: NativeAccount) {
  return native.leases ? running(native).length : native.active;
}

export type NativePatch = Omit<NativeAccountUpdate, "expectedRevision">;
export function nativeUpdateError(cause: unknown) {
  const text = cause instanceof Error ? cause.message : "";
  if (text.includes("native-reserve-exceeds-capacity")) return "Предел должен быть больше числа сеансов, которые держим для приоритетных тредов. Сначала уменьшите это число.";
  if (text.includes("native-executor-busy")) return "Изменить проекты, машины или снизить предел сеансов можно, когда аккаунт освободится.";
  if (text.includes("native-selection-changed")) return "Настройки изменились в другой сессии. Обновите данные и повторите.";
  return "Не удалось сохранить настройки. Обновите данные и повторите.";
}

/** The agent never loses its memory of a chat without a word about it. */
function lostText({ reason, at, pending, to }: NonNullable<NativeThreadAccount["historyLost"]>, running: boolean) {
  const target = to ? `аккаунт «${to}»` : reason === "moved" ? "этот аккаунт" : "другой аккаунт";
  if (pending && running && to) return `Чат переносят на ${target}: процесс на прежнем аккаунте остановится после ответа, и дальше агент не будет помнить прежнюю переписку.`;
  if (pending) return `${reason === "moved" ? "Чат переносят" : "Аккаунт чата удалён"}: следующее сообщение пойдёт на ${target}, и агент не будет помнить прежнюю переписку.`;
  return `${reason === "moved" ? "Чат перенесён на другой аккаунт" : "Прежний аккаунт чата удалён"}: агент не помнит переписку до ${clock(at, Date.now())}.`;
}

/** The account of one thread: its name, the state of the session and why it waits. */
export function nativeThreadView({ phase, waitReason, since, account, refused, pinned, historyLost }: NativeThreadAccount) {
  const name = account ? account.label ?? NATIVE_NAME
    // A thread refused before its first session never had an account.
    : refused && refused.reason !== "account-unavailable" ? "Antigravity" : "Удалённый аккаунт";
  const at = clock(since, Date.now());
  const view = (state: string, details: string) => ({
    name, state, account,
    details: historyLost ? `${details} ${lostText(historyLost, phase === "active")}`
      : pinned && !refused ? `${details} Чат продолжается на этом аккаунте: здесь его история.` : details,
    admission: account?.admission ? admissionText(account.admission) : null,
    summary: account && nativeSummary({
      accountId: "thread", executors: [], projects: { onlySelected: false, rules: [] }, projectsRevision: "", mixedProjects: false,
      active: account.used, queued: 0, uncertain: 0,
      quota: account.quota, quotaStatus: account.quotaStatus, quotaWindows: account.quotaWindows,
    }),
  });
  if (refused) {
    const from = refused.opensAt === null ? "" : ` Новый сеанс с ${clock(refused.opensAt, Date.now())}.`;
    const last = `Последний запуск (${clock(refused.at, Date.now())}) не начался:`;
    if (refused.reason === "account-unavailable")
      return view("аккаунт недоступен", `${last} история этого чата на аккаунте, который выключен или закрыт для треда. Включите его или начните новый чат.${from}`);
    if (refused.reason === "exhausted") return view("лимит исчерпан", `${last} квота исчерпана.${from}`);
    return view("ждёт остатка", `${last} остаток оставлен приоритетным тредам.${from}`);
  }
  if (phase === "active") return view("активен", `Сеанс Antigravity открыт с ${at} и занимает место аккаунта.`);
  if (phase === "uncertain") return view("стоп не подтверждён", "Остановка сеанса не подтверждена. Место аккаунта занято до проверки.");
  if (phase === "ended") return view("сеанс завершён", `Последний аккаунт этого треда, сеанс от ${at}.${pinned ? "" : " Для следующего сеанса аккаунт выберут правила пула."}`);
  if (waitReason === "guard-unavailable") return view("ждёт проверки VPN", `Тред ждёт с ${at}: VPN Guard ещё не разрешил запуск.`);
  const reason = waitReason === "uncertain" ? "остановка другого сеанса аккаунта не подтверждена"
    : waitReason === "diagnostic" ? "идёт проверка аккаунта"
      : waitReason === "account-capacity" ? "все доступные треду места заняты" : "впереди другие треды";
  return view("ждёт места", `Тред ждёт с ${at}: ${reason}.`);
}
