import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { codexRelay, type RelayContext, type RelayRoute } from "./codex-relay.js";
import { PoolMaintenance } from "./maintenance.js";

const day = 86_400_000;
const thread = { hostId: "host", projectId: "project", threadId: "thread" };
const catalog = { hostId: "host", projectId: null, threadId: null };

function fixture() {
  let time = 0;
  const now = () => time;
  const maintenance = new PoolMaintenance(async () => {}, now);
  const permits = vi.fn((_ctx: RelayContext) => true);
  const send = vi.fn<typeof fetch>(async () => Response.json({}));
  const relay = codexRelay({ base: "", now, maintenance, permits, send,
    target: () => ({ url: "https://pool.example/v1", token: "synthetic" }) });
  const issue = (ctx: RelayContext = thread) => relay.env(ctx)[1]!.value as string;
  const use = async (key: string, route: RelayRoute = "/responses") => {
    const req = new Request("https://client.example" + route, {
      method: route === "/models" ? "GET" : "POST", headers: { authorization: "Bearer " + key },
    });
    return (await relay.relay(req, route)).status;
  };
  return { issue, use, maintenance, permits, send, relay, advance: (ms: number) => { time += ms; } };
}

it("renews the same session on env reuse and never resurrects an expired handle", async () => {
  const f = fixture();
  const key = f.issue();
  f.advance(day - 1);
  expect(f.issue()).toBe(key);
  f.advance(day - 1);
  expect(await f.use(key)).toBe(200);
  f.advance(day);
  expect(await f.use(key)).toBe(401);
  f.advance(-1);
  expect(await f.use(key)).toBe(401);
  expect(f.issue()).not.toBe(key);
});

it("renews catalog access only on env reuse and never permits inference", async () => {
  const f = fixture();
  const key = f.issue(catalog);
  f.advance(299_000);
  expect(f.issue(catalog)).toBe(key);
  f.advance(299_999);
  expect(await f.use(key, "/models")).toBe(200);
  expect(await f.use(key)).toBe(403);
  expect(await f.use(key, "/responses/compact")).toBe(403);
  f.advance(1);
  expect(await f.use(key, "/models")).toBe(401);
  expect(f.issue(catalog)).not.toBe(key);
  expect(f.send).toHaveBeenCalledOnce();
});

it.each(["request", "env", "maintenance"])("permanently revokes a denied context at %s", async mode => {
  const f = fixture();
  const ctx = { ...thread };
  const key = f.issue(ctx);
  ctx.projectId = "changed";
  const owner = randomUUID();
  if (mode === "maintenance") await f.maintenance.acquireUpgrade(owner);
  const parked = mode === "maintenance" ? f.use(key) : undefined;
  f.permits.mockImplementation(scope => scope.projectId !== thread.projectId);
  if (mode === "env") {
    const denied = f.issue();
    expect(denied).not.toBe(key);
    f.permits.mockReturnValue(true);
    expect(await f.use(denied)).toBe(401);
  }
  else if (parked) {
    await f.maintenance.release(owner);
    expect(await parked).toBe(401);
  } else expect(await f.use(key)).toBe(401);
  f.permits.mockReturnValue(true);
  expect(await f.use(key)).toBe(401);
  expect(f.issue()).not.toBe(key);
  expect(f.send).not.toHaveBeenCalled();
});

it("does not renew while parked or send after expiry", async () => {
  const f = fixture();
  const key = f.issue();
  f.advance(day - 1);
  const owner = randomUUID();
  await f.maintenance.acquireUpgrade(owner);
  const parked = f.use(key);
  f.advance(1);
  await f.maintenance.release(owner);
  expect(await parked).toBe(401);
  expect(f.send).not.toHaveBeenCalled();
});

it("keeps the handle table bounded and evicts only least recently used allowed handles", async () => {
  const f = fixture();
  const issue = (i: number) => f.issue({ ...thread, threadId: 'session-' + i });
  const keys = Array.from({ length: 4096 }, (_, i) => issue(i));
  expect(new Set(keys).size).toBe(4096);
  f.permits.mockReturnValueOnce(false);
  const denied = issue(4096);
  expect(await f.use(denied)).toBe(401);
  expect(await f.use(keys[0]!)).toBe(200);
  expect(issue(1)).toBe(keys[1]);
  const next = issue(4096);
  expect(next).not.toBe(denied);
  expect(await f.use(next)).toBe(200);
  expect(await f.use(keys[2]!)).toBe(401);
  expect(await f.use(keys[3]!)).toBe(200);
  expect(await f.use(keys[0]!)).toBe(200);
  expect(await f.use(keys[1]!)).toBe(200);
});

it("revokes all sessions and catalogs on upstream 401 and on explicit invalidation", async () => {
  const f = fixture();
  const first = f.issue(), other = f.issue(catalog);
  f.send.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect(await f.use(first)).toBe(401);
  expect(await f.use(other, "/models")).toBe(401);
  const fresh = f.issue();
  expect(fresh).not.toBe(first);
  f.relay.invalidate();
  expect(await f.use(fresh)).toBe(401);
  expect(f.issue()).not.toBe(fresh);
  expect(f.send).toHaveBeenCalledOnce();
});

it("reclaims expired catalogs before evicting an older active session", async () => {
  const f = fixture();
  const active = f.issue();
  const expired = f.issue(catalog);
  for (let i = 0; i < 4094; i++) f.issue({ ...thread, threadId: 'session-' + i });
  f.advance(300_000);
  const next = f.issue({ ...thread, threadId: 'new' });
  expect(await f.use(active)).toBe(200);
  expect(await f.use(expired, "/models")).toBe(401);
  expect(await f.use(next)).toBe(200);
});
