import { randomUUID } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codexRelay, type RelayContext, type RelayRoute } from "./codex-relay.js";
import { PoolMaintenance, PoolMaintenanceError } from "./maintenance.js";
import { GuardRequiredError, VpnRequiredError } from "./network-errors.js";
import { NetworkFlights } from "./network-flights.js";

const day = 86_400_000;
const thread = { hostId: "host", projectId: "project", threadId: "thread" };
const catalog = { hostId: "host", projectId: null, threadId: null };

function fixture() {
  let time = 0;
  const now = () => time;
  const maintenance = new PoolMaintenance(async () => {}, now);
  const permits = vi.fn((_ctx: RelayContext) => true);
  const send = vi.fn<typeof fetch>(async () => Response.json({}));
  const accepted = vi.fn(), rejected = vi.fn();
  const relay = codexRelay({ base: "", now, maintenance, permits, send, accepted, rejected,
    target: () => ({ url: "https://pool.example/v1", token: "synthetic" }) });
  const issue = (ctx: RelayContext = thread) => relay.env(ctx)[1]!.value as string;
  const use = async (key: string, route: RelayRoute = "/responses") => {
    const req = new Request("https://client.example" + route, {
      method: route === "/models" ? "GET" : "POST", headers: { authorization: "Bearer " + key },
    });
    return (await relay.relay(req, route)).status;
  };
  return { issue, use, maintenance, permits, send, relay, accepted, rejected, advance: (ms: number) => { time += ms; } };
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

const models = () => Response.json({ models: [{ slug: "gpt-one" }] });
const failing = (status: number) => async () => new Response(null, { status });
const never = () => new Promise<never>(() => {});

describe("a successful answer", () => {
  it.each(["/models", "/responses", "/responses/compact"] as const)("is reported for %s and for nothing else", async route => {
    const f = fixture();
    const key = f.issue();
    for (const reply of [failing(503), failing(403), async () => new Response("<html/>"), async () => { throw Error("offline"); }]) {
      f.send.mockImplementationOnce(reply);
      await f.use(key, route);
    }
    expect(f.accepted).not.toHaveBeenCalled();
    expect(await f.use(key, route)).toBe(200);
    expect(f.accepted).toHaveBeenCalledOnce();
    expect(f.rejected).not.toHaveBeenCalled();
  });

  it("is ignored once the credential was replaced, and in a check that finds no models", async () => {
    const f = fixture();
    let answer!: (response: Response) => void;
    f.send.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    const pending = f.use(f.issue());
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    f.relay.invalidate();
    answer(Response.json({}));
    await pending;
    f.send.mockImplementationOnce(async () => Response.json({ models: [] }));
    expect(await f.relay.ready(thread)).toBe(false);
    expect(f.accepted).not.toHaveBeenCalled();
    f.send.mockImplementationOnce(async () => models());
    expect(await f.relay.ready(thread)).toBe(true);
    expect(f.accepted).toHaveBeenCalledOnce();
  });
});

describe("the check before a turn", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const start = (f: ReturnType<typeof fixture>) => f.relay.check(thread, { dispatch: true });

  it.each([499, 502, 503, 504])("asks once more after HTTP %i", async status => {
    const f = fixture();
    f.send.mockImplementationOnce(failing(status)).mockImplementationOnce(async () => models());
    expect(await start(f)).toBe("ready");
    expect(f.send).toHaveBeenCalledTimes(2);
    f.send.mockReset().mockImplementation(failing(status));
    f.relay.invalidate();
    expect(await start(f)).toBe("refused");
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["HTTP 401", failing(401)], ["HTTP 403", failing(403)], ["HTTP 404", failing(404)],
    ["an unusable catalog", async () => Response.json({ models: [] })],
    ["the local VPN requirement", async () => { throw new VpnRequiredError("codex"); }],
    ["the local Guard", async () => { throw new GuardRequiredError("codex"); }],
    ["an invalid Guard decision", async () => { throw new GuardRequiredError("codex", true, "invalid_decision"); }],
    ["a missing local Guard", async () => { throw new GuardRequiredError("codex", true); }],
    ["maintenance of this Pooler", async () => { throw new PoolMaintenanceError(); }],
  ] as const)("takes %s as final, also right after a success", async (_name, reply) => {
    const f = fixture();
    expect(await f.use(f.issue())).toBe(200);
    f.send.mockClear().mockImplementation(reply);
    expect(await start(f)).toBe("refused");
    expect(f.send).toHaveBeenCalledOnce();
    f.send.mockImplementation(failing(503));
    expect(await start(f)).toBe("refused");
  });

  it.each(["timeout", "rpc_failed"] as const)("takes no answer from the local Guard (%s) for an interruption", async reason => {
    const f = fixture();
    const silent = async () => { throw new GuardRequiredError("codex", true, reason); };
    f.send.mockImplementation(silent);
    expect(await start(f)).toBe("refused");
    expect(f.send).toHaveBeenCalledTimes(2);
    f.send.mockImplementationOnce(silent).mockImplementationOnce(async () => models());
    expect(await start(f)).toBe("ready");
    f.send.mockClear();
    const key = f.issue();
    // Neither the check nor a request that got no permission discredits the pool.
    expect(await start(f)).toBe("tolerated");
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(await f.use(key)).toBe(503);
    expect(await start(f)).toBe("tolerated");
    f.advance(600_000);
    expect(await start(f)).toBe("refused");
  });

  it("does not wait or ask during maintenance", async () => {
    const f = fixture();
    expect(await f.use(f.issue())).toBe(200);
    f.send.mockClear();
    const owner = randomUUID();
    await f.maintenance.acquireUpgrade(owner);
    expect(await start(f)).toBe("refused");
    await f.maintenance.release(owner);
    expect(f.send).not.toHaveBeenCalled();
    // The pause did not discredit the pool.
    f.send.mockImplementation(failing(503));
    expect(await start(f)).toBe("tolerated");
  });

  it("lets a success of the last ten minutes outweigh interruptions", async () => {
    const f = fixture();
    const key = f.issue();
    expect(await f.use(key)).toBe(200);
    f.advance(599_999);
    for (const reply of [failing(503), async () => { throw Error("offline"); }]) {
      f.send.mockImplementation(reply);
      expect(await f.use(key)).toBe(503);
      expect(await Promise.all([start(f), f.relay.check(thread)])).toEqual(["tolerated", "tolerated"]);
    }
    // These need no second try.
    for (const status of [408, 429, 500]) {
      f.send.mockClear().mockImplementation(failing(status));
      expect(await start(f)).toBe("tolerated");
      expect(f.send).toHaveBeenCalledOnce();
    }
    f.advance(1);
    expect(await start(f)).toBe("refused");
  });

  it.each(["a ban", "a foreign page", "a local refusal", "a replaced credential"])("does not rely on a success before %s", async what => {
    const f = fixture();
    const key = f.issue();
    expect(await f.use(key)).toBe(200);
    if (what === "a replaced credential") f.relay.invalidate();
    else {
      f.send.mockImplementationOnce(what === "a ban" ? failing(403) : what === "a foreign page" ? async () => new Response("<html/>")
        : async () => { throw new VpnRequiredError("codex"); });
      await f.use(key);
    }
    f.send.mockClear().mockImplementation(failing(503));
    expect(await f.relay.ready(thread)).toBe(false);
    expect(f.send).toHaveBeenCalledOnce(); // The health budget has no room for a second try.
    expect(await start(f)).toBe("refused");
  });

  it("stays within its budget when the pool hangs", async () => {
    const f = fixture();
    const limits = new Map<number, AbortController>();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const controller = new AbortController();
      limits.set(ms, controller);
      return controller.signal;
    });
    f.send.mockImplementationOnce(never).mockImplementationOnce(async () => models());
    const recovered = start(f);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
    expect([...limits.keys()].sort()).toEqual([5000, 8000]);
    limits.get(5000)!.abort();
    expect(await recovered).toBe("ready");
    f.relay.invalidate();
    f.send.mockClear().mockImplementation(never);
    const hanging = start(f);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
    limits.get(5000)!.abort();
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2));
    limits.get(8000)!.abort();
    expect(await hanging).toBe("refused");
    limits.clear();
    f.send.mockImplementation(async () => models());
    expect(await f.relay.ready(thread)).toBe(true);
    expect([...limits.keys()]).toEqual([4000]);
  });
});

describe("the request of a client whose answer is still running", () => {
  setFlagsFromString("--expose-gc");
  const collectGarbage = runInNewContext("gc") as () => void;
  const settle = async () => {
    for (let round = 0; round < 6; round++) {
      await new Promise(resolve => { setImmediate(resolve); });
      collectGarbage();
    }
  };
  /** Nothing here keeps the Request: like a server that has passed it on. */
  async function running(send?: (upstream: typeof fetch) => typeof fetch) {
    const f = fixture(), client = new AbortController();
    let body!: ReadableStreamDefaultController<Uint8Array>, signal!: AbortSignal;
    const upstream: typeof fetch = async (_input, init) => {
      signal = init!.signal!;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; controller.enqueue(new Uint8Array([1])); } }),
        { headers: { "content-type": "text/event-stream" } });
    };
    f.send.mockImplementation(send ? send(upstream) : upstream);
    const key = f.issue();
    const start = async () => {
      const req = new Request("https://client.example/responses", { method: "POST", body: "{}", signal: client.signal, headers: { authorization: "Bearer " + key } });
      return { response: await f.relay.relay(req, "/responses"), request: new WeakRef(req) };
    };
    const { response, request } = await start();
    await settle();
    return { client, body, signal, request, reader: response.body!.getReader() };
  }

  it.each(["itself", "through the network checks"])("still tells the pool that the client left: %s", async how => {
    const flights = (upstream: typeof fetch): typeof fetch => {
      const network = new NetworkFlights(upstream, () => new AbortController().signal, async () => {});
      return (input, init) => network.fetch("codex", input, init, "before-response");
    };
    const f = await running(how === "itself" ? undefined : flights);
    expect(f.signal.aborted).toBe(false);
    f.client.abort();
    expect(f.signal.aborted).toBe(true);
    void f.reader;
  });

  it.each(["ends", "fails", "is cancelled"])("lets go of it when the answer %s", async how => {
    const f = await running();
    expect(f.request.deref()).toBeDefined();
    await f.reader.read();
    if (how === "ends") { f.body.close(); expect((await f.reader.read()).done).toBe(true); }
    else if (how === "fails") { f.body.error(new Error("synthetic")); await expect(f.reader.read()).rejects.toThrow("synthetic"); }
    else await f.reader.cancel();
    await settle();
    expect(f.request.deref()).toBeUndefined();
    expect(f.reader).toBeDefined();
  });
});
