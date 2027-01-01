import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerPoolCli } from "./cli.js";
import { accountPoolConfigSchema, type Account, type AccountQuota, type PoolProvider } from "./contracts.js";
import { createHub } from "./hub.js";
import { pluginPrincipal } from "./plugin-principal.js";
import { REFUSALS_MAX_ROWS, REFUSALS_TTL_MS, RefusalHistory, supplierCode, type RefusalCaller, type RefusalReport, type RefusalRow } from "./refusal-history.js";
import { RequestJournal } from "./request-journal.js";
import { AccountStore, PoolAffinityStore, QUOTA_MIGRATIONS, QuotaStore } from "./store.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); while (cleanups.length) await cleanups.pop()!(); });
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const NOW = Date.parse("2026-01-05T10:00:00Z");
const PROJECT = "proj_fixture1", CHAT = "thr_fixture1", OTHER_CHAT = "thr_fixture2";
const MODELS = { claude: "claude-sonnet-5", zai: "glm-5.2", codex: "gpt-6-astra" } as const;
const PATHS = { claude: "/v1/messages", zai: "/v1/chat/completions", codex: "/v1/responses" } as const;
type Provider = keyof typeof MODELS;

async function folder() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "refusals-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A hub with one synthetic provider, with or without the record. */
async function pool(provider: Provider, { config = {}, answer = () => Response.json({ ok: true }), recorded = true }:
  { config?: Record<string, unknown>; answer?: () => Response; recorded?: boolean } = {}) {
  const dir = await folder();
  const host = createFakePluginHost({ pluginId: "fixture-pool", dataDir: dir });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const clock = { now: NOW };
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, "secrets")), db = host.bb.storage.database();
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  const quotas = new QuotaStore(db, () => clock.now);
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [], ...config });
  const file = path.join(dir, "journal", "refusals.json");
  const journal = new RequestJournal(path.join(dir, "journal", "recent.json"), () => clock.now);
  await journal.initialize();
  cleanups.push(() => journal.close());
  const fetch = vi.fn(async () => answer());
  const chosen: { account?: string } = {};
  const hub = createHub({ route: "/pool", accounts, quotas, affinity: new PoolAffinityStore(db), getSettings: () => settings, ...(recorded && { journal }),
    hubTokens: { authenticate: async () => "host", list: async () => [] }, now: () => clock.now, fetch, fetchIpv4: fetch,
    pinnedRouteAccount: () => chosen.account ?? null });
  cleanups.push(() => hub.stop());
  const add = async (label: string, quota: Partial<AccountQuota> = {}, fields: Partial<Account> = {}) => {
    const account = await accounts.add({ provider, kind: "api-key", label, email: "person@example.com", accountUuid: null,
      subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100, ...fields }, { kind: "api-key", apiKey: "synthetic-account-key" });
    quotas.put({ ...quotas.get(account.id), observedAt: NOW - MINUTE, ...quota });
    return account;
  };
  const internal = hub as unknown as { forward: Function; options: { adapters: Map<string, unknown> } };
  const send = async ({ thread = CHAT, caller = "host", purpose, text = "hello", model = MODELS[provider], headers = {} }:
    { thread?: string | null; caller?: string; purpose?: "autopilot"; text?: string; model?: string; headers?: Record<string, string> } = {}) => {
    const body = JSON.stringify({ model, messages: [{ role: "user", content: text }] });
    const response: Response = await internal.forward(new Request(`http://localhost${PATHS[provider]}`, { method: "POST", body, headers: { "content-type": "application/json", ...headers } }),
      new TextEncoder().encode(body), internal.options.adapters.get(provider), caller, PROJECT, thread, purpose);
    return { status: response.status, headers: [...response.headers], text: await response.text() };
  };
  const report = () => journal.refusals.report();
  return { add, send, report, clock, quotas, journal, file, chosen };
}

const closedWeek = { sevenDayUtilization: 0.6, sevenDayResetAt: NOW + 48 * HOUR };
const steps = { weeklyRules: { claude: { mode: "scheduled", ceiling: 40, steps: [{ hoursBeforeReset: 72, ceiling: 50 }, { hoursBeforeReset: 46, ceiling: 80 }] } } };
// A longer pause than the one that the pool sits out itself.
const limited = (code: string, message = "synthetic limit") => () => Response.json({ error: { code, message } }, { status: 429, headers: { "retry-after": "300", "x-note": message } });

const caller = (fields: Partial<RefusalCaller> = {}): RefusalCaller =>
  ({ provider: "zai", who: "chat", projectId: PROJECT, threadId: CHAT, clientHash: null, model: "glm-5.2", family: "other", ...fields });
async function history() {
  const file = path.join(await folder(), "journal", "refusals.json"), clock = { now: NOW };
  const open = async () => { const made = new RefusalHistory(file, () => clock.now); await made.initialize(); return made; };
  return { file, clock, open, refusals: await open() };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 20));

describe("a refusal of Pooler", () => {
  it("keeps the numbers of the refusal text, with the step that opens before the reset", async () => {
    const f = await pool("claude", { config: steps });
    await f.add("stepped", closedWeek);
    const { text } = await f.send();
    const [stop] = f.report().stops;
    expect(stop).toMatchObject({ provider: "claude", code: "POOL_QUOTA_THRESHOLD", supplierCode: null, window: "week", used: 0.6, limit: 0.5, step: 1,
      readAt: NOW - MINUTE, opensAt: NOW + 2 * HOUR, from: NOW, to: NOW, refusals: 1 });
    expect(text).toContain("used 60%");
    expect(text).toContain("threshold 50%");
    expect(text).toContain(`Opens: ${new Date(stop!.opensAt!).toISOString()}`);
  });

  it("names the window of the account that opens first", async () => {
    const f = await pool("claude", { config: { fiveHourSwitchThreshold: 0.5 } });
    await f.add("later", { sevenDayUtilization: 1, sevenDayResetAt: NOW + 3 * DAY });
    await f.add("sooner", { fiveHourUtilization: 0.7, fiveHourResetAt: NOW + HOUR });
    await f.send();
    expect(f.report().stops).toMatchObject([{ window: "5h", used: 0.7, limit: 0.5, step: null, opensAt: NOW + HOUR }]);
  });

  it("records a spent provider quota, whose text has no share", async () => {
    const f = await pool("claude");
    await f.add("spent", { sevenDayUtilization: 1, sevenDayResetAt: NOW + 3 * DAY });
    expect((await f.send()).text).not.toContain("used 100%");
    expect(f.report().stops).toMatchObject([{ code: "POOL_QUOTA_EXHAUSTED", window: "week", used: 1, opensAt: NOW + 3 * DAY }]);
  });

  it("says nothing about a limit when the cause is another one", async () => {
    const f = await pool("claude");
    await f.add("off", {}, { enabled: false });
    await f.send();
    expect(f.report().stops).toMatchObject([{ code: "POOL_NO_ACCOUNTS", window: null, used: null, limit: null, opensAt: null }]);
  });

  it("tells chats, Autopilot, issued keys and plugins apart", async () => {
    const f = await pool("claude", { config: steps });
    await f.add("stepped", closedWeek, { autopilotAllowed: true });
    await f.send();
    await f.send({ thread: null, purpose: "autopilot" });
    await f.send({ thread: null, caller: "external_team" });
    await f.send({ thread: null, caller: pluginPrincipal("bb--fixture")! });
    const { providers, stops } = f.report();
    expect(providers).toEqual([{ provider: "claude", stops: 1, refusals: 4, chats: 1, refusalsBy: { chat: 1, autopilot: 1, key: 1, plugin: 1 } }]);
    expect(stops[0]!.callers.map(({ who, threadId, clientHash }) => [who, threadId, clientHash !== null])).toEqual(
      [["chat", CHAT, false], ["autopilot", null, true], ["key", null, true], ["plugin", null, true]]);
  });
});

describe("a limit of the provider", () => {
  it.each([["1308", "a new chat", "POOL_RATE_LIMITED"], ["1302", "a new chat", "POOL_RATE_LIMITED"], ["1308", "a chat with its own account", "PROVIDER_429"]])(
    "keeps the code %s for %s and passes the answer on unchanged", async (number, chat, code) => {
      const answers = async (recorded: boolean) => {
        const f = await pool("zai", { answer: limited(number), recorded }), account = await f.add("one");
        if (chat !== "a new chat") f.chosen.account = account.id;
        const answer = await f.send();
        return { f, answer: { ...answer, headers: answer.headers.filter(([name]) => name !== "x-bb-pool-request-id") } };
      };
      const plain = await answers(false), { f, answer } = await answers(true);
      expect(answer).toEqual(plain.answer);
      expect(answer.status).toBe(429);
      expect(plain.f.report().stops).toEqual([]);
      expect(f.report().stops).toMatchObject([{ provider: "zai", code, supplierCode: number, refusals: 1 }]);
    });

  it("separates stops with different codes", async () => {
    const codes = ["1308", "1302"], f = await pool("zai", { answer: () => limited(codes.shift()!)() });
    await f.add("one");
    await f.send();
    f.clock.now += 10 * MINUTE;
    await f.send();
    expect(f.report().stops.map(stop => stop.supplierCode)).toEqual(["1308", "1302"]);
  });

  it("finds a number wherever a provider puts it", () => {
    expect(["{\"error\":{\"code\":\"1308\"}}", "{\"code\":1302}", "{\"error\":{\"code\":\"rate_limit_exceeded\"}}", "{\"error\":null}", "null", "{\"error\":{\"co", ""].map(supplierCode))
      .toEqual(["1308", "1302", null, null, null, null, null]);
  });
});

describe("one stop", () => {
  it("counts a repeated refusal and keeps two chats apart", async () => {
    const f = await pool("claude", { config: steps });
    await f.add("stepped", closedWeek);
    await f.send();
    f.clock.now += MINUTE;
    await f.send();
    await f.send({ thread: OTHER_CHAT });
    const { providers, stops } = f.report();
    expect(providers).toMatchObject([{ stops: 1, refusals: 3, chats: 2 }]);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.callers.map(({ threadId, count }) => [threadId, count])).toEqual([[CHAT, 2], [OTHER_CHAT, 1]]);
  });

  it("ends with the first answered request, and the next refusal begins another", async () => {
    const f = await pool("claude", { config: steps });
    const account = await f.add("stepped", closedWeek);
    await f.send();
    await f.send({ thread: OTHER_CHAT });
    f.clock.now += 20 * MINUTE;
    f.quotas.put({ ...f.quotas.get(account.id), sevenDayUtilization: 0.1 });
    expect((await f.send()).status).toBe(200);
    expect(f.report().stops.map(stop => stop.callers.map(({ threadId, resumedAt }) => [threadId, resumedAt]))).toEqual([[[CHAT, NOW + 20 * MINUTE], [OTHER_CHAT, null]]]);
    f.clock.now += MINUTE;
    f.quotas.put({ ...f.quotas.get(account.id), sevenDayUtilization: 0.6 });
    await f.send();
    expect(f.report().stops.map(stop => [stop.from, stop.refusals])).toEqual([[NOW, 2], [NOW + 21 * MINUTE, 1]]);
  });

  it("does not go on for a chat that is refused again after the end", async () => {
    const { refusals, clock } = await history(), facts = { opensAt: NOW + DAY };
    const ask = vi.fn(async (): Promise<PoolProvider[]> => ["kimi"]);
    refusals.openProviders = ask;
    refusals.refused(caller(), "POOL_QUOTA_THRESHOLD", facts);
    refusals.refused(caller({ threadId: OTHER_CHAT }), "POOL_QUOTA_THRESHOLD", facts);
    clock.now += MINUTE;
    refusals.served(caller());
    refusals.refused(caller({ threadId: OTHER_CHAT }), "POOL_QUOTA_THRESHOLD", facts);
    await settled();
    expect(refusals.report().stops.map(stop => stop.callers.map(({ threadId, count }) => [threadId, count]))).toEqual([[[CHAT, 1], [OTHER_CHAT, 1]], [[OTHER_CHAT, 1]]]);
    expect(ask).toHaveBeenCalledTimes(2);
    clock.now += MINUTE;
    refusals.served(caller({ threadId: OTHER_CHAT }));
    expect(refusals.report().stops.flatMap(stop => stop.callers.map(({ resumedAt }) => resumedAt))).toEqual([NOW + MINUTE, NOW + 2 * MINUTE, NOW + 2 * MINUTE]);
  });

  it("is over when its opening time has passed, or after a quiet hour without one", async () => {
    const { refusals, clock } = await history();
    refusals.refused(caller(), "POOL_QUOTA_THRESHOLD", { opensAt: NOW + HOUR });
    refusals.refused(caller({ provider: "kimi" }), "POOL_ACCOUNT_HELD");
    clock.now += 59 * MINUTE;
    refusals.refused(caller(), "POOL_QUOTA_THRESHOLD", { opensAt: NOW + HOUR });
    clock.now += 7 * MINUTE;
    refusals.refused(caller(), "POOL_QUOTA_THRESHOLD", { opensAt: NOW + DAY });
    refusals.refused(caller({ provider: "kimi" }), "POOL_ACCOUNT_HELD");
    expect(refusals.report().stops.map(({ provider, refusals }) => [provider, refusals])).toEqual([["zai", 2], ["kimi", 1], ["zai", 1], ["kimi", 1]]);
  });

  it("waits for the model that a rule has closed, not for any other", async () => {
    const { refusals } = await history();
    refusals.refused(caller(), "POOL_MODEL_PINNED_UNAVAILABLE");
    refusals.served(caller({ model: "glm-4.7" }));
    expect(refusals.report().stops[0]!.callers[0]!.resumedAt).toBeNull();
    refusals.served(caller());
    expect(refusals.report().stops[0]!.callers[0]!.resumedAt).toBe(NOW);
  });

  it("asks once which other providers were open, and never counts the refused one", async () => {
    const { refusals } = await history();
    const ask = vi.fn(async (): Promise<PoolProvider[]> => ["zai", "opencode-go", "kimi"]);
    refusals.openProviders = ask;
    for (let index = 0; index < 5; index++) refusals.refused(caller(), "POOL_QUOTA_THRESHOLD", { opensAt: NOW + HOUR });
    refusals.refused(caller({ threadId: OTHER_CHAT }), "POOL_QUOTA_THRESHOLD", { opensAt: NOW + HOUR });
    expect(ask).not.toHaveBeenCalled();
    await settled();
    expect(ask.mock.calls).toEqual([[PROJECT]]);
    expect(refusals.report().stops[0]!.callers.map(({ open }) => open)).toEqual([["opencode-go", "kimi"], ["opencode-go", "kimi"]]);
    refusals.refused(caller({ projectId: "proj_fixture2", threadId: "thr_fixture3" }), "POOL_QUOTA_THRESHOLD", { opensAt: NOW + HOUR });
    await settled();
    expect(ask.mock.calls).toEqual([[PROJECT], ["proj_fixture2"]]);
  });
});

describe("the file", () => {
  it("is private, survives a restart and goes on with the same stop", async () => {
    const { refusals, open, file } = await history();
    refusals.refused(caller(), "POOL_QUOTA_THRESHOLD", { opensAt: NOW + HOUR });
    await refusals.close();
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    const again = await open();
    again.refused(caller({ threadId: OTHER_CHAT }), "POOL_QUOTA_THRESHOLD", { opensAt: NOW + HOUR });
    again.served(caller());
    expect(again.report()).toMatchObject({ recordedSince: NOW, failuresSinceStart: 0, stops: [{ refusals: 2, callers: [{ resumedAt: NOW }, { resumedAt: null }] }] });
  });

  it("drops rows after thirty days, and the oldest when it is full", async () => {
    const { refusals, clock } = await history();
    refusals.refused(caller(), "POOL_ACCOUNT_HELD");
    clock.now += REFUSALS_TTL_MS;
    expect(refusals.report().stops).toHaveLength(1);
    clock.now++;
    expect(refusals.report().stops).toEqual([]);
    for (let index = 0; index <= REFUSALS_MAX_ROWS; index++) refusals.refused(caller({ threadId: `thr_row${1000 + index}` }), "POOL_ACCOUNT_HELD", {}, clock.now + index);
    const report = refusals.report();
    expect(report).toMatchObject({ evictedRows: 256, providers: [{ chats: REFUSALS_MAX_ROWS - 255 }], omittedRows: REFUSALS_MAX_ROWS - 255 - 1000 });
    expect(report.stops[0]!.callers.at(-1)!.threadId).toBe(`thr_row${1000 + REFUSALS_MAX_ROWS}`);
  });

  /** Counts how often the record looks at a row, in the whole history and among the rows of one caller. */
  function looks(refusals: RefusalHistory) {
    const seen = { history: 0, most: 0, now: 0 };
    class Counted extends Set<RefusalRow> {
      override add(row: RefusalRow) {
        const { stop } = row;
        Object.defineProperty(row, "stop", { enumerable: true, get: () => { seen.now++; return stop; } });
        return super.add(row);
      }
      override *[Symbol.iterator](): ReturnType<Set<RefusalRow>["values"]> { for (const row of super.values()) { seen.history++; yield row; } return undefined; }
    }
    Object.assign(refusals, { rows: new Counted() });
    return { seen, refuse: (...args: Parameters<RefusalHistory["refused"]>) => { seen.now = 0; refusals.refused(...args); seen.most = Math.max(seen.most, seen.now); } };
  }

  it("gives one caller 32 rows, whatever models it makes up, and looks at no others", async () => {
    const { refusals } = await history(), { seen, refuse } = looks(refusals), key = caller({ who: "key", threadId: null, clientHash: "a".repeat(24) });
    refuse(caller(), "POOL_ACCOUNT_HELD");
    for (let number = 1; number <= 10_000; number++) refuse({ ...key, model: `glm-${number}` }, "POOL_MODEL_NOT_OPEN", {}, NOW + number);
    expect(seen.history).toBe(0);
    expect(seen.most).toBeLessThanOrEqual(2 * 32);
    const { providers, stops, evictedRows, failuresSinceStart } = refusals.report();
    expect([evictedRows, failuresSinceStart]).toEqual([0, 0]);
    expect(providers[0]!.refusalsBy).toEqual({ chat: 1, autopilot: 0, key: 10_000, plugin: 0 });
    const rows = stops.find(stop => stop.code === "POOL_MODEL_NOT_OPEN")!.callers;
    expect(rows).toHaveLength(32);
    expect(rows.at(-1)).toMatchObject({ model: null, count: 10_000 - 31 });
  });

  it("gives up the oldest rows of a caller that is never answered over many stops", async () => {
    const { refusals, clock } = await history();
    for (let number = 1; number <= 40; number++, clock.now += 2 * HOUR) refusals.refused(caller(), "POOL_ACCOUNT_HELD");
    expect(refusals.report()).toMatchObject({ evictedRows: 8, providers: [{ stops: 32, refusals: 32 }] });
  });

  it("looks at the whole history only when it is full", async () => {
    const { refusals } = await history(), { seen, refuse } = looks(refusals), count = 10_000;
    for (let number = 1; number <= count; number++) refuse(caller({ threadId: `thr_row${10_000 + number}` }), "POOL_ACCOUNT_HELD", {}, NOW + number);
    expect(seen.history / count).toBeLessThan(16);
    expect(seen.most).toBeLessThanOrEqual(2 * 32);
  });

  it.each(["{", "{\"schema\":\"other\"}", "[]"])("starts empty from a damaged file (%s)", async text => {
    const { open, file } = await history();
    await fs.writeFile(file, text);
    const refusals = await open();
    expect(refusals.report()).toMatchObject({ failuresSinceStart: 1, stops: [] });
    refusals.refused(caller(), "POOL_ACCOUNT_HELD");
    await refusals.close();
    expect((await open()).report()).toMatchObject({ failuresSinceStart: 0, stops: [{ refusals: 1 }] });
  });

  it("is not touched while requests are served", async () => {
    const f = await pool("claude", { config: steps });
    await f.add("stepped", closedWeek);
    const written = [vi.spyOn(fs, "writeFile"), vi.spyOn(fs, "rename"), vi.spyOn(fs, "readFile")];
    await f.send();
    await f.send({ thread: OTHER_CHAT });
    expect(written.flatMap(spy => spy.mock.calls.filter(([name]) => String(name).includes("refusals")))).toEqual([]);
    await expect(fs.stat(f.file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("holds nothing of a request, an answer or an account", async () => {
    const mark = "synthetic-private-mark";
    const own = await pool("claude", { config: steps }), theirs = await pool("zai", { answer: limited("1308", mark) });
    await own.add(mark, closedWeek);
    await theirs.add(mark);
    for (const f of [own, theirs]) {
      await f.send({ text: mark, headers: { "x-note": mark, "user-agent": mark, cookie: mark } });
      // By then the pause of the first refusal is over.
      f.clock.now += 10 * MINUTE;
      await f.send({ thread: null, caller: `external_${mark}`, model: mark });
      await f.journal.refusals.flush();
      const text = await fs.readFile(f.file, "utf8");
      expect(JSON.parse(text).rows.length).toBeGreaterThan(0);
      expect(text).not.toMatch(/synthetic|private|person@|example\.com/);
    }
  });
});

it("does not let a failing record change an answer", async () => {
  const plain = await pool("claude", { config: steps, recorded: false }), f = await pool("claude", { config: steps });
  for (const each of [plain, f]) await each.add("stepped", closedWeek);
  const expected = await plain.send();
  vi.spyOn(f.journal.refusals as unknown as { add: () => void }, "add").mockImplementation(() => { throw Error("synthetic failure"); });
  f.journal.refusals.openProviders = async () => { throw Error("synthetic failure"); };
  expect(await f.send()).toEqual(expected);
  vi.restoreAllMocks();
  expect(await f.send()).toEqual(expected);
  await settled();
  expect(f.report()).toMatchObject({ failuresSinceStart: 2, stops: [{ callers: [{ open: null }] }] });
});

describe("bb pool refusals", () => {
  function command(report: (options: { from: number; provider?: PoolProvider }) => RefusalReport) {
    let run!: (argv: string[], context: object) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
    const empty = {} as never;
    const bb = { cli: { register: (made: { run: typeof run }) => { run = made.run; } } } as never, unused = undefined;
    registerPoolCli(bb, empty, empty, empty, empty, unused, unused, unused, unused, unused, unused, unused, unused, unused, unused, unused, unused, unused, unused, unused, report);
    return (...argv: string[]) => run(["refusals", ...argv], {});
  }

  it("shows the numbers of the refusal, who waited and what else was open", async () => {
    const { refusals, clock } = await history();
    refusals.openProviders = async () => ["opencode-go"];
    const facts = { window: "week" as const, used: 0.5, limit: 0.5, step: 1, readAt: NOW, opensAt: NOW + 2 * HOUR };
    refusals.refused(caller(), "POOL_QUOTA_THRESHOLD", facts);
    refusals.refused(caller({ threadId: OTHER_CHAT, model: null }), "POOL_QUOTA_THRESHOLD", facts);
    await settled();
    clock.now += 90 * MINUTE;
    refusals.served(caller());
    refusals.refused(caller({ provider: "kimi", who: "autopilot", threadId: null, clientHash: "a".repeat(24), model: null }), "PROVIDER_429", { supplierCode: "1302" });
    vi.spyOn(Date, "now").mockReturnValue(clock.now);
    const run = command(options => refusals.report(options));
    expect((await run()).stdout).toBe(`Stops open between 2025-12-22 11:30 and 2026-01-05 11:30 UTC; each is counted whole, from its beginning
kimi: 1 stop, 1 refusal (autopilot 1), 0 chats
zai: 1 stop, 2 refusals (chat 2), 2 chats

1. zai, 2026-01-05 10:00 - 2026-01-05 11:30
   POOL_QUOTA_THRESHOLD · week: used 50%, threshold 50% (step 1) · opens 2026-01-05 12:00
   2 refusals · glm-5.2: 1, other model: 1 · longest wait 1 h 30 min, not answered again: 1
   Other providers open then: opencode-go
   thr_fixture1, thr_fixture2

2. kimi, 2026-01-05 11:30 - 2026-01-05 11:30
   PROVIDER_429 1302 · opening time unknown
   1 refusal · other model: 1 · not answered again: 1
   Other providers open then: not checked
   autopilot

Recorded since 2026-01-05 10:00.
`);
    expect((await run("--provider", "kimi")).stdout).not.toContain("zai");
    expect(JSON.parse((await run("--json", "--days", "1")).stdout!)).toMatchObject({ from: clock.now - DAY, stops: [{ provider: "zai" }, { provider: "kimi" }] });
  });

  it("counts a stop that began before the period whole, and says so", async () => {
    const { refusals, clock } = await history(), facts = { opensAt: NOW + 3 * DAY };
    refusals.refused(caller(), "POOL_QUOTA_THRESHOLD", facts);
    clock.now += 25 * HOUR;
    refusals.refused(caller(), "POOL_QUOTA_THRESHOLD", facts);
    vi.spyOn(Date, "now").mockReturnValue(clock.now);
    const { stdout } = await command(options => refusals.report(options))("--days", "1");
    expect(stdout).toContain("Stops open between 2026-01-05 11:00 and 2026-01-06 11:00 UTC; each is counted whole, from its beginning\nzai: 1 stop, 2 refusals");
    expect(stdout).toContain("1. zai, 2026-01-05 10:00 - 2026-01-06 11:00");
    expect(refusals.report()).toMatchObject({ counts: "whole-stop" });
  });

  it("keeps a stop that the period only saw end, and leaves out one that ended before", async () => {
    const { refusals, clock } = await history(), facts = { opensAt: NOW + 3 * DAY };
    refusals.refused(caller(), "POOL_QUOTA_THRESHOLD", facts);
    refusals.refused(caller({ provider: "kimi" }), "POOL_QUOTA_THRESHOLD", facts);
    clock.now += HOUR;
    refusals.served(caller({ provider: "kimi" }));
    clock.now += 2 * DAY;
    refusals.served(caller());
    const { providers, stops } = refusals.report({ from: clock.now - DAY });
    expect(providers.map(({ provider, refusals }) => [provider, refusals])).toEqual([["zai", 1]]);
    expect(stops).toMatchObject([{ from: NOW, to: clock.now }]);
  });

  it("refuses wrong options and says when nothing was refused", async () => {
    const { refusals } = await history();
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const run = command(options => refusals.report(options));
    expect((await run()).stdout).toContain("None.");
    for (const argv of [["--days", "31"], ["--days", "0"], ["--provider", "nobody"], ["--other"]]) expect((await run(...argv)).exitCode).not.toBe(0);
  });
});
