// Build-time only: validate each wire response before it enters the browser bundle.
import { accountPoolRpcContract as rpc } from "../src/rpc.js";
import { accountPolicySchema, DEFAULT_ACCOUNT_POOL_CONFIG, providerSchema } from "../src/contracts.js";
import { CALENDAR_WEEK } from "../src/balancer.js";
import { nativeSummary } from "../src/native-settings.js";
import type { NativeAccountChat } from "../src/native-chats-wire.js";
import type { NativePriorityThread } from "../src/native-management-wire.js";
import { nativeAccountSummarySchema, type NativeAccounts, type NativeThreadChoices } from "../src/native-accounts.js";
import type { NativeAdmissionState } from "../src/native-quota-wire.js";
import { codexResetSource } from "../src/codex-reset-wire.js";

const now = Date.parse("2026-01-01T12:00:00Z"); // fixed by the smoke runner
const hour = 3_600_000;

function httpAccount(index: number, long: boolean) {
  const email = long ? `preview-${index}-${"a".repeat(48)}@example.com` : "snapshot@example.com";
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    email, label: email, provider: "claude", kind: "oauth", subscriptionType: "Example",
    rateLimitTier: null, enabled: true, priority: index, createdAt: now - hour, lastUsedHostName: null,
    fiveHourUtilization: 0.21, fiveHourResetAt: now + hour, fiveHourStatus: null,
    sevenDayUtilization: 0.63, sevenDayResetAt: now + 24 * hour, sevenDayStatus: null,
    representativeClaim: null, familyWeekly: {fable: null, sonnet: null, opus: null, haiku: null, other: null},
    limitWindows: [], observedAt: now, heldUntil: null, error: null, successfulRequests: 0,
    resetCredits: null, inFlight: 0, capLimit: null, eligible: true, capReached: false,
    drainOpensAt: null, status: "ready", concurrencyLimit: 2,
    weeklySpending: {mode: "pool", ceiling: 0.98, utilization: 0.63, resetAt: now + 24 * hour, nextChangeAt: null},
  };
}

export const PREVIEW_NOW = now;
type Google = NativeAccounts["accounts"][number];
/** Both windows as the server reports them, with one group of models behind them. */
export function googleQuota(fiveHour: number, weekly: number, more: { limits?: [number, number]; observedAt?: number; stale?: boolean } = {}) {
  const { limits = [null, null], observedAt = now - 60_000, stale = false } = more;
  const resets = [now + hour, now + 24 * hour] as const;
  return {
    quota: { observedAt, rows: ([["fiveHour", fiveHour], ["weekly", weekly]] as const).map(([window, used], index) =>
      ({ group: "Example", window, remainingPercent: Math.round((1 - used) * 100), resetAt: resets[index]! })) },
    quotaStatus: { observedAt, stale, error: null },
    quotaWindows: {
      fiveHour: { utilization: fiveHour, resetAt: resets[0], observedAt, stale, limit: limits[0] },
      weekly: { utilization: weekly, resetAt: resets[1], observedAt, stale, limit: limits[1] },
    },
  } satisfies Partial<Google>;
}
/** The summary of the server itself: a card here shows what the pool would say about these readings. */
export function googleSummary(account: Google): NonNullable<Google["summary"]> {
  const ages = account.leases?.map(lease => lease.ageMs) ?? [];
  return nativeAccountSummarySchema.parse(nativeSummary({
    row: account, pool: {reserveDrainHours: DEFAULT_ACCOUNT_POOL_CONFIG.reserveDrainHours}, proxy: true, now, week: CALENDAR_WEEK,
    usage: ages.length ? {at: now - Math.min(...ages), hostId: "host_example1"} : undefined,
    settings: account.admission?.state === "schedule" ? {policy: accountPolicySchema.parse({enabled: true, fiveHourKeep: null, weeklyKeep: null, reserveDrainHours: null,
      schedule: {timeZone: "UTC", intervals: [{days: [0, 1, 2, 3, 4, 5, 6], start: "15:00", end: "23:00"}]}})} : {},
  }));
}
export function googleAccount(more: Partial<Google> = {}): Google {
  const account = googleFields(more);
  // A reply has no empty fields: the fake host refuses `undefined`.
  if (account.quota === undefined) delete account.quota;
  return more.summary ? account : {...account, summary: googleSummary(account)};
}
function googleFields(more: Partial<Google>): Google {
  return {
    accountId: "example", label: "native@example.com", role: "primary", priority: 0, active: 0, queued: 0, uncertain: 0,
    projects: { onlySelected: false, rules: [] }, projectsRevision: "a".repeat(64), mixedProjects: false,
    executors: [{ id: "preview", hostId: "host_example1", enabled: true, autopilotAllowed: false }],
    maxConcurrentSessions: 8, cap: null, admission: { state: "open", opensAt: null },
    ...googleQuota(0.21, 0.63), ...more,
  };
}
/** Open sessions that began so many minutes ago. */
export function googleSessions(...minutes: number[]): Partial<Google> {
  return { active: minutes.length, leases: minutes.map((age, index) => ({
    leaseId: `00000000-0000-4000-8000-00000000000${index}`, sessionId: `10000000-0000-4000-8000-00000000000${index}`,
    executorId: "preview", kind: "task", phase: "active", ageMs: age * 60_000, hostId: "host_example1",
  })) };
}
/** The same readings as Google really gives them: these numbers are for Gemini, and Claude with GPT has a quota of its own.
 * Null: nobody has used that group yet. */
export function googleGroups(quota: ReturnType<typeof googleQuota>, claude: { fiveHour: number; weekly: number; limits?: [number, number] } | null, gemini: "open" | "exhausted" | "reserve-only" = "open"): Partial<Google> {
  const scale = (window: "fiveHour" | "weekly", index: 0 | 1) => {
    const own = quota.quotaWindows[window], limit = claude?.limits?.[index] ?? own.limit;
    return { ...own, group: "Gemini Models", groups: [
      { group: "Gemini Models", utilization: own.utilization, resetAt: own.resetAt, limit: own.limit, closed: gemini !== "open" && (own.utilization >= (own.limit ?? 1)) },
      { group: "Claude and GPT models", utilization: claude?.[window] ?? 0, resetAt: claude ? own.resetAt + hour : null, limit, closed: false },
    ] };
  };
  return { ...quota, quotaWindows: { fiveHour: scale("fiveHour", 0), weekly: scale("weekly", 1) }, admission: { state: "open", opensAt: null, groups: [
    { group: "gemini", state: gemini, opensAt: gemini === "open" ? null : now + hour }, { group: "claude", state: "open", opensAt: null }] } };
}
/** One account in every state the server can report for new sessions. */
export const googleStates: Record<NativeAdmissionState, Partial<Google>> = {
  "open": {},
  "reserve-only": { cap: { early: 0.8, late: 0.95 }, ...googleQuota(0.4, 0.94, { limits: [0.92, 0.93] }),
    admission: { state: "reserve-only", opensAt: now + 2.5 * hour } },
  "exhausted": { ...googleQuota(1, 0.7), admission: { state: "exhausted", opensAt: now + hour } },
  "quota-unknown": { ...googleQuota(0.21, 0.63, { observedAt: now - 6 * 60_000, stale: true }),
    admission: { state: "quota-unknown", opensAt: null } },
  "schedule": { admission: { state: "schedule", opensAt: now + 3 * hour } },
  "slots-full": { active: 8, queued: 2, admission: { state: "slots-full", opensAt: null } },
};
function nativeAccounts(name: string): Google[] {
  const state = (admission: NativeAdmissionState, index: number) => googleAccount({ accountId: admission, label: `${admission}@example.com`, priority: index, ...googleStates[admission] });
  switch (name) {
    case "fresh": case "status-fail": case "google-ultra": case "google-connect": return [googleAccount()];
    // A prepared account that has never signed in.
    case "google-exit": return [googleAccount({ quota: undefined, quotaWindows: { fiveHour: null, weekly: null }, quotaStatus: { observedAt: null, stale: false, error: null },
      executors: [{ id: "preview", hostId: "host_example1", enabled: false, autopilotAllowed: false }] })];
    case "stale": return [googleAccount(googleStates["quota-unknown"])];
    case "never": return [googleAccount({ quota: undefined, quotaWindows: { fiveHour: null, weekly: null },
      quotaStatus: { observedAt: null, stale: false, error: null }, admission: { state: "quota-unknown", opensAt: null } })];
    // A failed refresh can leave a recent snapshot inside the collector's age limit.
    case "quota-error": return [googleAccount({ quotaStatus: { observedAt: now - 60_000, stale: false, error: "collection-failed" },
      admission: { state: "quota-unknown", opensAt: null } })];
    // Ordinary threads fill their share while five sessions stay free.
    case "priority-threads": return [googleAccount({ active: 19, queued: 3, maxConcurrentSessions: 24, reservedSlots: 5 })];
    // The scenario switches it off while its chats are open.
    case "closed-chats": return [googleAccount(googleSessions(5, 40, 180))];
    case "admissions": return (Object.keys(googleStates) as NativeAdmissionState[]).map(state);
    case "providers": case "first-fail": case "google-card": case "english": return [
      googleAccount({ ...googleSessions(5, 180), cap: { early: 0.8, late: 0.95 }, ...googleGroups(googleQuota(0.21, 0.63, { limits: [0.92, 0.93] }), null) }),
      googleAccount({ ...googleStates["reserve-only"], accountId: "second", label: "second@example.com", role: "reserve", priority: 1 }),
    ];
    default: return [];
  }
}

const thread = (id: string, title: string, more: Partial<NativePriorityThread> = {}): NativePriorityThread => ({
  id: `thread-${id}`, title, project: "Витрина", machine: "example-server", createdAt: now - 24 * hour, state: "listed", blocked: null, ...more,
});
const saved = [
  thread("saved-1", "Приёмка выпуска"), thread("saved-2", "Разбор обращений"), thread("saved-3", "Проверка счетов", {project: "Биллинг"}),
  // A title without a space must wrap on a phone.
  thread("saved-4", `Сверка-${"журналов-".repeat(10)}`),
  thread("saved-5", "План прошлого месяца", {state: "archived"}),
];
// Two threads share a title and differ by the project.
const conductors = [thread("conductor-1", "Дирижёр"), thread("conductor-2", "Дирижёр", {project: "Биллинг"})];
const others = [
  thread("other-1", "Заметки о тарифах", {blocked: "provider"}), thread("other-2", "Обновление справки", {project: "Архив", blocked: "project"}),
];
const chosen = saved.map(({id}) => id), marked = conductors.map(({id}) => id);
const reserve = (reservedSlots: number, priorityThreadIds: string[]) => ({
  accountId: "example", maxConcurrentSessions: 24, reservedSlots, priorityThreadIds, revision: "b".repeat(64),
});

// Names written by a provisioning script. The first machine has a name, the second does not.
const exit = (id: string, node: string) => ({
  id, version: 1, label: `Managed exit ${node}`, node, hostIds: ["host_example1", "host_example2"], transport: "ssh-connect",
  endpoint: "http://127.0.0.1:19081", dns: "remote", ipv4: true, ipv6: false, failure: "closed",
  expectedExit: ["192.0.2.1"], assurance: "proxy-enforced",
});

const subscribed = {
  state: "active", url: "https://pool.example/v1", checkedAt: now,
  providers: [{id: "codex", available: true, models: ["gpt-example", "gpt-example-codex", "gpt-example-mini"]}],
};
// A pool behind another BB has a long address. It must wrap on a phone.
const rejected = {
  ...subscribed, state: "unauthorized",
  url: `https://team-pool.${"department-".repeat(4)}one.example/api/v1/plugins/account-pool-balanced/http/v1`,
};

/** Where the chat of the thread header can go. After a move the first account still has its history. */
const threadChoices = (currentAccountId: string, oldLauncher: boolean): NativeThreadChoices => ({currentAccountId, accounts: [
  {accountId: "first", label: "first@example.com", role: "primary", admission: {state: "exhausted", opensAt: now + hour},
    ...(currentAccountId === "first" ? {} : {keepsHistory: true as const})},
  {accountId: "second", label: "second@example.com", role: "primary", admission: {state: "open", opensAt: null},
    ...(oldLauncher ? {blocked: "launcher" as const} : {})},
  {accountId: "third", label: `third-${"long-".repeat(10)}name@example.com`, role: "reserve", admission: {state: "reserve-only", opensAt: null},
    ...(oldLauncher ? {blocked: "launcher" as const} : {})},
]});

/** Chats that wait for a switched off account: a failed one, one with a queue, one that cannot go and one without a name. */
const accountChats = (name: string): NativeAccountChat[] => name !== "closed-chats" ? [] : ([
  ["failed", "Приёмка выпуска", "failed", 1], ["queued", "Разбор обращений", "idle", 2],
  ["old", `Сверка-${"журналов-".repeat(10)}`, "running", 0], ["unnamed", null, "idle", 0],
] as const).map(([id, title, state, queued]) => ({id, accountId: "example", title, project: "Витрина", state, queued, closed: false,
  choices: threadChoices("first", id === "old").accounts.slice(1), ...(id === "failed" ? {refusedTurn: true as const} : {})}));

/** A change with its former value, one with long names from the command line, and a refusal. */
function journal(targetId: string | null) {
  const change = {provider: "claude", targetId, outcome: "ok", reasonCode: null, origin: "bb-client", threadId: null, before: null, after: null};
  const entries = targetId === null ? [] : [
    {...change, id: "3", at: now - hour, action: "account.role", before: {role: "primary"}, after: {role: "reserve"}},
    {...change, id: "2", at: now - 2 * hour, action: "account.projects", origin: "operator-cli", threadId: "thr_example0001",
      before: {projects: {onlySelected: false, rules: []}},
      after: {projects: {onlySelected: true, rules: [{projectId: `project-${"name-".repeat(10)}long`, role: "primary"}, {projectId: "example-second", role: "reserve"}]}}},
    {...change, id: "1", at: now - 3 * hour, action: "native.set-egress", provider: "agy", targetId: null, outcome: "refused", reasonCode: "executor-busy"},
  ];
  return {entries, total: entries.length, offset: 0, limit: 30, hasMore: false};
}

export function fixture(name: string) {
  const accounts = name === "many-long" ? Array.from({length: 12}, (_, i) => httpAccount(i, true))
    : name === "status-fail" ? [httpAccount(0, false)]
    : name === "codex-cache" ? [{...httpAccount(0, false), provider: "codex", codexDay: {
      total: {responses: 1_240, withUsage: 1_180, cachedShare: 0.964, averageInputTokens: 120_400},
      bb: {responses: 900, withUsage: 900, cachedShare: 0.97, averageInputTokens: 104_300},
      keys: [{name: "example-team", responses: 300, withUsage: 280, cachedShare: 0.412, averageInputTokens: 172_800},
        {name: `long-${"name-".repeat(12)}key`, responses: 40, withUsage: 0, cachedShare: null, averageInputTokens: null}], moreKeys: 0}}]
    // The pool's own threshold is reached while the provider still has room.
    : name === "team-keys" ? [{...httpAccount(0, false), status: "exhausted", eligible: false, fiveHourUtilization: 0.98,
      teamKeys: {unaffected: 3, withReserve: 1, limited: 1}}]
    : name === "providers" || name === "first-fail" || name === "google-card" || name === "english" || name === "server" ? [
      { ...httpAccount(0, false), email: "claude@example.com" },
      { ...httpAccount(2, false), email: "codex@example.com", provider: "codex", fiveHourUtilization: null, fiveHourResetAt: null, sevenDayUtilization: null, sevenDayResetAt: null,
        limitWindows: [["primary", 300, 0.21, hour], ["secondary", 10_080, 0.63, 24 * hour]].map(([slot, windowMinutes, utilization, left]) =>
          ({ slot, windowMinutes, utilization, resetAt: now + Number(left), status: null, observedAt: now, source: "usage" })) },
      { ...httpAccount(3, false), email: "cursor@example.com", label: "cursor@example.com", provider: "cursor", kind: "api-key", subscriptionType: null,
        fiveHourUtilization: null, fiveHourResetAt: null },
      { ...httpAccount(4, false), email: "devin@example.com", label: "devin@example.com", provider: "devin", kind: "api-key", subscriptionType: null,
        fiveHourUtilization: null, fiveHourResetAt: null, sevenDayUtilization: null, sevenDayResetAt: null,
        limitWindows: [["primary", 1440, 0.21, 6 * hour], ["secondary", 10_080, 0.63, 24 * hour]].map(([slot, windowMinutes, utilization, left]) =>
          ({ slot, windowMinutes, utilization, resetAt: now + Number(left), status: null, observedAt: now, source: "usage" })) },
    ]
    : name === "models" ? [{...httpAccount(0, false), provider: "opencode-go"}]
    : name === "exit-fixed" ? [{...httpAccount(0, false), provider: "cursor"}]
    : name === "exit-unavailable" ? [{...httpAccount(0, false), status: "error", eligible: false,
      error: "Assigned account egress unavailable; no fallback or replay."}] : [];
  return {
    "status.get": rpc["status.get"].output.parse({
      accounts, accepting: true, route: "/preview", enabledAccountCount: accounts.length,
      hosts: [{hostId: "host_example1", hostName: "example-server", mintedAt: now - hour, lastUsedAt: now}],
      inFlight: 0,
      activeAccounts: Object.fromEntries(providerSchema.options.map(id => [id, null])),
      routing: Object.fromEntries(providerSchema.options.map(id => [id, true])),
      ...(name === "subscription-error" ? {remoteSubscription: rejected} : {}),
    }),
    // The header of a chat on the first account. Its process is still open. In `thread-back` that account is off and has refused a turn.
    "thread.account": rpc["thread.account"].output.parse({state: "unobserved", account: null, lastUsedAt: null, native: {
      phase: name === "thread-back" ? "ended" : "active", since: now - hour, pinned: true, ...(name === "thread-back" ? {closed: "off"} : {}),
      account: {label: "first@example.com", role: "primary", used: 1, capacity: 8, ...(name === "thread-back" ? googleQuota(0.2, 0.3) : googleQuota(0.97, 0.7)),
        admission: name === "thread-back" ? {state: "open", opensAt: null} : {state: "exhausted", opensAt: now + hour}},
    }}),
    "thread.accountChoices": rpc["thread.accountChoices"].output.parse({available: false, currentAccountId: null, mode: "auto",
      pinned: false, accounts: [], native: name !== "thread-back" ? threadChoices("first", name === "thread-old-launcher")
        : {...threadChoices("first", false), accounts: threadChoices("first", false).accounts.slice(1), closed: "off", refusedTurn: true}}),
    "native.moveThread": rpc["native.moveThread"].output.parse(threadChoices("second", false)),
    "remoteSubscription.set": rpc["remoteSubscription.set"].output.parse(subscribed),
    "native.accounts": rpc["native.accounts"].output.parse({
      managed: true, accounts: nativeAccounts(name), selectionRevision: "c".repeat(64),
    }),
    "projects.list": rpc["projects.list"].output.parse(name === "google-ultra" ? [{id: "project-one", name: "Example project"},
      {id: "project-two", name: `Example project with a long name ${"and-more-".repeat(8)}`}] : []),
    "googleUltra.status": rpc["googleUltra.status"].output.parse({unanswered: false, machines: name === "google-ultra"
      ? [{hostId: "host_example1", name: "example-server", info: {login: null, projects: []}}] : []}),
    // The scenario `google-connect` answers from two machines in memory instead.
    "agyAccounts.status": rpc["agyAccounts.status"].output.parse({machines: [], exits: [], accounts: []}),
    "googleUltra.loginStart": rpc["googleUltra.loginStart"].output.parse({state: "started", loginId: "11111111-1111-4111-8111-111111111111",
      authorizeUrl: `https://accounts.google.com/o/oauth2/v2/auth?state=${"example".repeat(12)}`, takes: "address", expiresAt: now + hour}),
    "journal.list": rpc["journal.list"].output.parse(journal(name === "english" ? accounts[0]!.id : null)),
    "native.priorityReserve": rpc["native.priorityReserve"].output.parse(reserve(5, chosen)),
    "native.priorityThreads": rpc["native.priorityThreads"].output.parse({threads: [...others, ...conductors, ...saved], conductors: marked}),
    "native.waitingChats": rpc["native.waitingChats"].output.parse({waiting: {}}),
    "native.accountChats": rpc["native.accountChats"].output.parse({chats: accountChats(name)})!,
    "native.updatePriorityReserve": rpc["native.updatePriorityReserve"].output.parse({
      state: "saved", reserve: reserve(6, [...chosen, ...marked]), added: marked, removed: [],
    }),
    "native.egress": rpc["native.egress"].output.parse({supported: true, ref: null, port: null, listening: false, lastConnectedAt: null}),
    "egress.status": rpc["egress.status"].output.parse(name === "google-exit" ? {schema: 1, bindings: {}, pins: {}, unassigned: {},
      profiles: [1, 2].map(version => ({id: "example-exit", version, label: "Example exit", node: "example-exit", hostIds: ["example-host"],
        transport: "ssh-connect", endpoint: "http://127.0.0.1:19081", dns: "remote", ipv4: true, ipv6: false, failure: "closed",
        expectedExit: ["192.0.2.1"], assurance: "proxy-enforced"})),
      displayNames: {"example-exit:2": `example-exit-${"a".repeat(60)}`}} : {
      schema: 1, profiles: [exit("exit-one", "north"), exit("exit-two", "south")],
      bindings: Object.fromEntries([...accounts.flatMap(({id, provider}) => provider === "cursor" ? [] : id), "example"].map(id => [id, {id: "exit-one", version: 1}])),
    }),
    "config.get": rpc["config.get"].output.parse({}),
    "models.access": rpc["models.access"].output.parse(name === "models" ? {
      providers: [{provider: "opencode-go", models: ["example-flash"]}],
      grants: [{provider: "opencode-go", model: "example-pro", threadId: "thread-open", client: null, projectId: null, grantedAt: now - hour, expiresAt: now + 3 * hour}],
      refusals: [
        {provider: "opencode-go", model: "example-large", threadId: "thread-refused", client: null, projectId: null, count: 3, lastAt: now - 5 * 60_000},
        {provider: "opencode-go", model: `vendor/${"long-model-name-".repeat(5)}`, threadId: null, client: "external_laptop", projectId: "project-one", count: 1, lastAt: now - 2 * hour},
      ],
      titles: {"project-one": "Example project", "thread-open": "Сверка документов", "thread-refused": `Чат-${"без-пробелов-".repeat(7)}`},
    } : {providers: [], grants: [], refusals: [], titles: {}}),
    "codexResets.status": rpc["codexResets.status"].output.parse({source: codexResetSource, state: "disabled"}),
  };
}
