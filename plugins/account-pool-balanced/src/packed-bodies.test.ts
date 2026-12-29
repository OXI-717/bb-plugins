import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { MODEL_RULE_PROVIDERS, type PoolProvider } from "./contracts.js";
import { providerHub } from "./provider-hub-fixture.js";

type Ruled = typeof MODEL_RULE_PROVIDERS[number];
const PATH: Record<Ruled, string> = { claude: "claude/v1/messages", codex: "v1/responses", zai: "zai/v1/chat/completions",
  "opencode-go": "opencode-go/v1/chat/completions", neuraldeep: "neuraldeep/v1/chat/completions", grok: "grok/v1/chat/completions" };
const CODINGS: Record<string, (body: Uint8Array) => Uint8Array> = { zstd: zlib.zstdCompressSync, gzip: zlib.gzipSync, br: zlib.brotliCompressSync, deflate: zlib.deflateSync };
const text = (model: string, more: object = { messages: [{ role: "user", content: "synthetic" }] }) => Buffer.from(JSON.stringify({ model, ...more }));
const init = (coding: string | null, body: Uint8Array) => ({ body: body as BodyInit, headers: { "content-type": "application/json", ...(coding && { "content-encoding": coding }) } });
const hub = (provider: PoolProvider, account = {}) => providerHub(provider, () => Response.json({}), {}, undefined, account);
const bytes = (body: unknown) => Buffer.from(body as ArrayBuffer);
const outcome = (answer: Response) => [answer.status, answer.headers.get("x-bb-pool-error")];

describe.each(MODEL_RULE_PROVIDERS)("%s", provider => {
  it("follows the model rules for a packed request as for any other", async () => {
    const f = await hub(provider, { modelRules: [{ pattern: "model-denied", mode: "deny" }] });
    const plain = await f.send("machine", PATH[provider], init(null, text("model-denied")));
    expect(outcome(plain)).toEqual([503, "POOL_NO_ACCOUNTS"]);
    for (const [coding, pack] of Object.entries(CODINGS)) {
      const denied = await f.send("machine", PATH[provider], init(coding, pack(text("model-denied"))));
      expect(outcome(denied), coding).toEqual(outcome(plain));
      expect(f.sent, coding).toHaveLength(0);
      const body = pack(text("model-other"));
      const answer = await f.send("machine", PATH[provider], init(coding, body));
      expect(answer.status, coding).toBe(200);
      await answer.arrayBuffer();
      const [sent] = f.sent.splice(0);
      expect(sent!.headers.get("content-encoding")).toBe(coding);
      expect(bytes(sent!.init.body).equals(body), coding).toBe(true);
    }
  });

  it("follows the model rules whatever the metadata is, and passes it on", async () => {
    const f = await hub(provider, { modelRules: [{ pattern: "model-denied", mode: "deny" }] });
    for (const metadata of [{ user_id: 5 }, "synthetic", ["synthetic"]]) for (const [coding, pack] of [[null, (body: Uint8Array) => body], ["gzip", zlib.gzipSync]] as const) {
      const body = (model: string) => pack(text(model, { messages: [], metadata }));
      expect(outcome(await f.send("machine", PATH[provider], init(coding, body("model-denied"))))).toEqual([503, "POOL_NO_ACCOUNTS"]);
      expect(f.sent).toHaveLength(0);
      const answer = await f.send("machine", PATH[provider], init(coding, body("model-other")));
      expect(answer.status).toBe(200);
      await answer.arrayBuffer();
      expect(bytes(f.sent.splice(0)[0]!.init.body).equals(body("model-other"))).toBe(true);
    }
  });

  it("refuses a packed request that it cannot read", async () => {
    const f = await hub(provider);
    const whole = zlib.zstdCompressSync(text("model-other"));
    const unreadable: [string, Uint8Array][] = [["zstd", Buffer.concat([zlib.zstdCompressSync(""), whole])], ["zstd", whole.subarray(0, -6)],
      ["zstd", zlib.zstdCompressSync("[]")], ["gzip", text("model-other")], ["gzip, zstd", whole], ["unknown", whole]];
    for (const [coding, body] of unreadable)
      expect(outcome(await f.send("machine", PATH[provider], init(coding, body)))).toEqual([415, "POOL_BODY_CODING"]);
    expect(f.sent).toHaveLength(0);
  });
});

it("leaves a packed body alone where model rules do not apply", async () => {
  for (const [provider, path] of [["kimi", "kimi/v1/messages"], ["cursor", "cursor/agent.v1.AgentService/Run"]] as const) {
    const f = await hub(provider), body = Buffer.from("no such coding");
    expect((await f.send("machine", path, init("unknown", body))).status, provider).toBe(200);
    expect(bytes(f.sent[0]!.init.body).equals(body), provider).toBe(true);
  }
});

it("finds the address for a packed request as for any other", async () => {
  const f = await hub("opencode-go");
  const address = async (path: string, coding: string | null, body: Uint8Array) => {
    const answer = await f.send("machine", `opencode-go/v1/${path}`, init(coding, body));
    expect(answer.status).toBe(200);
    await answer.arrayBuffer();
    return f.sent.splice(0)[0]!.url.href;
  };
  const chat = text("model-other"), free = text("big-pickle"), responses = text("model-other", { input: "synthetic" });
  const plain = [await address("responses", null, chat), await address("chat/completions", null, free), await address("responses", null, responses)];
  expect(new Set(plain).size).toBe(3);
  expect([await address("responses", "gzip", zlib.gzipSync(chat)), await address("chat/completions", "gzip", zlib.gzipSync(free)),
    await address("responses", "gzip", zlib.gzipSync(responses))]).toEqual(plain);
});

it("tells a packed chat of NeuralDeep from another request", async () => {
  const f = await hub("neuraldeep");
  for (const [coding, pack] of [[null, (body: Uint8Array) => body], ["gzip", zlib.gzipSync]] as const) {
    const other = await f.send("machine", PATH.neuraldeep, init(coding, pack(text("model-other", { input: "synthetic" }))));
    expect([other.status, (await other.json() as { error: { code: string } }).error.code]).toEqual([400, "unsupported_wire_protocol"]);
    expect((await f.send("machine", PATH.neuraldeep, init(coding, pack(text("model-other"))))).status).toBe(200);
  }
  expect(f.sent).toHaveLength(2);
});
