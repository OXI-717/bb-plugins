import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, directory, poolFixture } from "./client-policy-test-fixture.js";
import { clientHash } from "./client-scope.js";
import { accountDay, CodexUsageHistory, DAY_KEYS, MAX_VARIANTS } from "./codex-usage-history.js";
import { codexLabels, codexTokens, codexVersion, requestKind } from "./codex-usage.js";
import { newTrace, type Observation } from "./request-journal.js";

afterEach(cleanup);

const hour = 3_600_000;
const start = 1_900_000_800_000 - 1_900_000_800_000 % hour;
const account = "11111111-1111-4111-8111-111111111111", other = "22222222-2222-4222-8222-222222222222";
const labels = { model: "gpt-6-sol", effort: "high", tier: null };
const tokens = { input: 1_000, cached: 900, output: 50, reasoning: 20 };

async function history() {
  let now = start;
  const file = path.join(await directory(), "codex-usage.json");
  const open = async () => { const usage = new CodexUsageHistory(file, () => now); await usage.initialize(); return usage; };
  const event = (more: Partial<Observation> = {}, client = "external_team"): Observation => ({
    ...newTrace("codex", client, "proj_fixture", "thr_fixture", "gpt-6-sol", "other", null, { kind: "responses", version: "0.177.4" }),
    at: now, attempt: 1, event: "stream-end", accountId: account, status: 200, durationMs: 1, inFlight: 0, accountInFlight: 0, retryAfterMs: null,
    retryAfterSupplied: null, quotaEvidence: null, holdSource: null, heldUntil: null, outcome: "complete", failover: null, errorClass: null,
    codexUsage: { ...labels, tokens }, ...more });
  return { file, open, event, usage: await open(), setNow: (value: number) => { now = value; } };
}

describe("what is read from a request and an answer", () => {
  it("takes token counts and never invents a cache count", () => {
    const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 1 } };
    expect(codexTokens(usage)).toEqual({ input: 10, cached: 4, output: 3, reasoning: 1 });
    expect(codexTokens({ ...usage, input_tokens_details: { cached_tokens: 0 } })).toMatchObject({ cached: 0 });
    for (const bad of [null, undefined, "text", [], {}, { ...usage, input_tokens_details: undefined }, { ...usage, input_tokens_details: {} },
      { ...usage, input_tokens_details: { cached_tokens: 11 } }, { ...usage, input_tokens: -1 }, { ...usage, output_tokens: 1.5 },
      { ...usage, input_tokens: 1e12 }]) expect(codexTokens(bad)).toBeNull();
  });

  it("keeps short names only", () => {
    expect(codexLabels({ model: "gpt-6-sol", reasoning: { effort: "high" }, service_tier: "priority" })).toEqual({ model: "gpt-6-sol", effort: "high", tier: "priority" });
    for (const bad of ["a".repeat(49), "two words", "https://leak.example", "Name@example.com", 7, {}, null])
      expect(codexLabels({ model: bad, reasoning: { effort: bad }, service_tier: bad })).toEqual({ model: null, effort: null, tier: null });
    expect(codexLabels(null)).toEqual({ model: null, effort: null, tier: null });
  });

  it("reads the version of Codex and of nothing else", () => {
    const version = (agent: string, originator?: string) => codexVersion(new Headers({ "user-agent": agent, ...(originator ? { originator } : {}) }));
    expect(version("codex_cli_rs/0.177.4 (Fixture OS)")).toBe("0.177.4");
    expect(version("Fixture Desktop/1.2.3 (Fixture OS)", "Fixture Desktop")).toBe("1.2.3");
    expect(version("curl/8.1.2")).toBeNull();
    expect(version(`codex_cli_rs/0.177.4 ${"a".repeat(600)}`)).toBeNull();
    expect(codexVersion(new Headers())).toBeNull();
  });

  it("tells a read of the model list from a request to a model", () => {
    expect(requestKind("codex", "POST", "/v1/responses")).toBe("responses");
    expect(requestKind("codex", "POST", "/v1/responses/compact")).toBe("compact");
    expect(requestKind("codex", "GET", "/v1/models")).toBe("models");
    expect(requestKind("codex", "GET", "/v1/other")).toBe("other");
    expect(requestKind("claude", "GET", "/v1/models")).toBe("models");
    expect(requestKind("claude", "POST", "/v1/messages")).toBeUndefined();
  });
});

describe("hourly token counts", () => {
  it("adds up answers by key and account and keeps no names of sessions or threads", async () => {
    const f = await history();
    f.usage.record(f.event());
    f.usage.record(f.event({ codexUsage: { ...labels, tokens: { ...tokens, input: 3_000, cached: 100 } } }));
    f.usage.record(f.event({ codexUsage: { ...labels, tokens: null } }));
    f.usage.record(f.event({ accountId: other }, "host_fixture"));
    const { rows, day } = f.usage.snapshot(0, 100);
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.accountId === account)).toEqual({ hour: start, accountId: account, clientHash: clientHash("external_team"), kind: "responses",
      ...labels, version: "0.177.4", overflow: false, responses: 3, withUsage: 2, withoutUsage: 1, inputTokens: 4_000, cachedTokens: 1_000, outputTokens: 100, reasoningTokens: 40 });
    expect(day.clients.find(row => row.clientHash === clientHash("external_team"))).toMatchObject({ cachedShare: 0.25, averageInputTokens: 2_000 });
    expect(JSON.stringify(rows)).not.toMatch(/external_team|host_fixture|proj_|thr_/);
  });

  it("does not count failures and other events as answers", async () => {
    const f = await history();
    for (const more of [{ status: 429 }, { status: null }, { accountId: null }, { event: "attempt" }, { event: "upstream" }, { provider: "claude" }, { at: start + 1 }])
      f.usage.record(f.event(more as Partial<Observation>));
    expect(f.usage.snapshot(0, 100).rows).toEqual([]);
  });

  it("reports an answer without counts as not measured", async () => {
    const f = await history();
    f.usage.record(f.event({ codexUsage: { ...labels, tokens: null } }));
    expect(f.usage.day().accounts).toEqual([expect.objectContaining({ responses: 1, withUsage: 0, withoutUsage: 1, cachedShare: null, averageInputTokens: null })]);
    f.usage.record(f.event({ codexUsage: { ...labels, tokens: { ...tokens, cached: 0 } } }));
    expect(f.usage.day().accounts[0]).toMatchObject({ cachedShare: 0, averageInputTokens: 1_000 });
  });

  it("counts reads of the model list apart from answers", async () => {
    const f = await history();
    f.usage.record(f.event({ requestKind: "models", codexUsage: undefined }));
    f.usage.record(f.event({ requestKind: "compact" }));
    expect(f.usage.day().accounts).toEqual([expect.objectContaining({ catalogReads: 1, responses: 1, withUsage: 1, withoutUsage: 0 })]);
  });

  it("gives one key a limited number of rows however many names it invents", async () => {
    const f = await history();
    for (let i = 0; i < MAX_VARIANTS + 50; i++) f.usage.record(f.event({ codexUsage: { ...labels, model: `invented-${i}`, tokens } }));
    f.usage.record(f.event({}, "external_quiet"));
    const { rows } = f.usage.snapshot(0, 200);
    const noisy = rows.filter(row => row.clientHash === clientHash("external_team"));
    expect(noisy).toHaveLength(MAX_VARIANTS + 1);
    expect(noisy.filter(row => row.overflow)).toEqual([expect.objectContaining({ model: null, effort: null, tier: null, version: null, responses: 50 })]);
    expect(rows.find(row => row.clientHash === clientHash("external_quiet"))).toMatchObject({ model: "gpt-6-sol", overflow: false });
    expect(f.usage.day().accounts[0]).toMatchObject({ responses: MAX_VARIANTS + 51 });
  });

  it("survives a restart with the same limits and forgets after fourteen days", async () => {
    const f = await history();
    for (let i = 0; i < MAX_VARIANTS; i++) f.usage.record(f.event({ codexUsage: { ...labels, model: `invented-${i}`, tokens } }));
    await f.usage.close();
    const again = await f.open();
    expect(again.snapshot(0, 200).rows).toEqual(f.usage.snapshot(0, 200).rows);
    again.record(f.event({ codexUsage: { ...labels, model: "one-more", tokens } }));
    expect(again.snapshot(0, 200).rows.filter(row => row.overflow)).toHaveLength(1);
    expect((await fs.stat(f.file)).mode & 0o777).toBe(0o600);
    f.setNow(start + 23 * hour);
    expect(again.day().accounts).toHaveLength(1);
    f.setNow(start + 24 * hour);
    expect(again.day().accounts).toEqual([]);
    expect(again.snapshot(0, 200).totalRows).toBe(MAX_VARIANTS + 1);
    f.setNow(start + 14 * 24 * hour);
    expect(again.snapshot(0, 200).totalRows).toBe(0);
  });

  it("starts again from a file it cannot read and says so", async () => {
    const f = await history();
    await fs.writeFile(f.file, "{");
    const usage = await f.open();
    expect(usage.snapshot(0, 100)).toMatchObject({ storageFailuresSinceStart: 1, rows: [] });
    usage.record(f.event());
    await usage.close();
    expect((await f.open()).snapshot(0, 100)).toMatchObject({ storageFailuresSinceStart: 0, totalRows: 1 });
  });
});

it("names the largest keys of an account first and counts the rest", async () => {
  const f = await history();
  const names = Array.from({ length: DAY_KEYS + 2 }, (_, i) => `external_key${i}`);
  names.forEach((name, i) => f.usage.record(f.event({ codexUsage: { ...labels, tokens: { ...tokens, input: 1_000 + i } } }, name)));
  f.usage.record(f.event({}, "host_one"));
  f.usage.record(f.event({}, "host_two"));
  f.usage.record(f.event({}, "external_revoked"));
  const day = accountDay(f.usage.day(), account, ["host_one", "host_two", ...names]);
  expect(day.total.responses).toBe(DAY_KEYS + 5);
  expect(day.bb).toEqual({ responses: 2, withUsage: 2, cachedShare: 0.9, averageInputTokens: 1_000 });
  expect(day.keys).toHaveLength(DAY_KEYS);
  expect(day.keys[0]!.name).toBe(`key${DAY_KEYS + 1}`);
  expect(day.moreKeys).toBe(2);
  expect(accountDay(f.usage.day(), other, names)).toEqual({ total: { responses: 0, withUsage: 0, cachedShare: null, averageInputTokens: null }, bb: null, keys: [], moreKeys: 0 });
});

it("counts BB and a team key alike and passes every answer on unchanged", async () => {
  const f = await poolFixture({ journaled: true });
  const team = await f.client("team", f.first);
  const usage = { input_tokens: 1_000, input_tokens_details: { cached_tokens: 750 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 2 },
    attribution: Array.from({ length: 2_000 }, (_, i) => ({ item: i })) };
  const frame = (type: string, more: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
  const stream = (response: object) => frame("response.created", { response: { id: "resp_1" } }) + frame("response.output_text.delta", { delta: "private text" }) +
    frame("response.completed", { response: { id: "resp_1", status: "completed", output: [], ...response } });
  const sse = (text: string) => async () => new Response(text, { headers: { "content-type": "text/event-stream" } });
  const compacted = JSON.stringify({ id: "resp_2", output: [], usage });
  const body = { model: "gpt-5.3-codex", store: false, stream: true, reasoning: { effort: "high" } };

  f.answer.mockImplementation(sse(stream({ usage })));
  expect((await f.send(f.owner, { body })).text).toBe(stream({ usage }));
  expect((await f.send(team, { body })).text).toBe(stream({ usage }));
  f.answer.mockImplementation(sse(stream({})));
  expect((await f.send(team, { body })).text).toBe(stream({}));
  f.answer.mockImplementation(async () => new Response(compacted, { headers: { "content-type": "application/json" } }));
  expect((await f.send(team, { body, url: "/v1/responses/compact" })).text).toBe(compacted);
  expect((await f.models(team)).status).toBe(200);
  await new Promise(resolve => setImmediate(resolve));

  const { rows, clients } = await f.hub.codexUsage() as Exclude<Awaited<ReturnType<typeof f.hub.codexUsage>>, { unavailable: true }>;
  const of = (id: string, kind: string) => rows.find(row => row.clientHash === clientHash(id) && row.kind === kind);
  const counted = { model: "gpt-5.3-codex", effort: "high", inputTokens: 1_000, cachedTokens: 750, outputTokens: 5, reasoningTokens: 2 };
  expect(of("fixture-host", "responses")).toMatchObject({ ...counted, withUsage: 1, withoutUsage: 0 });
  expect(of("external_team", "responses")).toMatchObject({ ...counted, withUsage: 1, withoutUsage: 1 });
  expect(of("external_team", "compact")).toMatchObject({ ...counted, withUsage: 1 });
  expect(clients).toEqual(expect.arrayContaining([{ clientHash: clientHash("external_team"), hostId: "external_team" }]));
  expect((await f.status(f.first)).codexDay).toEqual({ total: { responses: 4, withUsage: 3, cachedShare: 0.75, averageInputTokens: 1_000 },
    bb: { responses: 1, withUsage: 1, cachedShare: 0.75, averageInputTokens: 1_000 },
    keys: [{ name: "team", responses: 3, withUsage: 2, cachedShare: 0.75, averageInputTokens: 1_000 }], moreKeys: 0 });
  // The model list was read, and the attempts still are the four requests to a model.
  expect(f.journal.historySnapshot().rows.reduce((sum, row) => sum + row.attempts, 0)).toBe(4);
  expect(JSON.stringify([rows, f.journal.snapshot().rows])).not.toMatch(/private text|resp_1|fixture-session/);
});
