// Build-time only: validate each wire response before it enters the browser bundle.
import { accountPoolRpcContract as rpc } from "../src/rpc.js";
import { providerSchema } from "../src/contracts.js";
import { nativeQuotaMaxAgeMs } from "../src/native-quota-wire.js";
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
    drainOpensAt: null, status: "ready",
  };
}

function nativeAccount(name: string) {
  // Exercise client-side expiry independently of a server-side stale flag.
  const observedAt = name === "never" ? null : now - (name === "stale" ? nativeQuotaMaxAgeMs + 60_000 : 60_000);
  const failed = name === "quota-error";
  return {
    accountId: "example", label: "native@example.com", active: 0, queued: 0, uncertain: 0,
    projects: {onlySelected: false, rules: []}, projectsRevision: "a".repeat(64), mixedProjects: false,
    executors: [{id: "preview", enabled: true, autopilotAllowed: false}],
    // A failed refresh can leave a recent snapshot inside the collector's age limit.
    quotaStatus: {observedAt, stale: observedAt === null, error: failed ? "collection-failed" : null},
    ...(observedAt === null ? {} : {quota: {observedAt, rows: [
      {group: "Example", window: "fiveHour", remainingPercent: 79, resetAt: now + hour},
      {group: "Example", window: "weekly", remainingPercent: 37, resetAt: now + 24 * hour},
    ]}}),
    // Ordinary threads fill their share while five sessions stay free.
    ...(name === "priority-threads" ? {active: 19, queued: 3, maxConcurrentSessions: 24, reservedSlots: 5} : {}),
  };
}

// The longest identifier the server accepts must wrap on a phone.
const longThread = `thread-${"a".repeat(73)}`;
const listed = Array.from({length: 5}, (_, i) => `thread-example-${i + 1}`);
const reserve = (reservedSlots: number, priorityThreadIds: string[]) => ({
  accountId: "example", maxConcurrentSessions: 24, reservedSlots, priorityThreadIds, revision: "b".repeat(64),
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

export function fixture(name: string) {
  const native = ["fresh", "stale", "never", "quota-error", "priority-threads", "google-exit"].includes(name);
  const accounts = name === "many-long" ? Array.from({length: 12}, (_, i) => httpAccount(i, true))
    : name === "status-fail" ? [httpAccount(0, false)] : [];
  return {
    "status.get": rpc["status.get"].output.parse({
      accounts, accepting: true, route: "/preview", hosts: [], enabledAccountCount: accounts.length,
      inFlight: 0,
      activeAccounts: Object.fromEntries(providerSchema.options.map(id => [id, null])),
      routing: Object.fromEntries(providerSchema.options.map(id => [id, true])),
      ...(name === "subscription-error" ? {remoteSubscription: rejected} : {}),
    }),
    "remoteSubscription.set": rpc["remoteSubscription.set"].output.parse(subscribed),
    "native.accounts": rpc["native.accounts"].output.parse({
      managed: true, accounts: native ? [nativeAccount(name)] : [],
      // Account settings open only with a version to save against.
      ...(name === "priority-threads" || name === "google-exit" ? {selectionRevision: "c".repeat(64)} : {}),
    }),
    "projects.list": rpc["projects.list"].output.parse([]),
    "native.priorityReserve": rpc["native.priorityReserve"].output.parse(reserve(5, listed)),
    "native.updatePriorityReserve": rpc["native.updatePriorityReserve"].output.parse({
      state: "saved", reserve: reserve(6, [...listed, longThread]), added: [longThread], removed: [],
    }),
    "native.addAccount": rpc["native.addAccount"].output.parse({state: "added", accountId: "example"}),
    "native.egress": rpc["native.egress"].output.parse({supported: true, ref: null, port: null, listening: false, lastConnectedAt: null}),
    "native.setEgress": rpc["native.setEgress"].output.parse({state: "saved", egress: {
      supported: true, ref: {id: "example-exit", version: 2}, port: 18460, listening: true, lastConnectedAt: null}}),
    "egress.status": rpc["egress.status"].output.parse({schema: 1, bindings: {}, pins: {}, unassigned: {},
      profiles: [1, 2].map(version => ({id: "example-exit", version, label: "Example exit", node: "example-exit", hostIds: ["example-host"],
        transport: "ssh-connect", endpoint: "http://127.0.0.1:19081", dns: "remote", ipv4: true, ipv6: false, failure: "closed",
        expectedExit: ["192.0.2.1"], assurance: "proxy-enforced"})),
      displayNames: {"example-exit:2": `example-exit-${"a".repeat(60)}`}}),
    "config.get": rpc["config.get"].output.parse({}),
    "codexResets.status": rpc["codexResets.status"].output.parse({source: codexResetSource, state: "disabled"}),
  };
}
