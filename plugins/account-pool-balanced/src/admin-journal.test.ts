import Database from "better-sqlite3";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import {
  ADMIN_JOURNAL_MAX_BYTES,
  AdminJournal,
  ALLOWED_JOURNAL_FIELDS,
  NATIVE_MANAGEMENT_AUDIT_KEY,
  adminJournalMigration,
  classifyRefusalCode,
  extractProxyHost,
  readLegacyNativeAudit,
  sanitizeJournalState,
  sanitizeUrl,
} from "./admin-journal.js";
import { RPC_JOURNAL_METHODS, accountPoolRpcContract, parseCliMutation } from "./rpc.js";
import { registerManagementRpc } from "./management-boundary.js";
import { PoolAffinityStore, QUOTA_MIGRATIONS, QuotaStore } from "./store.js";
import { ClientUsage } from "./client-usage.js";
import { EgressDecisions } from "./egress-decisions.js";
import { PoolManagementLocked } from "./management-denied.js";
import { CLIENT, EXECUTOR, startNativeOwnerPool } from "./native-owner-test-fixture.js";
import type { Account, AccountPoolConfig } from "./contracts.js";
import { DEFAULT_ACCOUNT_POOL_CONFIG } from "./contracts.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const SECRETS = [
  "sk-ant-secret-key-999",
  "oauth-access-secret-111",
  "oauth-refresh-secret-222",
  "auth-code-pasted-444",
  "proxyuser",
  "proxypass999",
  "external-bearer-token-555",
  "raw prompt text never log",
];

function memDb(): Database.Database {
  const db = new Database(":memory:");
  cleanups.push(() => { if (db.open) db.close(); });
  return db;
}

function fakeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: randomUUID(), provider: "claude", kind: "api-key", label: "Test Account",
    email: "user@example.com", accountUuid: null, subscriptionType: null, rateLimitTier: null,
    enabled: true, autopilotAllowed: false, priority: 100, createdAt: 1_700_000_000_000,
    lastUsedAt: null, lastUsedHostId: null, role: "primary", cap: null, ...overrides,
  };
}

describe("AdminJournal core guarantees", () => {
  it("drops secrets, proxy credentials, request bodies, and any undecided new field", () => {
    const sanitized = sanitizeJournalState({
      enabled: true, role: "reserve",
      apiKey: SECRETS[0], accessToken: SECRETS[1], refreshToken: SECRETS[2], pasted: SECRETS[3],
      token: SECRETS[6], body: SECRETS[7], prompt: SECRETS[7],
      undecidedFutureField: "must-not-be-stored",
      anthropicUpstreamBaseUrl: "https://proxyuser:proxypass999@api.example.com/secret-path-key/v1?secret=1#frag",
      proxyHost: "proxyuser:proxypass999@proxy.example.com:8080",
    });
    expect(sanitized).toEqual({ enabled: true, role: "reserve", anthropicUpstreamBaseUrl: "https://api.example.com" });
    expect(ALLOWED_JOURNAL_FIELDS.has("undecidedFutureField")).toBe(false);
    expect(ALLOWED_JOURNAL_FIELDS.has("apiKey")).toBe(false);
    expect(extractProxyHost("http://proxyuser:proxypass999@proxy.example.com:8080/p?k=v")).toBe("proxy.example.com:8080");
    expect(sanitizeUrl("https://proxyuser:proxypass999@api.example.com/secret-path-key/v1?token=abc#h")).toBe("https://api.example.com");
    const serialized = JSON.stringify(sanitized);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("secret-path-key");
    expect(serialized).not.toContain("must-not-be-stored");
  });

  it("evicts oldest rows by row count limit and by byte size limit", async () => {
    let clock = 1_700_000_000_000;
    const byRows = new AdminJournal(memDb(), { now: () => ++clock, maxRows: 5, maxBytes: ADMIN_JOURNAL_MAX_BYTES });
    for (let i = 0; i < 9; i++) {
      byRows.record({ action: "account.priority", provider: "claude", targetId: `acc-${i}`, outcome: "ok", before: { priority: i }, after: { priority: i + 1 } });
    }
    const page = await byRows.list({ limit: 50 });
    expect(page.total).toBe(5);
    expect(page.entries.map(e => e.targetId)).toEqual(["acc-8", "acc-7", "acc-6", "acc-5", "acc-4"]);

    let clock2 = 1_700_000_000_000;
    const byBytes = new AdminJournal(memDb(), { now: () => ++clock2, maxRows: 100, maxBytes: 700 });
    for (let i = 0; i < 10; i++) {
      byBytes.record({ action: "account.priority", provider: "codex", targetId: `b-${i}`, outcome: "ok", before: { priority: i, label: "x".repeat(80) }, after: { priority: i + 1, label: "y".repeat(80) } });
    }
    const stats = byBytes.stats();
    expect(stats.rows).toBeLessThan(10);
    expect(stats.rows).toBeGreaterThanOrEqual(1);
    expect(stats.bytes).toBeLessThanOrEqual(700);
    expect((await byBytes.list({ limit: 1 })).entries[0]?.targetId).toBe("b-9");
  });

  it("never breaks an action on journal storage failure and emits only one warning", async () => {
    const db = memDb();
    const warnings: string[] = [];
    const journal = new AdminJournal(db, { onWarning: msg => warnings.push(msg), getAccount: async () => fakeAccount({ id: "acc-1", role: "primary" }) });
    db.close();
    const updated = fakeAccount({ id: "acc-1", role: "reserve" });
    const first = await journal.recordRpc("account.setRole", "account.role", { accountId: "acc-1", role: "reserve" }, async () => ({ account: updated }));
    const second = await journal.recordRpc("account.setRole", "account.role", { accountId: "acc-1", role: "reserve" }, async () => ({ account: updated }));
    expect(first).toEqual({ account: updated });
    expect(second).toEqual({ account: updated });
    expect(warnings).toHaveLength(1);
  });

  it("never breaks an action when journal preparation, CLI parsing, or post-processing throws", async () => {
    const warnings: string[] = [];
    const journal = new AdminJournal(memDb(), {
      onWarning: msg => warnings.push(msg),
      getAccount: async () => { throw new Error("account store unavailable"); },
      getConfig: () => { throw new Error("config unavailable"); },
    });

    const updated = fakeAccount({ id: "acc-1", role: "reserve" });
    let rpcCalls = 0;
    const rpcRes = await journal.recordRpc("account.setRole", "account.role", { accountId: "acc-1", role: "reserve" }, async () => {
      rpcCalls += 1;
      return { account: updated };
    });
    expect(rpcRes).toEqual({ account: updated });
    expect(rpcCalls).toBe(1);

    let cliCalls = 0;
    const cliRes = await journal.recordCli(["account", "disable", "acc-1"], () => { throw new Error("parse boom"); }, {}, async () => {
      cliCalls += 1;
      return { exitCode: 0, stdout: "disabled\n" };
    });
    expect(cliRes).toEqual({ exitCode: 0, stdout: "disabled\n" });
    expect(cliCalls).toBe(1);

    // Post-run inspection error must not re-run the action or record success as a refusal.
    const throwingResult = { get state(): string { throw new Error("getter boom"); } };
    let postCalls = 0;
    const postRes = await journal.recordRpc("routing.set", "routing.set", { provider: "claude", enabled: false }, async () => {
      postCalls += 1;
      return throwingResult;
    });
    expect(postRes).toBe(throwingResult);
    expect(postCalls).toBe(1);

    expect((await journal.list()).total).toBe(0);
    expect(warnings).toHaveLength(1);
  });

  it("reads legacy Antigravity audit alongside new entries without duplicating legacy-owned actions", async () => {
    const legacyRaw = {
      entries: [
        { at: 1_700_000_010_000, action: "executor-enabled-update", origin: "operator-cli", accountId: "sub-old", executorId: "exec-1", hostId: "host-one", enabled: { from: true, to: false }, threadId: "thr_legacy1" },
        { at: 1_700_000_020_000, action: "priority-reserve-update", origin: "bb-client", accountId: "sub-old", reservedSlots: { from: 0, to: 2 }, added: ["thr_p1"], removed: [] },
      ],
    };
    const journal = new AdminJournal(memDb(), {
      now: () => 1_700_000_050_000,
      readLegacyNativeAudit: () => readLegacyNativeAudit(legacyRaw),
      isNativeAccount: id => id === "sub-old",
    });
    // Legacy-owned native success does NOT duplicate into SQLite; refusal DOES write to SQLite.
    await journal.recordRpc("native.updateCallers", "native.update-callers", { accountId: "sub-old", executorId: "exec-1" }, async () => ({ state: "saved" }));
    await journal.recordRpc("native.updateCallers", "native.update-callers", { accountId: "sub-old", executorId: "exec-1" }, async () => ({ state: "refused", code: "executor-busy" }));
    await journal.recordRpc("account.disable", "account.disable", { id: "sub-old" }, async () => ({ account: fakeAccount({ id: "sub-old", provider: "agy", enabled: false }) }));

    const page = await journal.list({ provider: "agy", limit: 20 });
    expect(page.total).toBe(3);
    expect(page.entries.map(e => [e.action, e.outcome, e.reasonCode])).toEqual([
      ["native.update-callers", "refused", "executor-busy"],
      ["native.update-priority-reserve", "ok", null],
      ["native.executor-enabled", "ok", null],
    ]);
    expect(page.entries[2]?.threadId).toBe("thr_legacy1");
  });

  it("allows rolling back to the 0.4.171 schema after journal writes", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pool-journal-rollback-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));

    const host1 = createFakePluginHost({ pluginId: "account-pool", dataDir: dir });
    const db1 = host1.bb.storage.database();
    host1.bb.storage.migrate(db1, QUOTA_MIGRATIONS);
    const journal = new AdminJournal(db1);
    journal.record({ action: "account.enable", provider: "claude", targetId: randomUUID(), outcome: "ok", before: { enabled: false }, after: { enabled: true } });
    expect((await journal.list()).total).toBe(1);
    await host1.harness.lifecycle.dispose();

    const host2 = createFakePluginHost({ pluginId: "account-pool", dataDir: dir });
    cleanups.push(() => host2.harness.lifecycle.dispose());
    const db2 = host2.bb.storage.database();
    expect(() => host2.bb.storage.migrate(db2, QUOTA_MIGRATIONS)).not.toThrow();
    const quotas = new QuotaStore(db2);
    const id = randomUUID();
    quotas.put({ ...quotas.get(id), fiveHourUtilization: 0.42 });
    expect(quotas.get(id).fiveHourUtilization).toBe(0.42);
    const affinity = new PoolAffinityStore(db2);
    affinity.putActiveAccount("claude", id);
    expect(affinity.loadActiveAccounts().get("claude")?.accountId).toBe(id);
    expect(new ClientUsage(db2).snapshot("external_sample").requestsLast5h).toBe(0);
    expect(new EgressDecisions(db2).count()).toBe(0);
    expect(adminJournalMigration).not.toMatch(/\b(DROP|ALTER)\b/i);
  });

  it("maps refusals to safe fixed reason codes without echoing arbitrary messages", () => {
    expect(classifyRefusalCode(new Error(`Invalid token ${SECRETS[0]}`))).toBe("action-failed");
    expect(classifyRefusalCode(new Error("Общее правило изменилось."))).toBe("conflict");
    expect(classifyRefusalCode(new Error("Account not found."))).toBe("not-found");
    expect(classifyRefusalCode(new PoolManagementLocked())).toBe("pool-management-locked");
    expect(classifyRefusalCode(Object.assign(new Error("secret"), { code: "native-executor-busy" }))).toBe("native-executor-busy");
  });
});

describe("Contract completeness via registerManagementRpc", () => {
  it("classifies every method in accountPoolRpcContract so a new unrecorded method fails tests", () => {
    expect(Object.keys(RPC_JOURNAL_METHODS).sort()).toEqual(Object.keys(accountPoolRpcContract).sort());
    const expectedRead = new Set([
      "account.list", "account.refreshUsage", "browser.open", "codexResets.status", "config.get",
      "egress.status", "journal.list", "maintenance.status", "models.access", "native.accounts", "native.checkStopped",
      "native.egress", "native.executorCallers", "native.leaseDetail", "native.priorityReserve",
      "native.priorityThreads", "native.accountChats", "native.waitingChats", "native.probe", "projects.list", "remoteSubscription.refresh",
      "status.get", "status.routedThreads", "thread.account", "thread.accountChoices", "vpnPolicy.get",
      "googleUltra.status", "googleUltra.loginProgress", "agyAccounts.status", "agyAccounts.check", "agyAccounts.loginProgress",
    ]);
    const expectedSession = new Set([
      "agyAccounts.loginCancel", "agyAccounts.loginStart", "agyAccounts.loginSubmit", "codexLogin.cancel",
      "codexLogin.start", "grokLogin.cancel", "grokLogin.start", "login.reauthorize", "login.start",
      "googleUltra.loginStart", "googleUltra.loginSubmit", "googleUltra.loginCancel",
    ]);
    for (const [method, spec] of Object.entries(RPC_JOURNAL_METHODS)) {
      if (spec === "read") expect(expectedRead.has(method)).toBe(true);
      else if (spec === "session") expect(expectedSession.has(method)).toBe(true);
      else { expect(expectedRead.has(method)).toBe(false); expect(expectedSession.has(method)).toBe(false); }
    }
  });

  it("records every mutating contract method through registerManagementRpc with before/after for account & config", async () => {
    let clock = 1_700_000_000_000;
    const accId = randomUUID();
    const acc = fakeAccount({ id: accId, provider: "claude", role: "primary", priority: 10, enabled: true, cap: null });
    let cfg: AccountPoolConfig = { ...DEFAULT_ACCOUNT_POOL_CONFIG };
    const journal = new AdminJournal(memDb(), {
      now: () => ++clock,
      getAccount: async id => (id === accId ? acc : null),
      getConfig: () => cfg,
    });

    const registered: Record<string, (input: unknown, context?: unknown) => unknown> = {};
    const bb = { rpc: { register: (_c: unknown, h: typeof registered) => Object.assign(registered, h) } } as unknown as Pick<BbPluginApi, "rpc">;
    const handlers = Object.fromEntries(Object.keys(accountPoolRpcContract).map(m => [m, async (input: Record<string, unknown>) => {
      if (m === "config.set") {
        if (input.weeklyRuleChange) {
          const ch = input.weeklyRuleChange as { provider: "codex"; rule: NonNullable<AccountPoolConfig["weeklyRules"]>["codex"] };
          cfg = { ...cfg, weeklyRules: { codex: ch.rule } };
        } else cfg = { ...cfg, ...input };
        return cfg;
      }
      if (m === "account.remove") return { removed: true };
      if (m === "codexLogin.poll" || m === "grokLogin.poll") return { status: "complete", account: fakeAccount({ provider: m.startsWith("codex") ? "codex" : "grok" }) };
      if (m === "native.addAccount") return { state: "added", accountId: "native-account-1" };
      if (m === "native.setEgress") return { state: "saved", egress: { supported: true, ref: { id: "e1", version: 1 }, port: 31001, listening: true, lastConnectedAt: null } };
      if (m === "native.releaseUncertain" || m === "native.updateCallers" || m === "native.updatePriorityReserve") return { state: "refused", code: "executor-busy" };
      if (m === "account.setWeeklyBudget") return { account: { ...acc, weeklyBudget: { rule: { mode: "fixed", ceiling: 80 }, override: null } } };
      if (m.startsWith("account.set") || m === "account.enable" || m === "account.disable") return { account: { ...acc, ...input } };
      if (m === "account.add" || m === "login.complete") return fakeAccount({ provider: "kimi" });
      return null;
    }])) as unknown as PluginRpcHandlers<typeof accountPoolRpcContract>;
    registerManagementRpc(bb, handlers, journal);

    const mutating = Object.keys(accountPoolRpcContract).filter(m => {
      const s = RPC_JOURNAL_METHODS[m as keyof typeof accountPoolRpcContract];
      return s !== "read" && s !== "session";
    });
    const rev = "a".repeat(64);
    const inputs: Record<string, unknown> = {
      "account.add": { provider: "kimi", source: { kind: "api-key", apiKey: SECRETS[0] }, label: "K1", priority: 10 },
      "account.remove": { id: accId },
      "account.enable": { id: accId },
      "account.disable": { id: accId },
      "account.setRole": { accountId: accId, role: "reserve" },
      "account.setPriority": { accountId: accId, priority: 5 },
      "account.setProjects": { accountId: accId, projects: { onlySelected: true, rules: [{ projectId: "p1", role: "primary" }] } },
      "account.setCap": { accountId: accId, cap: { early: 0.4, late: 0.8 } },
      "account.setWeeklyBudget": { accountId: accId, expected: null, change: { kind: "rule", rule: { mode: "fixed", ceiling: 80 } } },
      "account.setPolicy": { accountId: accId, policy: { enabled: true, fiveHourKeep: 15, weeklyKeep: 20, reserveDrainHours: 12, schedule: null } },
      "account.setModelRules": { accountId: accId, modelRules: [{ pattern: "claude-*", mode: "allow" }] },
      "account.setDrainOnce": { accountId: accId, enabled: true, allProjects: true },
      "account.setAutopilotAllowed": { accountId: accId, allowed: true, expectedAllowed: false },
      "account.setEmail": { accountId: accId, email: "new@example.com" },
      "account.reorder": { provider: "claude", accountIds: [accId] },
      "routing.set": { provider: "claude", enabled: false },
      "config.set": { switchThreshold: 0.85 },
      "egress.configure": { id: "e1", version: 1, label: "E1", transport: "http-connect" },
      "egress.registerProxy": { id: "p1", label: "P1", url: `http://${SECRETS[4]}:${SECRETS[5]}@proxy.example.com:8080/` },
      "egress.proxy": { accountId: accId, url: `http://${SECRETS[4]}:${SECRETS[5]}@proxy.example.com:8080/` },
      "egress.bind": { accountId: accId, ref: { id: "e1", version: 1 } },
      "egress.retire": { id: "e1", version: 1, retired: true },
      "egress.scopeAccept": { accountId: accId, profile: { id: "e1", version: 1 } },
      "egress.scopeRevoke": { accountId: accId, acceptanceId: randomUUID() },
      "models.setOpen": { provider: "opencode-go", models: ["example-flash"], expected: [] },
      "models.grant": { provider: "opencode-go", model: "example-large", threadId: "thr_1", client: null, projectId: null, hours: 4 },
      "models.revoke": { provider: "opencode-go", model: "example-large", threadId: null, client: "external_laptop", projectId: "p1" },
      "token.rotate": { machine: "host-one" },
      "bypass.set": { threadId: "thr_1", bypassed: true },
      "thread.switchAccount": { threadId: "thr_1", accountId: accId },
      "login.complete": { sessionId: randomUUID(), pasted: SECRETS[3] },
      "codexLogin.poll": { sessionId: randomUUID() },
      "grokLogin.poll": { sessionId: randomUUID() },
      "remoteCodex.set": { url: "https://pool.example.com/relay", projectId: "p1", hostId: "h1", token: SECRETS[6] },
      "remoteSubscription.set": { url: "https://sub.example.com/relay", token: SECRETS[6] },
      "remoteSubscription.clear": null,
      "native.addAccount": { label: "G1" },
      "native.updateAccount": { accountId: "sub-1", expectedRevision: rev, role: "reserve" },
      "native.setProjects": { accountId: "sub-1", projects: { onlySelected: true, rules: [] }, expectedRevision: rev },
      "native.prefer": { executorId: "exec-1", expectedRevision: rev },
      "native.releaseUncertain": { leaseId: randomUUID(), accountId: "sub-1", executorId: "exec-1", expectedRevision: rev, acknowledgement: "release-without-stop-evidence" },
      "native.updateCallers": { accountId: "sub-1", executorId: "exec-1", expectedRevision: rev, callerIds: ["h1"], catalogCallerIds: [] },
      "native.updatePriorityReserve": { accountId: "sub-1", expectedRevision: rev, reservedSlots: 1, priorityThreadIds: ["thr_1"] },
      "native.setEgress": { accountId: "sub-1", ref: { id: "e1", version: 1 } },
      "native.moveThread": { threadId: "thr_1", accountId: "sub-1", expectedAccountId: "sub-2", historyLoss: "accepted" },
      "agyAccounts.connect": { accountId: "sub-1", hostIds: ["host-one"], exitId: "exit-one" },
      "agyAccounts.repair": { accountId: "sub-1", hostId: "host-one" },
      "googleUltra.setProject": { hostId: "host-one", projectId: "p1", enabled: true },
      "googleUltra.logout": { hostId: "host-one" },
    };
    expect(Object.keys(inputs).sort()).toEqual([...mutating].sort());

    let count = 0;
    for (const method of mutating) {
      await registered[method]!(inputs[method], CLIENT);
      count += 1;
      expect((await journal.list({ limit: 200 })).total, `method ${method} must record 1 entry`).toBe(count);
    }

    // Verify before/after on account.setRole and config.set (including vpn-only and weekly-rule).
    await registered["config.set"]!({ vpnOnlyProviders: ["claude"], vpnGuardEnabled: true }, CLIENT);
    await registered["config.set"]!({ weeklyRuleChange: { provider: "codex", expected: null, rule: { mode: "fixed", ceiling: 75 } } }, CLIENT);
    const all = await journal.list({ limit: 200 });
    expect(all.total).toBe(count + 2);
    const roleEntry = all.entries.find(e => e.action === "account.role")!;
    expect(roleEntry.before).toEqual({ role: "primary" });
    expect(roleEntry.after).toMatchObject({ role: "reserve" });
    const moveEntry = all.entries.find(e => e.action === "native.move-thread")!;
    expect(moveEntry).toMatchObject({ targetId: "sub-1", before: { selectedAccountId: "sub-2" }, after: { selectedAccountId: "sub-1", threadId: "thr_1" } });
    expect(all.entries[0]?.action).toBe("config.weekly-rule");
    expect(all.entries[1]?.action).toBe("config.vpn-only");
    expect(all.entries[1]?.before).toMatchObject({ vpnGuardEnabled: false });
    expect(all.entries[1]?.after).toMatchObject({ vpnGuardEnabled: true });

    const dump = JSON.stringify(all);
    for (const secret of SECRETS) expect(dump).not.toContain(secret);
  });

  it("does not claim where a chat was when its move is refused", async () => {
    const journal = new AdminJournal(memDb());
    await expect(journal.recordRpc("native.moveThread", "native.move-thread", { threadId: "thr_1", accountId: "sub-1", expectedAccountId: "sub-2" },
      async () => { throw new Error("native-chat-account-changed"); })).rejects.toThrow("native-chat-account-changed");
    expect((await journal.list()).entries).toMatchObject([{ action: "native.move-thread", targetId: "sub-1", outcome: "refused", before: null, after: null }]);
  });

  it("names the account that a CLI command has added, also after a sign-in", async () => {
    const id = randomUUID();
    const known = fakeAccount({ id, provider: "grok", kind: "oauth", label: "Team (two)", priority: 7 });
    const lost = randomUUID();
    const journal = new AdminJournal(memDb(), { getAccount: async key => { if (key === lost) throw new Error("store unavailable"); return key === id ? known : null; } });
    const answer = { exitCode: 0, stdout: `Added Team (two) (${id}).\n` };
    for (const argv of [["account", "add", "--provider", "grok", "--import"], ["account", "login-complete"], ["account", "login-poll", "--provider", "grok"]]) {
      expect(await journal.recordCli(argv, parseCliMutation, {}, async () => answer)).toBe(answer);
    }
    const page = await journal.list({ accountId: id });
    expect(page.entries.map(e => [e.provider, e.after?.label, e.after?.kind, e.after?.priority])).toEqual(Array(3).fill(["grok", "Team (two)", "oauth", 7]));
    // The entry stays when the account cannot be read, and a refusal names none.
    await journal.recordCli(["account", "login-complete"], parseCliMutation, {}, async () => ({ exitCode: 0, stdout: `Added x (${lost}).\n` }));
    await journal.recordCli(["account", "login-complete"], parseCliMutation, {}, async () => ({ exitCode: 1, stderr: `Expired (${id}).\n` }));
    expect((await journal.list()).entries.slice(0, 2).map(e => [e.outcome, e.targetId])).toEqual([["refused", null], ["ok", lost]]);
  });

  it("keeps the former limits, model rules, address and permissions of an account", async () => {
    const id = randomUUID(), policy = { enabled: true, fiveHourKeep: 15, weeklyKeep: null, reserveDrainHours: null, schedule: null };
    const modelRules = [{ pattern: "claude-*", mode: "allow" as const }];
    const journal = new AdminJournal(memDb(), { getAccount: async () => fakeAccount({ id, policy, modelRules, drainOnce: true, autopilotAllowed: true }) });
    const changes = [["account.setPolicy", "account.policy", { policy: { ...policy, enabled: false } }], ["account.setModelRules", "account.model-rules", { modelRules: [] }],
      ["account.setEmail", "account.email", { email: "new@example.com" }], ["account.setDrainOnce", "account.drain", { enabled: false }],
      ["account.setAutopilotAllowed", "account.autopilot", { allowed: false }]] as const;
    for (const [method, action, input] of changes) await journal.recordRpc(method, action, { accountId: id, ...input }, async () => null);
    expect((await journal.list()).entries.reverse().map(e => e.before)).toEqual([{ policy }, { modelRules }, { email: "user@example.com" }, { drainOnce: true }, { autopilotAllowed: true }]);
  });

  it("ignores read-only CLI commands in parseCliMutation", () => {
    expect(parseCliMutation(["status", "--json"])).toBeNull();
    expect(parseCliMutation(["journal", "--limit", "10"])).toBeNull();
    expect(parseCliMutation(["client", "limits", "team-one"])).toBeNull();
    expect(parseCliMutation(["maintenance", "status", "--json"])).toBeNull();
    expect(parseCliMutation(["account", "model-rules", "acc-1"])).toBeNull();
    expect(parseCliMutation(["native", "reserve", "sub-1"])).toBeNull();
  });
});

describe("End-to-end plugin integration", () => {
  it("records RPC and CLI mutations, refusals, legacy Antigravity, pagination and enforces owner-only access", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pool-admin-journal-e2e-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));

    const pool = await startNativeOwnerPool([EXECUTOR]);
    cleanups.push(() => pool.dispose());

    await pool.host.bb.storage.kv.set(NATIVE_MANAGEMENT_AUDIT_KEY, {
      entries: [{
        at: 1_700_000_000_500, action: "executor-enabled-update", origin: "bb-client",
        accountId: EXECUTOR.accountId, executorId: EXECUTOR.id, hostId: EXECUTOR.hostId,
        enabled: { from: false, to: true },
      }],
    });

    const added = await pool.client("account.add", {
      provider: "kimi", source: { kind: "api-key", apiKey: SECRETS[0] }, label: "Kimi Primary", priority: 10,
    }) as { id: string };

    const cliCtx = { threadId: "thr_cli_op1" };
    expect((await pool.runCli(["account", "role", added.id, "reserve"], cliCtx)).exitCode).toBe(0);
    expect((await pool.runCli(["account", "disable", added.id], cliCtx)).exitCode).toBe(0);
    expect((await pool.runCli(["account", "enable", added.id], cliCtx)).exitCode).toBe(0);
    expect((await pool.runCli(["config", "set", "vpnOnlyProviders", "claude,codex"], cliCtx)).exitCode).toBe(0);
    expect((await pool.runCli(["routing", "kimi", "--off"], cliCtx)).exitCode).toBe(0);

    const draft = await pool.runCli(["account", "add", "--provider", "grok", "--draft", "--email", "owner@example.test", "--label", "CLI draft"], cliCtx);
    expect(draft.exitCode).toBe(0);
    const grok = await pool.client("journal.list", { provider: "grok" }) as { entries: Array<{ action: string; targetId: string; after: Record<string, unknown> }> };
    expect(grok.entries).toEqual([expect.objectContaining({ action: "account.add", after: expect.objectContaining({ label: "CLI draft" }) })]);
    expect(draft.stdout).toBe(`Added CLI draft (${grok.entries[0]!.targetId}).\n`);

    const keyFile = path.join(dir, "client.token");
    expect((await pool.runCli(["client", "add", "team-one", "--output", keyFile, "--project", "project-one"], cliCtx)).exitCode).toBe(0);
    const clientToken = (await fs.readFile(keyFile, "utf8")).trim();
    const limSnap = JSON.parse((await pool.runCli(["client", "limits", "team-one"], cliCtx)).stdout) as Record<string, unknown>;
    expect((await pool.runCli(["client", "limits", "team-one", "--change-json", JSON.stringify({ expected: limSnap, limits: { maxConcurrentRequests: 2 } })], cliCtx)).exitCode).toBe(0);
    expect((await pool.runCli(["client", "revoke", "team-one"], cliCtx)).exitCode).toBe(0);

    const owner1 = randomUUID(), owner2 = randomUUID();
    expect((await pool.runCli(["maintenance", "acquire-graceful", "--owner", owner1, "--json"], cliCtx)).exitCode).toBe(0);
    expect((await pool.runCli(["maintenance", "release", "--owner", owner2, "--json"], cliCtx)).exitCode).toBe(1);
    expect((await pool.runCli(["maintenance", "release", "--owner", owner1, "--json"], cliCtx)).exitCode).toBe(0);

    const missingId = randomUUID();
    expect(await pool.client("account.remove", { id: missingId })).toEqual({ removed: false });
    expect(await pool.client("native.addAccount", { label: EXECUTOR.label })).toEqual({ state: "refused", code: "label-exists" });

    // Pagination + filter by provider & account.
    const page1 = await pool.client("journal.list", { limit: 4, offset: 0 }) as { entries: Array<{ id: string }>; total: number; hasMore: boolean };
    expect(page1.entries).toHaveLength(4);
    expect(page1.hasMore).toBe(true);
    const kimi = await pool.client("journal.list", { provider: "kimi", accountId: added.id, limit: 20 }) as { entries: Array<{ action: string; origin: string; threadId: string | null; before: Record<string, unknown> | null; after: Record<string, unknown> | null }> };
    expect(kimi.entries.map(e => e.action)).toEqual(["account.enable", "account.disable", "account.role", "account.add"]);
    expect(kimi.entries.find(e => e.action === "account.role")).toMatchObject({ before: { role: "primary" }, after: { role: "reserve" }, origin: "operator-cli", threadId: "thr_cli_op1" });

    const agy = await pool.client("journal.list", { provider: "agy", limit: 20 }) as { entries: Array<{ id: string; action: string; outcome: string; reasonCode: string | null }> };
    expect(agy.entries.some(e => e.id.startsWith("legacy-agy-") && e.action === "native.executor-enabled")).toBe(true);
    expect(agy.entries.some(e => e.action === "native.add-account" && e.outcome === "refused" && e.reasonCode === "label-exists")).toBe(true);

    const full = await pool.client("journal.list", { limit: 100 }) as { entries: Array<{ action: string; outcome: string; reasonCode: string | null; targetId: string | null }> };
    expect(full.entries.some(e => e.action === "account.remove" && e.targetId === missingId && e.outcome === "refused" && e.reasonCode === "not-found")).toBe(true);
    expect(full.entries.some(e => e.action === "maintenance.release" && e.outcome === "refused" && e.reasonCode === "busy")).toBe(true);
    expect(JSON.stringify(full)).not.toContain(SECRETS[0]);
    expect(JSON.stringify(full)).not.toContain(clientToken);
    expect(JSON.stringify(full)).not.toContain(owner1);

    // Read-only CLI `bb pool journal`.
    const cliJson = await pool.runCli(["journal", "--account", added.id, "--limit", "2", "--json"]);
    expect(cliJson.exitCode).toBe(0);
    expect(JSON.parse(cliJson.stdout)).toMatchObject({ total: 4, hasMore: true });
    expect((await pool.runCli(["journal", "--limit", "3"])).exitCode).toBe(0);
    expect((await pool.runCli(["journal", "--clear"])).exitCode).toBe(1);

    // Access control: owner-only RPC, no HTTP route for external keys.
    await expect(pool.call("journal.list", {}, { experimental_caller: { kind: "plugin", pluginId: "model-connections" } })).rejects.toThrow(PoolManagementLocked);
    await expect(pool.call("journal.list", {}, undefined)).rejects.toThrow(PoolManagementLocked);
    await expect(pool.host.harness.behavior.fetchHttp("GET", "/journal", { headers: { authorization: `Bearer ${clientToken}` } })).rejects.toThrow(/no http route/i);
  });
});
