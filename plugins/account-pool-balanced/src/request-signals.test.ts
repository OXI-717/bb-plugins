import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codexRelay, type RelayContext } from "./codex-relay.js";
import { PoolMaintenance } from "./maintenance.js";
import { providerHub, type Sent } from "./provider-hub-fixture.js";
import { remoteBody } from "./request-signals-fixture.js";
import { serverHostReader } from "./server-host.js";
import { sharedFlight } from "./shared-flight.js";
import { recordSignals } from "./signal-record.js";

let record: ReturnType<typeof recordSignals> | undefined;
afterEach(() => { record?.restore(); record = undefined; });
const ROUNDS = 12;
// A few things may still hang on a signal that ends with its own request; none may gather more with every round.
const SETTLED = 3;

const claude = { body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }) };
const codex = { body: JSON.stringify({ model: "gpt-5.1", input: "hi" }) };
const calls = [["claude", "v1/messages", claude], ["claude", "v1/messages/count_tokens", claude], ["codex", "v1/responses", codex]] as const;

describe("a finished request leaves nothing on the signals of the plugin", () => {
  it.each(calls)("%s %s", async (provider, mount, init) => {
    record = recordSignals();
    const maintenance = new PoolMaintenance(async () => {});
    const pool = await providerHub(provider, () => Response.json({ ok: true }), {}, maintenance);
    for (let i = 0; i < ROUNDS; i++) {
      const response = await pool.send("machine", mount, init);
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(record.most()).toBeLessThanOrEqual(SETTLED);
  });

  it("refused, failed and abandoned requests", async () => {
    record = recordSignals();
    const maintenance = new PoolMaintenance(async () => {});
    const answers = [() => { throw new Error("offline"); }, () => new Response("no", { status: 400 }), () => new Response(remoteBody().stream)];
    let turn = 0;
    const pool = await providerHub("claude", () => answers[turn++ % answers.length]!(), {}, maintenance);
    for (let i = 0; i < ROUNDS; i++) {
      const response = await pool.send("machine", "v1/messages", claude).catch(() => undefined);
      await response?.body?.cancel();
    }
    expect(record.most()).toBeLessThanOrEqual(SETTLED);
  });
});

describe("an answer that the client still reads", () => {
  async function reading(init: RequestInit = {}) {
    const maintenance = new PoolMaintenance(async () => {});
    const body = remoteBody();
    let upstream: AbortSignal | undefined;
    const pool = await providerHub("claude", (sent: Sent) => { upstream = sent.init.signal!; return new Response(body.stream); }, {}, maintenance);
    const response = await pool.send("machine", "v1/messages", { ...claude, ...init });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect(upstream!.aborted).toBe(false);
    const rest = reader.read().then(part => part.done ? "end" : "more", () => "cut");
    return { maintenance, body, rest, upstream: upstream! };
  }

  it("ends when the client leaves", async () => {
    const client = new AbortController();
    const { rest, upstream, body } = await reading({ signal: client.signal });
    client.abort();
    expect(await rest).toBe("cut");
    expect(upstream.aborted).toBe(true);
    expect(body.canceled()).toBe(true);
  });

  it("ends with a pause of the pool", async () => {
    const { rest, upstream, maintenance } = await reading();
    await maintenance.acquire(randomUUID());
    expect(await rest).toBe("cut");
    expect(upstream.aborted).toBe(true);
  });

  it("goes on without one", async () => {
    const { rest, upstream, body } = await reading();
    body.finish();
    expect(await rest).toBe("end");
    expect(upstream.aborted).toBe(false);
  });
});

describe("the relay to an external pool", () => {
  const thread: RelayContext = { hostId: "host", projectId: "project", threadId: "thread" };
  function relayed(answer: (signal: AbortSignal) => Response) {
    const maintenance = new PoolMaintenance(async () => {});
    const relay = codexRelay({ base: "", now: () => 0, maintenance, permits: () => true,
      send: async (_url, init) => answer(init!.signal!), target: () => ({ url: "https://pool.example/v1", token: "synthetic" }) });
    const key = relay.env(thread)[1]!.value as string;
    const ask = (signal?: AbortSignal) => relay.relay(new Request("https://client.example/responses",
      { method: "POST", headers: { authorization: `Bearer ${key}` }, ...(signal && { signal }) }), "/responses");
    return { relay, ask };
  }

  it("leaves nothing on the signals of the connection", async () => {
    record = recordSignals();
    let turn = 0;
    const { ask, relay } = relayed(() => turn++ % 2 ? Response.json({}) : new Response("no", { status: 500 }));
    for (let i = 0; i < ROUNDS; i++) await (await ask()).text();
    for (let i = 0; i < ROUNDS; i++) await relay.check(thread);
    expect(record.most()).toBeLessThanOrEqual(SETTLED);
  });

  it.each(["client", "connection"])("ends an answer that is still read with the %s", async who => {
    const body = remoteBody(), client = new AbortController();
    let upstream: AbortSignal | undefined;
    const { relay, ask } = relayed(signal => {
      upstream = signal;
      signal.addEventListener("abort", () => body.fail(signal.reason));
      return new Response(body.stream, { headers: { "content-type": "text/event-stream" } });
    });
    const reader = (await ask(client.signal)).body!.getReader();
    expect((await reader.read()).done).toBe(false);
    if (who === "client") client.abort(); else relay.invalidate();
    expect(upstream!.aborted).toBe(true);
    await expect(reader.read()).rejects.toBeDefined();
  });
});

it("reads of the machine leave nothing on the signal of the plugin and end with it", async () => {
  record = recordSignals();
  const lifetime = new AbortController();
  const host = { config: async () => "machine", host: async () => ({ id: "machine" }), dataDir: () => "/nonexistent", lifetime: lifetime.signal };
  const reader = serverHostReader(host);
  for (let i = 0; i < ROUNDS; i++) expect(await reader.identity()).toBe("machine");
  const flight = sharedFlight<number, number>(async key => key, { lifetime: lifetime.signal });
  for (let i = 0; i < ROUNDS; i++) await flight.run(i, { generation: 0 });
  expect(record.most()).toBeLessThanOrEqual(SETTLED);

  const seen: AbortSignal[] = [];
  const hung = (signal: AbortSignal) => { seen.push(signal); return new Promise<never>(() => {}); };
  const waiting = [serverHostReader({ ...host, config: hung }).identity(),
    sharedFlight<number, number>((_key, signal) => hung(signal), { lifetime: lifetime.signal }).run(0, { generation: 0 })];
  await vi.waitFor(() => expect(seen).toHaveLength(2));
  lifetime.abort(new Error("plugin stopped"));
  for (const one of waiting) await expect(one).rejects.toThrow("plugin stopped");
  expect(seen.every(signal => signal.aborted)).toBe(true);
});
