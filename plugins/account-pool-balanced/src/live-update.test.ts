import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { accountPoolConfigSchema, type AccountSecret } from "./contracts.js";
import { createHub } from "./hub.js";
import { NetworkFlights, processOpenResponses } from "./network-flights.js";
import { AccountStore, PoolAffinityStore, QUOTA_MIGRATIONS, QuotaStore } from "./store.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); while (cleanups.length) await cleanups.pop()!(); });

async function pool(fetch: typeof globalThis.fetch, secret: AccountSecret = { kind: "api-key", apiKey: "synthetic" }, refreshStopMs?: number) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "live-update-"));
  const host = createFakePluginHost({ pluginId: "fixture-pool", dataDir: dir });
  cleanups.push(async () => { await host.harness.lifecycle.dispose(); await fs.rm(dir, { recursive: true, force: true }); });
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, "secrets"));
  const db = host.bb.storage.database();
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  const account = await accounts.add({ provider: "claude", kind: secret.kind, label: "Fixture", email: null, accountUuid: null,
    subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100 }, secret);
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [], maxConcurrentRequestsPerAccount: 4 });
  const quotas = new QuotaStore(db, Date.now);
  const hub = createHub({ route: "/pool", accounts, quotas, affinity: new PoolAffinityStore(db), getSettings: () => settings,
    hubTokens: { authenticate: async () => "host", list: async () => [] }, fetch, refreshStopMs });
  const internal = hub as unknown as { forward: Function; options: { adapters: Map<string, unknown> } };
  const send = () => internal.forward(new Request("http://localhost/v1/messages", { method: "POST", body: "{}" }),
    new TextEncoder().encode("{}"), internal.options.adapters.get("claude"), "host", "project") as Promise<Response>;
  return { hub, send, quotas, accounts, account };
}

it("stops at once, and a response that has started still arrives in full", async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const { hub, send, quotas } = await pool(async () => new Response(new ReadableStream<Uint8Array>({ start(c) { source = c; } }),
    { headers: { "content-type": "text/event-stream" } }));
  const response = await send();
  source.enqueue(new TextEncoder().encode("data: first\n\n"));
  const began = performance.now();
  await hub.stop();
  expect(performance.now() - began).toBeLessThan(500);
  // BB closes the database of the old version while its last responses are still open.
  vi.spyOn(quotas, "get").mockImplementation(() => { throw new Error("The database connection is not open"); });
  vi.spyOn(quotas, "recordSuccessfulRequest").mockImplementation(() => { throw new Error("The database connection is not open"); });
  const body = response.text();
  source.enqueue(new TextEncoder().encode("data: last\n\n"));
  source.close();
  expect(await body).toBe("data: first\n\ndata: last\n\n");
  expect(hub.inFlightCount()).toBe(0);
});

it("releases a request that still waits for the provider, so that the client can repeat it", async () => {
  let upstream!: AbortSignal;
  const sent = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    upstream = init!.signal!;
    upstream.addEventListener("abort", () => reject(upstream.reason), { once: true });
  }));
  const { hub, send } = await pool(sent as typeof fetch);
  const waiting = send();
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  await hub.stop();
  const response = await waiting;
  expect([response.status, response.headers.get("x-bb-pool-error"), response.headers.get("retry-after")])
    .toEqual([503, "POOL_SHUTTING_DOWN", "1"]);
  expect(upstream.aborted).toBe(true);
  expect(sent).toHaveBeenCalledTimes(1);
});

it.each(["is cut off by the stop", "ends after the stop"])("leaves no timer behind while a long response stays open, the account recovers from a hold and another request %s", async ending => {
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const sent = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => sent.mock.calls.length === 2 && ending === "is cut off by the stop"
    ? new Promise<Response>((_resolve, reject) => { init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }); })
    : Promise.resolve(new Response(new ReadableStream<Uint8Array>({ start(c) { bodies.push(c); } }), { headers: { "content-type": "text/event-stream" } })));
  const { hub, send, quotas, account } = await pool(sent as typeof fetch);
  const long = (await send()).text();
  const other = send();
  await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
  if (bodies[1]) await other;
  quotas.put({ ...quotas.get(account.id), heldUntil: Date.now() - 1_000 });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await hub.stop();
  if (bodies[1]) {
    const body = (await other).text();
    bodies[1].close();
    await body;
  }
  expect((await other).status).toBe(bodies[1] ? 200 : 503);
  // Then BB closes the database, and the recovery of the account ends.
  const read = vi.spyOn(quotas, "get").mockImplementation(() => { throw new Error("The database connection is not open"); });
  vi.advanceTimersByTime(120_000);
  expect(read).not.toHaveBeenCalled();
  bodies[0]!.close();
  await long;
  expect(hub.inFlightCount()).toBe(0);
});

const expired: AccountSecret = { kind: "oauth", accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 1 };

it("saves a refreshed login before the next version starts", async () => {
  let answer!: (response: Response) => void;
  const token = vi.fn();
  const { hub, send, accounts, account } = await pool(async input => {
    if (!String(input).includes("/token")) return Response.json({});
    token();
    return new Promise<Response>(resolve => { answer = resolve; });
  }, expired);
  const waiting = send();
  await vi.waitFor(() => expect(token).toHaveBeenCalledTimes(1));
  let stopped = false;
  const stopping = hub.stop().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(stopped).toBe(false);
  answer(Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }));
  await stopping;
  expect(await accounts.readSecret(account.id)).toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh" });
  expect((await waiting).status).toBe(503);
});

it("does not wait longer than the limit for a login refresh that ignores the stop", async () => {
  let token: AbortSignal | undefined;
  const { hub, send } = await pool((_input, init) => { token = init!.signal!; return new Promise(() => {}); }, expired, 50);
  void send();
  await vi.waitFor(() => expect(token).toBeDefined());
  await hub.stop();
  expect(token!.aborted).toBe(true);
});

it("does not spend the login of an account after the stop", async () => {
  const sent = vi.fn(async () => Response.json({}));
  const { hub, send, accounts } = await pool(sent, expired);
  let release!: () => void;
  const read = accounts.readSecret.bind(accounts), gate = new Promise<void>(resolve => { release = resolve; });
  const reading = vi.spyOn(accounts, "readSecret").mockImplementation(async id => { await gate; return read(id); });
  const waiting = send();
  await vi.waitFor(() => expect(reading).toHaveBeenCalled());
  const stopping = hub.stop();
  release();
  await stopping;
  expect((await waiting).status).toBe(503);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(sent).not.toHaveBeenCalled();
});

const flights = (open: ReturnType<typeof processOpenResponses>, check: () => Promise<void> = async () => {}) => {
  const stop = new AbortController();
  return { stop, flights: new NetworkFlights(async () => new Response(new ReadableStream()), () => stop.signal, check,
    undefined, undefined, undefined, undefined, open) };
};

it("lets the next version stop responses of the previous one when the network is refused", async () => {
  const open = { active: new Map(), keeper: null };
  const previous = flights(open), next = flights(open, async () => { throw new Error("blocked"); });
  previous.flights.start();
  const response = await previous.flights.fetch("claude", "https://example.test", undefined, "before-response");
  previous.stop.abort(new Error("stopped"));
  previous.flights.stop();
  next.flights.start();
  const reading = expect(response.text()).rejects.toThrow("blocked");
  await next.flights.enforce();
  await reading;
  expect(open.active.size).toBe(0);
});

it("interrupts responses of the previous version for maintenance, and no request of its own", async () => {
  const open = { active: new Map(), keeper: null };
  const previous = flights(open), next = flights(open);
  previous.flights.start();
  const old = await previous.flights.fetch("claude", "https://example.test", undefined, "before-response");
  previous.stop.abort(new Error("stopped"));
  previous.flights.stop();
  next.flights.start();
  await next.flights.fetch("claude", "https://example.test", undefined, "never");
  const reading = expect(old.text()).rejects.toThrow("maintenance");
  next.flights.interruptInherited(new Error("maintenance"));
  await reading;
  expect(open.active.size).toBe(1);
});

it.each([true, false])("ends unattended responses after thirty seconds (next version started: %s)", async successor => {
  vi.useFakeTimers();
  const open = { active: new Map(), keeper: null };
  const previous = flights(open);
  previous.flights.start();
  const response = await previous.flights.fetch("claude", "https://example.test", undefined, "before-response");
  const reading = response.text().then(() => "finished", (error: Error) => error.message);
  previous.stop.abort(new Error("stopped"));
  previous.flights.stop();
  if (successor) flights(open).flights.start();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(open.active.size).toBe(successor ? 1 : 0);
  if (!successor) expect(await reading).toContain("stopped before the upstream response completed");
});

it("shares the open responses of one process between plugin versions", () => {
  expect(processOpenResponses()).toBe(processOpenResponses());
});
