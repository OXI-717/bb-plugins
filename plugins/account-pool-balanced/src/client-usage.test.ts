import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { NO_CLIENT_LIMITS, type ClientLimits } from "./client-limits.js";
import { ClientUsage, clientUsageMigration, type ClientLease } from "./client-usage.js";
import { cleanup, directory, onCleanup } from "./client-policy-test-fixture.js";

afterEach(cleanup);
const HOUR = 3_600_000;
const client = "external_fixture";
const limits = (value: Partial<ClientLimits>): ClientLimits => ({ ...NO_CLIENT_LIMITS, ...value });

function open(file = ":memory:") {
  const db = new Database(file);
  onCleanup(() => db.close());
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'client_request_usage'").get()) db.exec(clientUsageMigration);
  return db;
}
function setup(db = open(), start = 1_900_000_000_000) {
  let now = start;
  const usage = new ClientUsage(db, () => now);
  const admit = (value: Partial<ClientLimits> = {}, hostId = client) => usage.admit(hostId, limits(value));
  /** One complete request that reached a provider. */
  const send = (value: Partial<ClientLimits> = {}, hostId = client) => {
    const result = admit(value, hostId);
    if (!("reason" in result)) { result.sent(); result.release(); }
    return result;
  };
  const rows = () => db.prepare("SELECT host_id, second, requests FROM client_request_usage ORDER BY host_id, second").all();
  return { db, usage, admit, send, rows, now: () => now, at: (value: number) => { now = value; }, advance: (ms: number) => { now += ms; } };
}

it("holds a slot until the last holder lets go", () => {
  const f = setup();
  const first = f.admit({ maxConcurrentRequests: 2 }) as ClientLease;
  const second = f.admit({ maxConcurrentRequests: 2 }) as ClientLease;
  expect(f.admit({ maxConcurrentRequests: 2 })).toEqual({ reason: "concurrency" });
  // Another client, and one without this limit, have their own slots.
  expect(f.admit({ maxConcurrentRequests: 1 }, "external_other")).not.toHaveProperty("reason");
  const body = first.hold();
  first.release();
  first.release();
  expect(f.usage.snapshot(client).activeRequests).toBe(2);
  expect(f.admit({ maxConcurrentRequests: 2 })).toEqual({ reason: "concurrency" });
  body();
  body();
  expect(f.usage.snapshot(client).activeRequests).toBe(1);
  expect(f.admit({ maxConcurrentRequests: 2 })).not.toHaveProperty("reason");
  second.release();
  expect(f.usage.snapshot(client).activeRequests).toBe(1);
});

it("counts exactly up to the limit and says when the oldest request leaves the window", () => {
  const f = setup();
  for (let index = 0; index < 3; index++) { expect(f.send({ maxRequestsPer5h: 3 })).not.toHaveProperty("reason"); f.advance(60_000); }
  // The first request was three minutes ago and leaves five hours after its own second has passed.
  expect(f.send({ maxRequestsPer5h: 3 })).toEqual({ reason: "window_5h", retryAfterSeconds: 5 * 3_600 - 180 + 1 });
  f.advance((5 * 3_600 - 180) * 1_000);
  expect(f.send({ maxRequestsPer5h: 3 })).toEqual({ reason: "window_5h", retryAfterSeconds: 1 });
  f.advance(1_000);
  expect(f.send({ maxRequestsPer5h: 3 })).not.toHaveProperty("reason");
  expect(f.send({ maxRequestsPer5h: 3 })).toEqual({ reason: "window_5h", retryAfterSeconds: 60 });
  // Refusals are not counted, so a client that keeps asking is let in on time.
  expect(f.usage.snapshot(client)).toEqual({ activeRequests: 0, requestsLast5h: 3, requestsLast24h: 4 });
});

it("reports the window that opens last when both are full", () => {
  const f = setup();
  const both = { maxRequestsPer5h: 1, maxRequestsPer24h: 1 };
  f.send(both);
  f.advance(HOUR);
  expect(f.send(both)).toEqual({ reason: "window_24h", retryAfterSeconds: 23 * 3_600 + 1 });
  expect(f.send({ maxRequestsPer5h: 1 })).toEqual({ reason: "window_5h", retryAfterSeconds: 4 * 3_600 + 1 });
  // After the limit is lowered several requests have to leave, not only the oldest one.
  f.send(); f.advance(HOUR); f.send();
  expect(f.send({ maxRequestsPer24h: 2 })).toEqual({ reason: "window_24h", retryAfterSeconds: 23 * 3_600 + 1 });
  expect(f.send({ maxRequestsPer24h: 1 })).toEqual({ reason: "window_24h", retryAfterSeconds: 24 * 3_600 + 1 });
});

it("never lets more than the limit through any five hours, whatever the timing", () => {
  const f = setup();
  const sent: number[] = [];
  let seed = 7;
  const random = (max: number) => (seed = (seed * 48_271) % 2_147_483_647) % max;
  for (let index = 0; index < 1_500; index++) {
    f.advance(random(400_000));
    const result = f.admit({ maxRequestsPer5h: 20 });
    if ("reason" in result) {
      // A refusal is never more than one second stricter than the exact window.
      expect(sent.filter(at => at > f.now() - 5 * HOUR - 1_000).length).toBe(20);
    } else {
      // Some requests wait for an account before they leave.
      f.advance(random(3) * random(120_000));
      result.sent();
      result.release();
      expect(sent.filter(at => at > f.now() - 5 * HOUR).length).toBeLessThan(20);
      sent.push(f.now());
    }
  }
  expect(sent.length).toBeGreaterThan(300);
});

it("keeps the count over a restart and forgets requests older than a day", async () => {
  const file = path.join(await directory(), "usage.sqlite");
  const first = setup(open(file));
  for (let index = 0; index < 5; index++) first.send({ maxRequestsPer24h: 5 });
  first.send({}, "external_other");
  // Requests of one second share a row, so a burst does not grow the table.
  expect(first.rows()).toEqual([
    { host_id: client, second: 1_900_000_000, requests: 5 }, { host_id: "external_other", second: 1_900_000_000, requests: 1 },
  ]);
  first.admit();
  first.db.close();

  const second = setup(open(file), 1_900_000_000_000 + 23 * HOUR);
  expect(second.usage.snapshot(client)).toEqual({ activeRequests: 0, requestsLast5h: 0, requestsLast24h: 6 });
  expect(second.send({ maxRequestsPer24h: 5 })).toMatchObject({ reason: "window_24h" });
  // Any client's request clears everything past a day, including rows of clients that went quiet.
  second.advance(HOUR + 1_000);
  expect(second.send({ maxRequestsPer24h: 5 })).not.toHaveProperty("reason");
  expect(second.rows()).toEqual([{ host_id: client, second: 1_900_000_000 + 24 * 3_600 + 1, requests: 1 }]);
});

it("returns the place of a request that never reached a provider", () => {
  const f = setup();
  const unsent = f.admit({ maxRequestsPer5h: 1 }) as ClientLease;
  expect(f.admit({ maxRequestsPer5h: 1 })).toMatchObject({ reason: "window_5h" });
  const attempt = unsent.hold();
  unsent.release();
  expect(f.usage.snapshot(client).requestsLast5h).toBe(1);
  attempt();
  expect(f.usage.snapshot(client)).toEqual({ activeRequests: 0, requestsLast5h: 0, requestsLast24h: 0 });
  expect(f.rows()).toEqual([]);
  // One request sent twice, after a retry, still counts once.
  const sent = f.admit({ maxRequestsPer5h: 1 }) as ClientLease;
  sent.sent(); sent.sent(); sent.release();
  expect(f.usage.snapshot(client).requestsLast5h).toBe(1);
  expect(f.admit({ maxRequestsPer5h: 1 })).toMatchObject({ reason: "window_5h" });
  // A place is returned once. Holding and releasing again must not remove the request that was sent.
  const again = f.admit({ maxRequestsPer5h: 2 }) as ClientLease;
  again.release();
  again.hold()();
  expect(f.usage.snapshot(client)).toEqual({ activeRequests: 0, requestsLast5h: 1, requestsLast24h: 1 });
});

it("counts a request from the moment it is sent, not from its arrival", () => {
  const f = setup();
  const limit = { maxRequestsPer5h: 1 };
  const waiting = f.admit(limit) as ClientLease;
  f.advance(60_000);
  // It has its place while it waits.
  expect(f.admit(limit)).toMatchObject({ reason: "window_5h" });
  waiting.sent();
  f.advance(60_000);
  // Another attempt of the same request changes nothing.
  waiting.sent();
  waiting.release();
  expect(f.rows()).toEqual([{ host_id: client, second: 1_900_000_060, requests: 1 }]);
  f.advance(5 * HOUR - 60_000);
  expect(f.send(limit)).toEqual({ reason: "window_5h", retryAfterSeconds: 1 });
  f.advance(1_000);
  expect(f.send(limit)).not.toHaveProperty("reason");
  // A key revoked while its request waits leaves nothing behind.
  const late = f.admit() as ClientLease;
  f.usage.forget(client);
  f.advance(1_000);
  late.sent();
  late.release();
  expect(f.rows()).toEqual([]);
});

it("does not block a client for longer than its window after the clock was moved back", () => {
  const f = setup();
  f.send({ maxRequestsPer5h: 1 });
  f.at(f.now() - 30 * 24 * HOUR);
  // The request is not forgotten either: it counts as one made now.
  expect(f.send({ maxRequestsPer5h: 1 })).toEqual({ reason: "window_5h", retryAfterSeconds: 5 * 3_600 + 1 });
  f.advance(5 * HOUR + 1_000);
  expect(f.send({ maxRequestsPer5h: 1 })).not.toHaveProperty("reason");
  expect(f.usage.snapshot(client).requestsLast24h).toBe(2);
});

it("refuses when the count cannot be read and a window limit depends on it", () => {
  const f = setup();
  f.db.exec("DROP TABLE client_request_usage");
  for (const value of [{ maxRequestsPer5h: 5 }, { maxRequestsPer24h: 5 }, { maxRequestsPer24h: 5, maxConcurrentRequests: 1 }])
    expect(f.admit(value)).toEqual({ reason: "policy_unreadable" });
  // Nothing else depends on the count: the slot limit still works and an unlimited client is not affected.
  const lease = f.admit({ maxConcurrentRequests: 1 }) as ClientLease;
  expect(f.admit({ maxConcurrentRequests: 1 })).toEqual({ reason: "concurrency" });
  lease.release();
  expect(f.admit()).not.toHaveProperty("reason");
});

it("forgets one client's requests without touching another's", () => {
  const f = setup();
  f.send(); f.send({}, "external_other");
  f.usage.forget(client);
  expect(f.usage.snapshot(client).requestsLast24h).toBe(0);
  expect(f.usage.snapshot("external_other").requestsLast24h).toBe(1);
});
