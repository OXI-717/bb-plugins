import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { MODEL_RULE_PROVIDERS, type PoolProvider } from "./contracts.js";
import { providerHub } from "./provider-hub-fixture.js";
import { parseCodexRequestBody, parseRequestBody } from "./request-body.js";
import { MAX_FIELD_NAME_BYTES, MAX_REQUEST_DEPTH, MAX_REQUEST_VALUES, READ_HERE_BYTES, RequestTooComplex } from "./request-limit.js";

const many = MAX_REQUEST_VALUES * 2;
const body = (value: string, more = "") => Buffer.from(`{"model":"model-one",${more}"x":${value}}`);
const list = (item: string, count: number) => `[${Array(count).fill(item).join()}]`;
const read = [parseRequestBody, (bytes: Uint8Array) => parseCodexRequestBody(bytes, new Headers())];

it("refuses many values of any form before it parses them", () => {
  for (const [name, value] of Object.entries({
    empty: list("[]", many), objects: list("{}", many), numbers: list("1", 3 * many), strings: list('""', many),
    keys: `{${Array.from({ length: many }, (_, n) => `"k${n}":1`).join()}}`,
    deep: "[".repeat(3 * many) + "]".repeat(3 * many), deepObjects: '{"a":'.repeat(many) + "1" + "}".repeat(many),
    spaced: " ".repeat(READ_HERE_BYTES) + list("[]", many),
    // It is refused although it is no JSON in the end: nothing has been parsed.
    broken: list("[]", many) + "]",
    // Under 1 MiB, where a body is not large in any other way.
    small: "[],".repeat(MAX_REQUEST_VALUES).replace(/^(.*),$/u, "[$1]"),
    // V8 compares names of one length that are longer than this with each other in full.
    longName: `{"${"n".repeat(MAX_FIELD_NAME_BYTES + 1)}" \n: 1}`, longEscapedName: `{"${"\\u006e".repeat(MAX_FIELD_NAME_BYTES / 6 + 1)}":1}`,
    // Such a request could be read, but not put together again for its account.
    nested: "[".repeat(MAX_REQUEST_DEPTH) + "]".repeat(MAX_REQUEST_DEPTH),
  })) for (const parse of read) expect(() => parse(body(value)), name).toThrow(RequestTooComplex);
  expect(() => parseRequestBody(Buffer.concat([Buffer.from("\ufeff \n"), body(list("[]", many))]))).toThrow(RequestTooComplex);
});

it("counts no signs inside of strings", () => {
  const signs = '[{,}],'.repeat(READ_HERE_BYTES / 4), quotes = '\\"[,'.repeat(READ_HERE_BYTES / 3), backslashes = "\\\\".repeat(READ_HERE_BYTES);
  for (const text of [signs, quotes, backslashes]) for (const parse of read) expect(parse(body(`["${text}","${text}"]`)).model).toBe("model-one");
  // An escaped backslash does not hide the end of its string.
  expect(() => parseRequestBody(body(`["${backslashes}",${list("[]", many)}]`))).toThrow(RequestTooComplex);
});

it("takes as many values as the limit says", () => {
  const padding = `"p":"${"x".repeat(READ_HERE_BYTES)}",`;
  // The body opens one object and has two commas, the list opens one array.
  const at = MAX_REQUEST_VALUES - 4 + 1;
  expect(parseRequestBody(body(list("1", at), padding)).model).toBe("model-one");
  expect(() => parseRequestBody(body(list("1", at + 1), padding))).toThrow(RequestTooComplex);
});

it("takes a name and a nesting as long and as deep as their limits say", () => {
  const texts = `["${"n".repeat(3 * MAX_FIELD_NAME_BYTES)}"]`, side = '[{"a":1}],'.repeat(2 * MAX_REQUEST_DEPTH);
  for (const value of [`{"${"n".repeat(MAX_FIELD_NAME_BYTES)}":1}`, texts, `{"text":${texts}}`, `[${side}1]`, "[".repeat(MAX_REQUEST_DEPTH - 1) + "]".repeat(MAX_REQUEST_DEPTH - 1)])
    for (const parse of read) expect(parse(body(value)).model).toBe("model-one");
  const user = JSON.stringify(JSON.stringify({ session_id: "s-1", account_uuid: "11111111-2222-4333-8444-555555555555" }));
  const deepest = body("[".repeat(MAX_REQUEST_DEPTH - 1) + "]".repeat(MAX_REQUEST_DEPTH - 1), `"metadata":{"user_id":${user}},`);
  expect(Buffer.from(parseRequestBody(deepest).forAccount("99999999-2222-4333-8444-555555555555")).toString()).toContain("99999999-2222");
});

it("does not read JSON inside of a string that is too long to name a conversation", () => {
  const inside = (count: number) => JSON.stringify(`{"session_id":"s-1","thread_id":"s-1","x":${list("[]", count)}}`);
  const user = (count: number) => parseRequestBody(Buffer.from(`{"model":"model-one","metadata":{"user_id":${inside(count)}}}`));
  const turn = (count: number) => parseCodexRequestBody(Buffer.from(`{"model":"model-one","client_metadata":{"x-codex-turn-metadata":${inside(count)}}}`), new Headers());
  for (const parse of [user, turn]) {
    expect(parse(10)).toMatchObject({ model: "model-one", affinityId: "session:s-1" });
    expect(parse(many)).toMatchObject({ model: "model-one", affinityId: null });
  }
});

const PATH: Record<typeof MODEL_RULE_PROVIDERS[number] | "kimi", string> = { claude: "claude/v1/messages", codex: "v1/responses", zai: "zai/v1/chat/completions",
  "opencode-go": "opencode-go/v1/chat/completions", neuraldeep: "neuraldeep/v1/chat/completions", grok: "grok/v1/chat/completions", kimi: "kimi/v1/messages" };
const post = (bytes: Uint8Array, coding?: string) => ({ body: bytes as BodyInit, headers: { "content-type": "application/json", ...(coding && { "content-encoding": coding }) } });
const words = 'A sentence, with "quotes" and [a, list] in {braces}.\n'.repeat(80);
const conversation = Buffer.from(JSON.stringify({ model: "model-one", messages: Array.from({ length: 3_000 }, (_, n) => (
  { role: n % 2 ? "assistant" : "user", content: [{ type: "text", text: words }] })) }));

describe.each(Object.keys(PATH) as (keyof typeof PATH)[])("%s", provider => {
  it("refuses too many values and takes a long conversation, packed or not", async () => {
    const f = await providerHub(provider as PoolProvider, () => Response.json({}));
    const complex = body(list("[]", many), '"messages":[],');
    const send = async (bytes: Uint8Array, coding?: string) => {
      const answer = await f.send("key", PATH[provider], post(bytes, coding));
      return [answer.status, answer.headers.get("x-bb-pool-error"), (await answer.text()).includes(`${MAX_REQUEST_VALUES}`)];
    };
    const packs = provider !== "kimi"; // Pooler does not read its packed bodies at all.
    expect(await send(complex)).toEqual([413, "POOL_REQUEST_TOO_COMPLEX", true]);
    if (packs) expect(await send(zlib.zstdCompressSync(complex), "zstd")).toEqual([413, "POOL_REQUEST_TOO_COMPLEX", true]);
    expect(f.sent).toHaveLength(0);
    expect(conversation.length).toBeGreaterThan(12 * READ_HERE_BYTES);
    expect(await send(conversation)).toEqual([200, null, false]);
    expect(await send(zlib.zstdCompressSync(conversation), "zstd")).toEqual([200, null, false]);
    expect(f.sent).toHaveLength(2);
  }, 20_000);
});

it("does not count in a body that is no JSON", async () => {
  const binary = Buffer.alloc(2 * READ_HERE_BYTES, ",[{");
  for (const [provider, path, coding] of [["cursor", "cursor/agent.v1.AgentService/Run", undefined], ["kimi", PATH.kimi, "gzip"]] as const) {
    const f = await providerHub(provider, () => Response.json({}));
    expect((await f.send("machine", path, post(binary, coding))).status, provider).toBe(200);
  }
});
