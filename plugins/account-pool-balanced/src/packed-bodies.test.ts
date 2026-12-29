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

/** Every address of these providers that takes nothing but JSON. */
const JSON_ONLY: Record<Ruled, string[]> = { claude: ["v1/messages", "v1/messages/count_tokens"], codex: ["v1/responses", "v1/responses/compact"], zai: ["zai/v1/chat/completions", "zai/v1/responses"],
  "opencode-go": ["opencode-go/v1/chat/completions", "opencode-go/v1/responses", "opencode-go/v1/messages"], neuraldeep: ["neuraldeep/v1/chat/completions"],
  grok: ["grok/v1/chat/completions", "grok/v1/responses"] };
const NOT_READABLE: Record<string, Uint8Array> = { empty: Buffer.alloc(0), text: Buffer.from("synthetic"), list: Buffer.from("[]"), "half an object": text("model-other").subarray(0, -1), "no JSON number": Buffer.from('{"model":"model-other","messages":[],"x":NaN}'),
  "another encoding": Buffer.from(text("model-other").toString(), "utf16le"), "a model that is no text": Buffer.from('{"model":["model-other"],"messages":[]}') };

it.each(Object.entries(JSON_ONLY) as [Ruled, string[]][])("%s: refuses a body that is not readable where only JSON is taken, whether it has rules or not", async (provider, paths) => {
  for (const account of [{}, { modelRules: [{ pattern: "model-denied", mode: "deny" as const }] }]) {
    const f = await hub(provider, account);
    for (const path of [...paths, paths[0]!.replace(/s$/u, "%73")]) for (const [name, body] of Object.entries(NOT_READABLE))
      expect(outcome(await f.send("machine", path, init(null, body))), `${path}: ${name}`).toEqual([400, "POOL_BODY_JSON"]);
    expect(f.sent).toHaveLength(0);
    for (const path of paths) {
      const answer = await f.send("machine", path, init(null, text("model-other")));
      expect(answer.status, path).toBe(200);
      await answer.arrayBuffer();
    }
  }
});

it("passes pictures and other calls on in any form", async () => {
  const f = await hub("codex", { modelRules: [{ pattern: "model-denied", mode: "deny" }] });
  const form = new FormData();
  form.set("model", "model-other");
  form.set("image", new Blob([new Uint8Array([0, 255, 1])]), "synthetic.png");
  const picture = new Request("http://localhost", { method: "POST", body: form }), body = Buffer.from(await picture.arrayBuffer());
  for (const path of ["v1/images/edits", "v1/images/generations", "v1/alpha/search"]) {
    const answer = await f.send("machine", path, { body, headers: { "content-type": picture.headers.get("content-type")! } });
    expect(answer.status, path).toBe(200);
    await answer.arrayBuffer();
    expect(bytes(f.sent.splice(0)[0]!.init.body).equals(body), path).toBe(true);
  }
  expect((await f.send("machine", "v1/models?client_version=1.0.0", { method: "GET" })).headers.get("x-bb-pool-error")).not.toBe("POOL_BODY_JSON");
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
