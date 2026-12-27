import { afterEach, describe, expect, it } from "vitest";
import { AGY_CONSUMER_ENDPOINT } from "./agy-oauth-login.js";
import { cleanup, poolFixture } from "./client-policy-test-fixture.js";
import { codexRelay } from "./codex-relay.js";
import { providerSchema, type Account, type AccountSecret, type PoolProvider } from "./contracts.js";
import { forwardRequestHeaders, returnedHeaders, sharedReadHeaders } from "./forward-headers.js";
import { PoolMaintenance } from "./maintenance.js";
import type { ProviderAdapter } from "./provider-adapter.js";

afterEach(cleanup);

/** The names that Codex sends with a request to a model, and one that nobody knows yet. */
const codex = {
  accept: "text/event-stream", "content-encoding": "identity", "content-type": "application/json", "openai-beta": "responses=experimental",
  originator: "codex_cli_rs", "session-id": "fixture-session", session_id: "fixture-session", "thread-id": "fixture-thread",
  "user-agent": "codex_cli_rs/0.177.4 (Fixture OS)", version: "0.177.4", "x-client-request-id": "fixture-thread",
  "x-codex-beta-features": "fixture", "x-codex-exclude": "fixture", "x-codex-exclude-stream-fields": "fixture",
  "x-codex-turn-metadata": "{}", "x-codex-turn-state": "fixture-state", "x-codex-window-id": "fixture:0",
  "x-openai-internal-codex-responses-lite": "true", "x-stainless-lang": "fixture", "x-future-provider-header": "fixture",
};
/** Written in every case, and each value says that it must not arrive. */
const foreign: [string, string][] = [
  // Transport.
  "Host", "CONNECTION", "Keep-Alive", "Proxy-Connection", "Transfer-Encoding", "TE", "Trailer", "Upgrade", "Expect", "HTTP2-Settings",
  "Content-Length", "Accept-Encoding", "X-Named-By-Connection",
  // Access and the names of accounts.
  "Authorization", "Proxy-Authorization", "Cookie", "COOKIE2", "X-API-Key", "Api-Key", "X-Goog-Api-Key", "X-XAI-Token-Auth",
  "ChatGPT-Account-ID", "OpenAI-Organization", "OpenAI-Project", "Anthropic-Organization-Id", "X-Goog-User-Project",
  // Who the caller is and where from.
  "Forwarded", "Via", "X-Forwarded-For", "x-forwarded-host", "X-FORWARDED-PROTO", "X-Forwarded-Future", "X-Real-IP", "True-Client-IP", "X-Client-IP",
  "X-Cluster-Client-IP", "X-Original-Forwarded-For", "Fly-Client-IP", "Fastly-Client-IP", "X-Envoy-External-Address", "CDN-Loop",
  "CF-Connecting-IP", "cf-ray", "Cf-Visitor", "CF-IPCountry", "Tailscale-User-Login",
  // Another path or method than the request has.
  "X-Original-URL", "X-Rewrite-Url", "X-HTTP-Method-Override",
  // BB and Pooler.
  "X-BB-Account-Pool-Token", "x-bb-connect-machine", "X-BB-Cursor-RPC-Path", "x-bb-devin-session", "X-Bb-Future",
].map(name => [name, name === "CONNECTION" ? "leak, X-Named-By-Connection" : `leak-${name}`]);
const withForeign = (more: Record<string, string>) => {
  const headers = new Headers(more);
  for (const [name, value] of foreign) { headers.append(name, value); headers.append(name.toUpperCase(), `${value}-again`); }
  return headers;
};
const text = (headers: Headers) => JSON.stringify([...headers]);

async function paths() {
  const f = await poolFixture();
  const key = await f.client("team", f.first);
  const upstream: Headers[] = [], relayed: Headers[] = [];
  f.answer.mockImplementation(async init => { upstream.push(new Headers(init.headers)); return Response.json({ id: "fixture-response" }); });
  const body = JSON.stringify({ model: "gpt-5.3-codex", store: false, stream: true });
  const pool = (headers: Headers, content: BodyInit) => {
    headers.set("authorization", `Bearer ${key}`);
    headers.delete("x-bb-account-pool-token");
    return f.hub.handle(new Request("https://pool.example/v1/responses", { method: "POST", headers, body: content }), "codex");
  };
  const relay = codexRelay({ base: "", now: Date.now, maintenance: new PoolMaintenance(async () => {}, Date.now), permits: () => true,
    target: () => ({ url: "https://pool.example/v1", token: key }),
    send: async (_url, init) => {
      relayed.push(new Headers(init!.headers));
      return pool(new Headers(init!.headers), await new Response(init!.body).text());
    } });
  const handle = relay.env({ hostId: "host", projectId: "project", threadId: "thread" })[1]!.value as string;
  return {
    f, upstream, relayed, key, handle,
    direct: (headers: Headers) => pool(new Headers(headers), body),
    through: (headers: Headers) => {
      const all = new Headers(headers);
      all.delete("x-bb-account-pool-token");
      all.set("authorization", `Bearer ${handle}`);
      return relay.relay(new Request("https://client.example/responses", { method: "POST", headers: all, body }), "/responses");
    },
  };
}

it("sends the provider the same headers directly and through the relay", async () => {
  const p = await paths();
  const headers = new Headers(codex);
  expect([(await p.direct(headers)).status, (await p.through(headers)).status]).toEqual([200, 200]);
  const [direct, relayed] = p.upstream.map(sent => Object.fromEntries(sent));
  expect(relayed).toEqual(direct);
  expect(direct).toEqual({ ...codex, authorization: "Bearer first", "chatgpt-account-id": "first-chatgpt" });
});

it("stops access, transport, addresses and marks of BB on both paths", async () => {
  const p = await paths();
  const headers = withForeign({ ...codex, "x-copy-of-a-key": `see ${p.key}`, "x-copy-of-a-handle": p.handle });
  expect([(await p.direct(headers)).status, (await p.through(headers)).status]).toEqual([200, 200]);
  const [relayed] = p.relayed;
  // The relay puts its own key for the pool in place of the handle of the caller.
  expect(relayed!.get("authorization")).toBe(`Bearer ${p.key}`);
  expect(text(relayed!)).not.toContain(p.handle);
  for (const sent of [relayed!, ...p.upstream]) {
    expect(text(sent)).not.toMatch(/leak/i);
    expect(sent.get("x-future-provider-header")).toBe("fixture");
  }
  for (const sent of p.upstream) expect(text(sent)).not.toContain(p.key);
});

/** The access that the adapter adds itself. */
const own: Record<PoolProvider, [secret: AccountSecret, added: Record<string, string>][]> = (() => {
  const key: AccountSecret = { kind: "api-key", apiKey: "account-key" };
  const oauth: AccountSecret = { kind: "oauth", accessToken: "account-access", refreshToken: "account-refresh", expiresAt: null };
  const bearer = { authorization: "Bearer account-access" }, keyed = { authorization: "Bearer account-key" };
  return {
    claude: [[oauth, bearer], [key, { "x-api-key": "account-key" }]],
    codex: [[oauth, { ...bearer, "chatgpt-account-id": "account-id" }]],
    kimi: [[key, { "x-api-key": "account-key" }]],
    zai: [[key, keyed]],
    "opencode-go": [[key, { ...keyed, "x-api-key": "account-key" }]],
    opendesign: [[key, { ...keyed, "x-api-key": "account-key" }]],
    neuraldeep: [[key, keyed]],
    agy: [[{ ...oauth, agy: { clientId: "client", clientSecret: "secret", projectId: "project", endpoint: AGY_CONSUMER_ENDPOINT } } as AccountSecret, bearer]],
    cursor: [[oauth, bearer]],
    devin: [[key, { authorization: "Basic account-key" }]],
    grok: [[oauth, { ...bearer, "x-xai-token-auth": "xai-grok-cli" }], [key, keyed]],
  };
})();
/** Pooler writes this request anew in another protocol, so the headers of the caller describe a request that is not sent. */
const TRANSLATED: ReadonlySet<PoolProvider> = new Set(["agy"]);

describe.each(providerSchema.options)("%s", provider => {
  const send = async (inbound: Headers) => {
    const { hub } = await poolFixture();
    const adapter = (hub as unknown as { options: { adapters: ReadonlyMap<PoolProvider, ProviderAdapter> } }).options.adapters.get(provider)!;
    return own[provider].map(([secret, added]) =>
      ({ sent: Object.fromEntries(adapter.requestHeaders(inbound, { provider, codexAccountId: "account-id" } as Account, secret)), added }));
  };

  it("passes what it does not know and stops what is not the provider's", async () => {
    const known = { accept: "fixture", "content-type": "application/json", "content-encoding": "gzip", "user-agent": "fixture/1", "x-future-provider-header": "fixture" };
    for (const { sent, added } of await send(withForeign(known)))
      expect(sent).toEqual(TRANSLATED.has(provider) ? { "content-type": "application/json", ...added } : { ...known, ...added });
  });
});

it("tells the label of a gateway from an id of the caller", () => {
  const id = (value: string) => forwardRequestHeaders(new Headers({ "x-request-id": value })).get("x-request-id");
  expect(id("0123456789abcdef0123456789abcdef")).toBeNull();
  expect(id("01234567-89ab-4def-8123-456789abcdef")).toBe("01234567-89ab-4def-8123-456789abcdef");
});

it("drops a checksum only when the body changes", () => {
  const headers = new Headers({ "content-digest": "fixture", "content-md5": "fixture" });
  expect([...forwardRequestHeaders(headers).keys()]).toEqual(["content-digest", "content-md5"]);
  expect([...forwardRequestHeaders(headers, { rewritten: true })]).toEqual([]);
});

it("sends no condition and no trace of one caller with a read of the model list that others share", () => {
  expect(Object.fromEntries(sharedReadHeaders(new Headers({ ...codex, "if-none-match": '"tag"', "cache-control": "no-cache", traceparent: "fixture",
    range: "bytes=0-1", "x-request-id": "fixture" })))).toEqual(Object.fromEntries(Object.entries(codex).filter(([name]) => name !== "x-client-request-id")));
});

describe("the way back", () => {
  const kept = { "content-type": "application/json", "openai-model": "fixture", "openai-processing-ms": "5", "retry-after": "7", "x-codex-turn-state": "fixture",
    "x-future-provider-header": "fixture", "x-models-etag": "fixture", "x-reasoning-included": "true", "x-request-id": "fixture", "cf-ray": "fixture" };
  const names = { "chatgpt-account-id": "account", "openai-organization": "account", "anthropic-organization-id": "account" };
  const quotas = {
    "x-codex-primary-used-percent": "10", "x-codex-secondary-reset-at": "10", "x-codex-other-primary-window-minutes": "10", "x-codex-credits-balance": "10",
    "x-codex-plan-type": "account", "x-codex-active-limit": "account", "x-codex-monthly-used-percent": "10", "anthropic-ratelimit-unified-5h-utilization": "0.1",
    "anthropic-priority-input-tokens-remaining": "10", "x-ratelimit-remaining-tokens": "10", ratelimit: "10" };
  const stopped = { connection: "x-named", "x-named": "leak", "keep-alive": "leak", "content-encoding": "gzip", "content-length": "1", "set-cookie": "leak",
    "transfer-encoding": "chunked", "alt-svc": "leak", "x-bb-pool-error": "leak", "x-bb-pool-request-id": "leak", "strict-transport-security": "leak" };

  it("keeps unknown headers, tells an issued key the quotas but not the account, and the relay neither", () => {
    const upstream = new Headers({ ...kept, ...names, ...quotas, ...stopped });
    expect(Object.fromEntries(returnedHeaders(upstream, "bb"))).toEqual({ ...kept, ...names, ...quotas });
    expect(Object.fromEntries(returnedHeaders(upstream, "key"))).toEqual({ ...kept, ...quotas });
    expect(Object.fromEntries(returnedHeaders(upstream, "relay"))).toEqual(kept);
  });

  it("does so in the hub and in the relay, also with a refusal", async () => {
    const p = await paths();
    const all = { ...kept, ...names, ...quotas, "set-cookie": "leak", "x-bb-pool-error": "leak" };
    const received = (response: Response) => { const { "cache-control": _own, ...rest } = Object.fromEntries(response.headers); return rest; };
    p.f.answer.mockImplementation(async () => Response.json({ id: "fixture-response" }, { headers: all }));
    expect(received(await p.direct(new Headers(codex)))).toEqual({ ...kept, ...quotas });
    expect(received(await p.through(new Headers(codex)))).toEqual(kept);
    expect(received(await p.f.post(p.f.owner))).toEqual({ ...kept, ...names, ...quotas });
    p.f.answer.mockImplementation(async () => Response.json({ error: { message: "account text" } }, { status: 400, headers: all }));
    const refused = await p.through(new Headers(codex));
    expect(refused.status).toBe(400);
    expect(received(refused)).toEqual(kept);
    expect(await refused.text()).not.toContain("account text");
  });
});
