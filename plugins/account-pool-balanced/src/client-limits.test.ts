import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, openBody, poolFixture } from "./client-policy-test-fixture.js";
import { GuardRequiredError } from "./network-errors.js";

afterEach(cleanup);
const HOUR = 3_600_000;
const MINUTE = 60_000;
type Pool = Awaited<ReturnType<typeof poolFixture>>;
const reserve = { status: 429, code: "POOL_CLIENT_QUOTA_RESERVE" };
/** One account, so the owner and every client share it. */
async function shared() {
  const f = await poolFixture();
  await f.accounts.setEnabled(f.second.id, false);
  return f;
}

it("runs no more requests at once than allowed and keeps a slot until the body ends", async () => {
  const f = await shared();
  const token = await f.client("team", f.first), other = await f.client("other", f.first);
  await f.limit({ maxConcurrentRequests: 2 });
  const bodies = [openBody(), openBody()];
  for (const body of bodies) f.answer.mockResolvedValueOnce(body.response);
  const running = [await f.post(token), await f.post(token)];
  const refused = await f.send(token);
  expect(refused).toMatchObject({ status: 429, code: "POOL_CLIENT_CONCURRENCY_LIMIT" });
  expect(JSON.parse(refused.text).error.message).toBe("[POOL_CLIENT_CONCURRENCY_LIMIT] Client concurrency limit reached.");
  expect(refused.headers.has("retry-after")).toBe(false);
  expect(f.served).toHaveLength(2);
  expect((await f.limits()).usage).toEqual({ activeRequests: 2, requestsLast5h: 2, requestsLast24h: 2 });
  // The model list and the account screen of this client keep working, and nobody else notices.
  expect((await f.models(token)).status).toBe(200);
  expect(JSON.parse((await f.subscription(token)).text).providers).toEqual([{ id: "codex", available: true, models: ["first-model"] }]);
  for (const key of [other, f.owner]) expect((await f.send(key)).status).toBe(200);

  bodies[0]!.end();
  await running[0]!.text();
  expect((await f.send(token)).status).toBe(200);
  await running[1]!.body!.cancel();
  expect((await f.limits()).usage).toEqual({ activeRequests: 0, requestsLast5h: 3, requestsLast24h: 3 });
  expect(f.reasons()).toEqual(["concurrency"]);
});

it.each([
  ["a provider error", 500, 1, async (f: Pool, token: string) => {
    f.answer.mockResolvedValueOnce(Response.json({}, { status: 500 }));
    return (await f.send(token)).status;
  }],
  ["a network failure", 502, 1, async (f: Pool, token: string) => {
    f.answer.mockRejectedValueOnce(Error("Fixture network failure"));
    return (await f.send(token)).status;
  }],
  ["a stream that breaks off", 200, 1, async (f: Pool, token: string) => {
    const body = openBody();
    f.answer.mockResolvedValueOnce(body.response);
    const response = await f.post(token);
    body.fail();
    await response.text().catch(() => undefined);
    return response.status;
  }],
  ["a client that leaves before the answer", 499, 1, async (f: Pool, token: string) => {
    const leaving = new AbortController();
    f.answer.mockImplementationOnce(init => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      leaving.abort();
    }));
    return (await f.send(token, { signal: leaving.signal })).status;
  }],
  // Nothing was sent here, so nothing is counted.
  ["a refusal by the network guard", 503, 0, async (f: Pool, token: string) => {
    f.onGuard(async () => { throw new GuardRequiredError("codex"); });
    const { status } = await f.send(token);
    f.onGuard(async () => {});
    return status;
  }],
] as const)("frees the slot after %s", async (_name, status, counted, fail) => {
  const f = await shared();
  const token = await f.client("team", f.first);
  await f.limit({ maxConcurrentRequests: 1 });
  expect(await fail(f, token)).toBe(status);
  await expect.poll(async () => (await f.limits()).usage).toEqual({ activeRequests: 0, requestsLast5h: counted, requestsLast24h: counted });
  expect((await f.send(token)).status).toBe(200);
});

it("counts requests over five and twenty-four hours, also across a restart, and says when the next one fits", async () => {
  const f = await shared();
  const token = await f.client("team", f.first);
  await f.limit({ maxRequestsPer5h: 2, maxRequestsPer24h: 3 });
  expect((await f.send(token)).status).toBe(200);
  f.advance(HOUR);
  expect((await f.send(token)).status).toBe(200);
  await f.restart();
  const refused = await f.send(token);
  expect(refused).toMatchObject({ status: 429, code: "POOL_CLIENT_REQUEST_LIMIT" });
  expect(JSON.parse(refused.text).error.message).toBe("[POOL_CLIENT_REQUEST_LIMIT] Client request limit reached.");
  // The first request leaves the window in four hours. Its last second still counts in full.
  expect(refused.headers.get("retry-after")).toBe(String(4 * 3_600 + 1));
  expect((await f.models(token)).status).toBe(200);
  expect((await f.subscription(token)).status).toBe(200);
  f.advance(4 * HOUR);
  expect((await f.send(token)).status).toBe(429);
  f.advance(1_000);
  expect((await f.send(token)).status).toBe(200);
  f.advance(HOUR);
  // Five hours would allow another one now, the day does not: its first request is six hours old.
  const day = await f.send(token);
  expect([day.status, day.headers.get("retry-after")]).toEqual([429, String(18 * 3_600)]);
  expect(f.served).toHaveLength(3);
  expect((await f.limits()).usage).toEqual({ activeRequests: 0, requestsLast5h: 1, requestsLast24h: 3 });
  expect(f.reasons()).toEqual(["window_5h", "window_5h", "window_24h"]);
  f.advance(18 * HOUR);
  expect((await f.send(token)).status).toBe(200);
});

it("does not let simultaneous requests pass a limit together", async () => {
  const f = await shared();
  const token = await f.client("team", f.first), other = await f.client("other", f.first);
  await f.limit({ maxRequestsPer5h: 2 });
  await f.limit({ maxConcurrentRequests: 1 }, "other");
  const statuses = async (key: string) => (await Promise.all(Array.from({ length: 6 }, () => f.send(key)))).map(({ status }) => status).sort();
  expect(await statuses(token)).toEqual([200, 200, 429, 429, 429, 429]);
  expect(await statuses(other)).toEqual([200, 429, 429, 429, 429, 429]);
  expect(f.served).toHaveLength(3);
});

it.each([
  ["minAccountRemaining5hPercent", "account_reserve_5h", (f: Pool, used: number) => f.quota(f.first, used, 5)],
  ["minAccountRemainingWeeklyPercent", "account_reserve_weekly", (f: Pool, used: number) => f.quota(f.first, 5, used)],
] as const)("stops the key alone when the account has less left than %s", async (name, reason, quota) => {
  const f = await shared();
  const token = await f.client("team", f.first), other = await f.client("other", f.first);
  await f.limit({ [name]: 30 });
  quota(f, 70);
  expect((await f.send(token)).status).toBe(200);
  quota(f, 71);
  const refused = await f.send(token);
  expect(refused).toMatchObject(reserve);
  // This is the whole answer: no account, owner, share of the quota or reset time.
  expect(JSON.parse(refused.text)).toEqual({ error: { type: "rate_limit_error", code: "POOL_CLIENT_QUOTA_RESERVE",
    message: "[POOL_CLIENT_QUOTA_RESERVE] Client account quota reserve reached." } });
  expect([...refused.headers.keys()].sort()).toEqual(["content-type", "x-bb-pool-error"]);
  expect(f.onClientLimit.mock.calls).toEqual([[{ hostId: "external_team", provider: "codex", reason }]]);
  expect((await f.limits()).usage).toMatchObject({ activeRequests: 0, requestsLast5h: 1 });
  // The owner's own work and other clients still use the account, and this client still sees its models.
  for (const key of [f.owner, other]) expect((await f.send(key)).status).toBe(200);
  expect(f.served).toEqual(["first", "first", "first"]);
  expect((await f.models(token)).status).toBe(200);
  expect(JSON.parse((await f.subscription(token)).text).providers[0]).toMatchObject({ available: true });
  await f.limit({ [name]: null });
  expect((await f.send(token)).status).toBe(200);
});

it("needs a current quota reading and refuses without one", async () => {
  const f = await shared();
  const token = await f.client("team", f.first);
  await f.limit({ minAccountRemaining5hPercent: 30 });
  expect(await f.send(token)).toMatchObject(reserve);
  f.quota(f.first, 10);
  expect((await f.send(token)).status).toBe(200);
  f.advance(10 * MINUTE);
  expect((await f.send(token)).status).toBe(200);
  f.advance(1);
  expect(await f.send(token)).toMatchObject(reserve);
  expect(f.reasons()).toEqual(["account_quota_unavailable", "account_quota_unavailable"]);
  expect((await f.send(f.owner)).status).toBe(200);
  expect(f.served).toHaveLength(3);
});

it("keeps the reserve for a key that may pass the pool's own quota thresholds", async () => {
  const f = await shared();
  const token = await f.client("team", f.first);
  f.quota(f.first, 98);
  expect((await f.send(f.owner)).code).toBe("POOL_QUOTA_THRESHOLD");
  expect((await f.send(token)).status).toBe(200);
  await f.limit({ minAccountRemaining5hPercent: 5 });
  expect(await f.send(token)).toMatchObject(reserve);
  await f.limit({ minAccountRemaining5hPercent: 2 });
  expect((await f.send(token)).status).toBe(200);
});

it("learns how much is left from the answers to anyone's requests", async () => {
  const f = await shared();
  const token = await f.client("team", f.first);
  await f.limit({ minAccountRemaining5hPercent: 30 });
  const answer = (headers: Record<string, string>) => f.answer.mockResolvedValueOnce(Response.json({}, { headers }));
  const window = { "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-after-seconds": "3600" };
  answer({ ...window, "x-codex-primary-used-percent": "40" });
  expect((await f.send(f.owner)).status).toBe(200);
  answer({ ...window, "x-codex-primary-used-percent": "75" });
  expect((await f.send(token)).status).toBe(200);
  expect(await f.send(token)).toMatchObject(reserve);
  // An incomplete answer does not take away what the last quota check proved.
  f.advance(1);
  f.quota(f.first, 10);
  answer({ "x-codex-primary-used-percent": "12" });
  expect((await f.send(f.owner)).status).toBe(200);
  expect((await f.send(token)).status).toBe(200);
});

it("moves a conversation to an account that has enough left", async () => {
  const f = await poolFixture();
  const token = await f.client("team", f.first, f.second);
  await f.limit({ minAccountRemaining5hPercent: 30 });
  // The log names the account without a reading before the one that is low: only the former needs a look.
  f.quota(f.first, 75);
  expect(await f.send(token)).toMatchObject(reserve);
  expect(f.reasons()).toEqual(["account_quota_unavailable"]);
  for (const account of [f.first, f.second]) f.quota(account, 10);
  expect((await f.send(token)).status).toBe(200);
  const [home, spare] = f.served[0] === "first" ? [f.first, f.second] : [f.second, f.first];
  f.quota(home, 75);
  expect((await f.send(token)).status).toBe(200);
  // It stays there when the first account has recovered.
  f.quota(home, 10);
  expect((await f.send(token)).status).toBe(200);
  expect(f.served).toEqual([home.label, spare.label, spare.label]);
  for (const account of [f.first, f.second]) f.quota(account, 75);
  expect(await f.send(token)).toMatchObject(reserve);
  expect(f.served).toHaveLength(3);
});

it("does not advertise a pinned alternative protected by the client's reserve", async () => {
  const f = await poolFixture();
  const token = await f.client("team", f.first, f.second);
  await f.limit({ minAccountRemainingWeeklyPercent: 30 });
  f.pin(f.first, false);
  f.quota(f.first, 100, 10);
  f.quota(f.second, 0, 75);
  const denied = await f.send(token);
  expect(denied.code).toBe("POOL_QUOTA_EXHAUSTED");
  expect(denied.text).toContain("Provider quota exhausted");
  expect(denied.text).not.toContain("pinnedFailover");
  f.quota(f.second, 0, 10);
  expect((await f.send(token)).text).toContain("pinnedFailover=false");
  expect(f.served).toEqual([]);
});

it("moves a pinned conversation only to an account behind the same exit", async () => {
  const f = await poolFixture();
  const token = await f.client("team", f.first, f.second);
  await f.limit({ minAccountRemainingWeeklyPercent: 30 });
  f.quota(f.first, 0, 75);
  f.quota(f.second, 0, 10);
  f.pin(f.first, false);
  expect(await f.send(token)).toMatchObject(reserve);
  expect(f.served).toEqual([]);
  f.pin(f.first);
  expect((await f.send(token)).status).toBe(200);
  expect(f.served).toEqual(["second"]);
});

it("never moves the owner's place in the rotation", async () => {
  const f = await poolFixture();
  // By default everyone in the project uses one account until it runs out. So does a key without a list of accounts.
  const token = await f.client("team");
  await f.limit({ minAccountRemaining5hPercent: 30 });
  f.quota(f.first, 75);
  f.quota(f.second, 10);
  expect((await f.send(token)).status).toBe(200);
  expect((await f.send(f.owner, { session: "one" })).status).toBe(200);
  expect((await f.send(token, { session: "two" })).status).toBe(200);
  expect((await f.send(f.owner, { session: "three" })).status).toBe(200);
  expect(f.served).toEqual(["second", "first", "second", "first"]);
});

it("checks the reserve again right before the request leaves", async () => {
  const f = await poolFixture();
  const one = await f.client("team", f.first), both = await f.client("both", f.first, f.second);
  for (const name of ["team", "both"]) await f.limit({ minAccountRemaining5hPercent: 30 }, name);
  // The guard is read once on arrival and once more after an account was chosen.
  const spendWhileWaiting = () => {
    for (const account of [f.first, f.second]) f.quota(account, 10);
    let reads = 0;
    f.onGuard(async () => { if (++reads === 2) f.quota(f.first, 75); });
  };
  spendWhileWaiting();
  expect(await f.send(one)).toMatchObject(reserve);
  expect(f.served).toEqual([]);
  expect((await f.limits()).usage).toEqual({ activeRequests: 0, requestsLast5h: 0, requestsLast24h: 0 });
  spendWhileWaiting();
  f.pin(f.first);
  expect((await f.send(both)).status).toBe(200);
  expect(f.served).toEqual(["second"]);
  expect(f.reasons()).toEqual(["account_reserve_5h"]);
});

it("checks the reserve after the exit is ready, also for a request that names no model", async () => {
  const f = await shared();
  const token = await f.client("team");
  await f.limit({ minAccountRemaining5hPercent: 30 });
  f.quota(f.first, 10);
  f.onRoute(() => f.quota(f.first, 75));
  expect(await f.send(token, { url: "/v1/images/generations", body: { prompt: "fixture" } })).toMatchObject(reserve);
  expect(f.served).toEqual([]);
});

it("names the reserve and not an earlier answer when the account runs low between two attempts", async () => {
  const f = await shared();
  const token = await f.client("team", f.first);
  await f.limit({ minAccountRemaining5hPercent: 30 });
  f.quota(f.first, 10);
  f.answer.mockResolvedValueOnce(Response.json({}, { status: 401 }));
  f.onSignIn(() => f.quota(f.first, 75));
  expect(await f.send(token)).toMatchObject(reserve);
  expect(f.served).toEqual(["first"]);
  // One attempt did reach the provider, so the request counts.
  expect((await f.limits()).usage).toEqual({ activeRequests: 0, requestsLast5h: 1, requestsLast24h: 1 });
  f.quota(f.first, 10);
  expect((await f.send(token)).status).toBe(200);
});

it("names the reserve also when the account has recovered by the time of the answer", async () => {
  const f = await shared();
  const token = await f.client("team", f.first);
  await f.limit({ minAccountRemaining5hPercent: 30 });
  f.quota(f.first, 10);
  // Low exactly while the last check runs.
  const check = f.accounts.withSnapshot.bind(f.accounts);
  vi.spyOn(f.accounts, "withSnapshot").mockImplementation(async action => {
    f.quota(f.first, 75);
    try { return await check(action); } finally { f.quota(f.first, 10); }
  });
  expect(await f.send(token)).toMatchObject(reserve);
  expect(f.served).toEqual([]);
  expect(f.reasons()).toEqual(["account_reserve_5h"]);
});

it("keeps the limits when the model rules change while a request is routed", async () => {
  const f = await poolFixture();
  const token = await f.client("team", f.first, f.second);
  await f.limit({ minAccountRemaining5hPercent: 30 });
  f.quota(f.first, 10);
  f.quota(f.second, 75);
  let reads = 0;
  f.onGuard(async () => { if (++reads === 2) await f.accounts.setModelRules(f.first.id, [{ pattern: "gpt-5.3-codex", mode: "deny" }]); });
  // Routing starts over, and only the account that is low may still serve this model.
  expect(await f.send(token)).toMatchObject(reserve);
  expect(f.served).toEqual([]);
});

it("reads the reserve anew when the request is about to leave", async () => {
  const f = await shared();
  const token = await f.client("team", f.first);
  await f.limit({ minAccountRemaining5hPercent: 10 });
  f.quota(f.first, 50);
  let reads = 0;
  f.onGuard(async () => { if (++reads === 2) await f.limit({ minAccountRemaining5hPercent: 60 }); });
  expect(await f.send(token)).toMatchObject(reserve);
  expect(f.served).toEqual([]);
});

it("refuses a key whose limits cannot be read, and only that key", async () => {
  const f = await shared();
  const token = await f.client("team", f.first), other = await f.client("other", f.first);
  await f.limit({ maxRequestsPer5h: 5 });
  const name = (await fs.readdir(f.clientFiles)).find(file => file.startsWith("limits-"))!;
  const file = path.join(f.clientFiles, name);
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).slice(0, -1));
  await f.restart();
  expect(await f.send(token)).toMatchObject({ status: 403, code: "POOL_CLIENT_POLICY_UNREADABLE" });
  expect(f.served).toEqual([]);
  expect(f.onClientLimit.mock.calls).toEqual([[{ hostId: "external_team", provider: "codex", reason: "policy_unreadable" }]]);
  expect((await f.models(token)).status).toBe(200);
  for (const key of [other, f.owner]) expect((await f.send(key)).status).toBe(200);
  await f.limit({ maxConcurrentRequests: null, maxRequestsPer5h: 5, maxRequestsPer24h: null, minAccountRemaining5hPercent: null, minAccountRemainingWeeklyPercent: null });
  expect((await f.send(token)).status).toBe(200);
});

it("refuses while a limited number of requests cannot be counted", async () => {
  const f = await shared();
  const token = await f.client("team", f.first), unlimited = await f.client("other", f.first);
  await f.limit({ maxRequestsPer24h: 5 });
  f.db.exec("ALTER TABLE client_request_usage RENAME TO moved");
  expect(await f.send(token)).toMatchObject({ status: 403, code: "POOL_CLIENT_POLICY_UNREADABLE" });
  expect(f.served).toEqual([]);
  expect((await f.send(unlimited)).status).toBe(200);
  f.db.exec("ALTER TABLE moved RENAME TO client_request_usage");
  expect((await f.send(token)).status).toBe(200);
});

it("removes the key with everything that belonged to it", async () => {
  const f = await shared();
  const token = await f.client("team", f.first);
  await f.limit({ maxRequestsPer5h: 1 });
  await f.decide(true);
  expect((await f.send(token)).status).toBe(200);
  // The last use of the key is written behind the answer.
  await f.clients.tokens.settled();
  expect((await fs.readdir(f.clientFiles)).map(name => name.split("-")[0]).sort()).toEqual(["hub", "limits", "quota"]);
  await f.clients.revoke("team");
  expect(await fs.readdir(f.clientFiles)).toEqual([]);
  expect(f.db.prepare("SELECT COUNT(*) AS rows FROM client_request_usage").get()).toEqual({ rows: 0 });
  expect((await f.send(token)).status).toBe(401);
  // A new key of the same name starts without the old limits and counts.
  const next = await f.client("team", f.first);
  for (let count = 1; count <= 2; count++) {
    expect((await f.send(next)).status).toBe(200);
    expect((await f.limits()).usage).toMatchObject({ requestsLast24h: count });
  }
});
