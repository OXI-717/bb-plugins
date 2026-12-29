import { EMPTY_FAMILY_WEEKLY, type AccountSummary } from "./src/contracts.js";
import type { NativeAccounts, NativeAutoMove, NativeAccountUpdate, NativeThreadAccount, NativeUnavailable } from "./src/native-accounts.js";
import type { QuotaThresholds } from "./src/account-policy.js";
import { nativeGroupQuotas, type NativeAccountAdmission } from "./src/native-quota-wire.js";
import { otherModelGroup, type NativeModelGroup } from "./src/native-model-groups.js";
import { copy, type Copy } from "./copy";
import { readUiLanguage } from "./ui-language";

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
  /** Groups of models with a quota of their own, in the order they are shown. */
  quotaGroups?: QuotaGroup[];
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
  /** Unconfirmed sessions leave no place for others. */
  stuckAll?: boolean;
  /** The account was prepared here and has never worked. */
  awaitsSignIn?: boolean;
};

export interface QuotaGroup {
  key: string;
  name: string;
  /** Chats with a model of this group do not start now. */
  closed: boolean;
  opensAt: number | null;
  /** `resetAt: null`: nobody has used this group yet, so its window has not begun. */
  scales: Array<{ window: "fiveHour" | "weekly"; utilization: number; resetAt: number | null; limit: number }>;
}

const TIME_ZONE = "Europe/Moscow";
export const NATIVE_NAME = copy.ru.common.googleAccount;
const activeCopy = (t?: Copy): Copy => t ?? copy[readUiLanguage()];

function buildNativeSummary(native: NativeAccount, resolved: Copy): PoolAccount {
  const { fiveHour = null, weekly = null } = native.quotaWindows ?? {};
  // A failed reading leaves the previous one on the page, whatever its age.
  const failed = native.quotaStatus?.error != null;
  const observedAt = weekly?.observedAt ?? fiveHour?.observedAt ?? null;
  const groups = nativeGroupQuotas(native.quotaWindows, native.admission);
  // The window of a chat begins with the models this chat uses.
  const own = native.admission?.group;
  if (own) groups.sort((a, b) => Number(b.group === own) - Number(a.group === own));
  const defaultName = resolved.common.googleAccount;
  const summary: PoolAccount = native.summary ? { ...native.summary, successfulRequests: native.summary.successfulRequests ?? 0 } : {
    id: native.accountId, provider: "agy", kind: "oauth", label: native.label ?? defaultName, email: native.label ?? defaultName,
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
  // An unconfirmed session holds its own place only. The account stands still once none is left, or behind a diagnostic.
  const stopped = native.uncertain >= summary.concurrencyLimit ||
    !!native.leases?.some(({ phase, kind }) => phase === "uncertain" && kind === "diagnostic");
  return {
    ...summary, native,
    // The server names an account without a name in Russian.
    label: native.label ?? defaultName,
    // As for every provider, an account whose places are all taken works: the others wait in its queue.
    eligible: summary.eligible || (summary.enabled && native.admission?.state === "slots-full" && !stopped),
    ...(failed && !fiveHour && !weekly ? { quotaCollection: "error" as const } : {}),
    quotaStale: { fiveHour: !!fiveHour && (failed || fiveHour.stale), weekly: !!weekly && (failed || weekly.stale) },
    limits: { other: 1, fiveHour: fiveHour?.limit ?? 1, weekly: weekly?.limit ?? 1 },
    ...(groups.length > 1 ? { quotaGroups: groups.map(({ name, group, state, opensAt, fiveHour, weekly }) => ({
      key: name, name: group ? resolved.nativeView.modelGroups[group] : name, opensAt: opensAt ?? null,
      closed: state !== undefined ? state !== "open" && state !== "quota-unknown" : !!fiveHour?.closed || !!weekly?.closed,
      scales: ([["fiveHour", fiveHour], ["weekly", weekly]] as const).flatMap(([window, scale]) => scale === null ? []
        : [{ window, utilization: scale.utilization, resetAt: scale.resetAt, limit: scale.limit ?? 1 }]),
    })) } : {}),
    opensAt: native.admission?.opensAt ?? null, capsBothWindows: true,
    ...(native.uncertain ? { notice: resolved.nativeView.uncertainNotice(native.uncertain) } : {}),
    ...(native.quotaStatus?.error ? { quotaReason: quotaReason(native.quotaStatus, resolved) } : {}),
    stuckSessions: native.uncertain, stuckAll: native.uncertain > 0 && stopped, manualEmail: true, exitScope: "account",
    awaitsSignIn: !summary.enabled && observedAt === null && summary.lastUsedAt === null,
  };
}

/** The common summary comes from the server. Its scales are read here only for the thread header, which gets no summary. */
export function nativeSummary(native: NativeAccount): PoolAccount {
  return buildNativeSummary(native, copy[readUiLanguage()]);
}

/** What becomes of the chats that the owner has closed the account to. */
export function closedChatsText({ open, lasting }: NonNullable<PoolAccount["closedChats"]>, t?: Copy) {
  const nv = activeCopy(t).nativeView;
  if (lasting === 0) return nv.closedChatsAuto(open);
  return nv.closedChatsManual(open, lasting);
}

/** Hours and minutes; the date only when it is not today. */
function clock(at: number, now: number, locale: string) {
  const format = (value: number, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { timeZone: TIME_ZONE, ...options }).format(value);
  const day = { day: "numeric", month: "short" } as const;
  const time = format(at, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return format(at, day) === format(now, day) ? time : `${format(at, day)}, ${time}`;
}

/** What the server decided about new sessions, in the words of the common account picker. Nothing is computed here. */
export function admissionText({ state, opensAt, group }: NativeAccountAdmission, now = Date.now(), t?: Copy) {
  const resolved = activeCopy(t);
  const adm = resolved.nativeView.admission;
  const until = opensAt === null ? "" : adm.until(clock(opensAt, now, resolved.locale));
  const models = group && resolved.nativeView.modelGroups[group];
  switch (state) {
    // Without a reading the account still works.
    case "open": case "quota-unknown": return adm.open;
    case "reserve-only": return adm["reserve-only"](until, models);
    case "exhausted": return adm.exhausted(until, models);
    case "schedule": return adm.schedule(until);
    case "slots-full": return adm["slots-full"](until);
  }
}

const quotaReason = (status: NonNullable<NativeAccount["quotaStatus"]>, t: Copy) =>
  status.error === null ? undefined : status.error === "collection-failed" && status.reason ? t.nativeView.quotaReason[status.reason] : t.nativeView.quotaError[status.error];

export type NativePatch = Omit<NativeAccountUpdate, "expectedRevision">;

/** The words for a refusal that the server gives as a code, or null for any other text. */
export function knownUpdateError(cause: unknown, t?: Copy): string | null {
  const err = activeCopy(t).nativeView.updateErrors;
  const text = cause instanceof Error ? cause.message : "";
  if (text.includes("native-reserve-exceeds-capacity")) return err.reserveExceedsCapacity;
  if (text.includes("native-executor-busy")) return err.executorBusy;
  if (text.includes("An account with this name exists already")) return err.nameExists;
  if (text.includes("No more Google accounts can be added")) return err.maxAccounts;
  if (text.includes("native-machine-unchecked")) return err.machineUnchecked;
  if (text.includes("native-account-enabled")) return err.accountEnabled;
  if (text.includes("native-projects-ambiguous")) return err.projectsAmbiguous;
  if (text.includes("native-selection-changed") || text.includes("native-projects-changed")) return err.selectionChanged;
  return null;
}

/** The agent never loses its memory of a chat without a word about it. */
function lostText({ reason, at, pending, to, by, because, from }: NonNullable<NativeThreadAccount["historyLost"]>, running: boolean, t: Copy) {
  const hl = t.nativeView.historyLost;
  const formatted = clock(at, Date.now(), t.locale);
  if (by === "pool" && because) return pending ? hl.byPoolPending(from ?? hl.previous, hl.causes[because]) : hl.byPool(from ?? hl.previous, hl.causes[because], formatted);
  const target = to ? hl.targetNamed(to) : reason === "moved" ? hl.targetThis : hl.targetOther;
  if (pending && running && to) return hl.pendingRunning(target);
  if (pending) return reason === "moved" ? hl.pendingMoved(target) : hl.pendingDeleted(target);
  return reason === "moved" ? hl.movedDone(formatted) : hl.deletedDone(formatted);
}

/** Pooler never changes the model of a chat, so it says when another one would go on at once. */
function otherModelsText({ group, otherFree }: { group?: NativeModelGroup; otherFree?: true }, t: Copy): string {
  if (!group || !otherFree) return "";
  const other = otherModelGroup(group);
  return ` ${t.nativeView.thread.otherModels[other]}`;
}

/** Where a chat goes by itself with its next message, or why it stays. */
export function autoMoveText({ to, blocked, until, group, otherFree }: NativeAutoMove, t?: Copy): string {
  const resolved = activeCopy(t), th = resolved.nativeView.thread, hint = otherModelsText({ group, otherFree }, resolved);
  if (to) return `${th.autoWill(to.label ?? resolved.common.googleAccount)} ${resolved.nativeThreadMove.losesHistory}${hint}`;
  if (blocked === "unconfirmed") return resolved.nativeThreadMove.blocked[blocked];
  return th.autoStays[blocked!](until ? th.autoFrom(clock(until, Date.now(), resolved.locale)) : "") + hint;
}

/** The account of one thread: its name, whether it is available and why the thread waits. */
export function nativeThreadView({ phase, waitReason, since, account, refused, closed, autoMove, pinned, historyLost }: NativeThreadAccount, t?: Copy) {
  const resolved = activeCopy(t);
  const th = resolved.nativeView.thread;
  const name = account ? account.label ?? resolved.common.googleAccount
    // A thread refused before its first session never had an account.
    : refused && refused.reason !== "account-unavailable" ? "Antigravity" : th.deletedAccount;
  const at = clock(since, Date.now(), resolved.locale);
  const rule = historyLost || closed || autoMove ? "" : pinned && !refused ? th.pinnedRule
    : phase === "ended" ? th.endedRule : "";
  const open = account ? th.openSessions(account.used, account.capacity) : "";
  const rest = `${rule}${open}${historyLost ? ` ${lostText(historyLost, phase === "active", resolved)}` : ""}`;
  const view = (state: string, details: string, short = state) => ({
    name, state, account,
    /** The header has 256 px for the name and the state together. */
    short,
    /** Nothing goes on here until somebody does something. */
    waits: closed !== undefined && !autoMove?.to,
    details: `${details}${rest}`,
    /** The same without what the window about the move says itself. */
    rest: rest.trim(),
    summary: account && buildNativeSummary({
      accountId: "thread", executors: [], projects: { onlySelected: false, rules: [] }, projectsRevision: "", mixedProjects: false,
      active: account.used, queued: 0, uncertain: 0,
      quota: account.quota, quotaStatus: account.quotaStatus, quotaWindows: account.quotaWindows,
      admission: account.admission,
    }, resolved),
  });
  const available = account?.admission ? admissionText(account.admission, undefined, resolved) : account ? th.available : th.unavailableNow;
  // First of all: whatever the quota says, nothing starts here.
  if (autoMove?.to) return view(`${autoMove.because === "closed" ? th.closedState[closed ?? "off"] : autoMove.because === "quota" ? th.refusedExhaustedState(autoMove.group && resolved.nativeView.modelGroups[autoMove.group]) : th.refusedScheduleState}, ${th.autoState}`, autoMoveText(autoMove, resolved), th.autoState);
  const closedShort = closed === "denied" ? th.deniedShort : undefined;
  if (closed && autoMove) return view(th.closedWaits(th.closedState[closed]), autoMoveText(autoMove, resolved), closedShort);
  if (closed) return view(phase === "active" ? th.closedState[closed] : th.closedWaits(th.closedState[closed]), th.closedDetails[closed], phase === "active" ? undefined : closedShort);
  if (historyLost?.pending && historyLost.to) return view(th.movingState, phase === "active" ? th.activeDetails(name, at) : "");
  if (refused) {
    const from = refused.opensAt === null ? "" : th.newSessionFrom(clock(refused.opensAt, Date.now(), resolved.locale));
    const last = th.lastRunFailed(clock(refused.at, Date.now(), resolved.locale));
    if (refused.reason === "account-unavailable")
      return view(th.refusedUnavailableState, th.refusedUnavailableDetails(last, from));
    if (refused.reason === "schedule") return view(th.refusedScheduleState, th.refusedScheduleDetails(last, from));
    const models = refused.group && resolved.nativeView.modelGroups[refused.group], hint = otherModelsText(refused, resolved);
    if (refused.reason === "exhausted") return view(th.refusedExhaustedState(models), `${models
      ? th.refusedGroupDetails(last, models, refused.opensAt === null ? "" : clock(refused.opensAt, Date.now(), resolved.locale)) : th.refusedExhaustedDetails(last, from)}${hint}`, th.refusedExhaustedState());
    return view(th.refusedReserveState, `${th.refusedReserveDetails(last, from, models)}${hint}`);
  }
  const brief = account?.admission?.group ? admissionText({ ...account.admission, group: undefined }, undefined, resolved) : available;
  if (phase === "active") return view(available, th.activeDetails(name, at), brief);
  if (phase === "uncertain") return view(th.uncertainState, th.uncertainDetails);
  if (phase === "ended") return view(available, th.endedDetails(name, at), brief);
  if (waitReason === "guard-unavailable") return view(th.waitVpnState, th.waitVpnDetails(at));
  const reason = waitReason === "uncertain" ? th.waitReasons.uncertain
    : waitReason === "diagnostic" ? th.waitReasons.diagnostic
      : waitReason === "account-capacity" ? th.waitReasons["account-capacity"] : th.waitReasons.other;
  return view(th.waitSlotState, th.waitSlotDetails(at, reason));
}
