import { gatewayLabel } from "./catalog-diagnostics.js";

/*
 * What Pooler takes out of a request to a provider and out of its answer. Everything else passes as
 * it came, known or not: providers add headers all the time, and a lost one changes how they read the
 * same body. So these are lists of what is dropped, and every entry needs a reason.
 */

/** They describe one connection, and Pooler opens its own. The body length is set again by the transport. */
const CONNECTION = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade", "content-length"];

const REQUEST_DROPPED: ReadonlySet<string> = new Set([
  ...CONNECTION, "host", "expect", "http2-settings",
  // The transport unpacks the answer and offers the codings that it can unpack. One that only the
  // caller knows would arrive packed, without the header that says so.
  "accept-encoding",
  // Access is the account's own and is set after this. The caller holds a key for Pooler only.
  "authorization", "proxy-authorization", "cookie", "cookie2", "x-api-key", "api-key", "x-goog-api-key", "x-xai-token-auth",
  // They name an account at the provider. The account is the one that Pooler chose.
  "chatgpt-account-id", "openai-organization", "openai-project", "anthropic-organization-id", "x-goog-user-project",
  // Added on the way to Pooler by proxies, tunnels and BB Connect. They tell who the caller is and
  // where from, so the provider would see the addresses of different people on one account.
  "forwarded", "via", "x-real-ip", "true-client-ip", "x-client-ip", "x-cluster-client-ip", "x-original-forwarded-for",
  "fly-client-ip", "fastly-client-ip", "x-envoy-external-address",
  // They ask for another path or method than the request has. Pooler has checked the request itself.
  "x-original-url", "x-rewrite-url", "x-http-method-override",
  // A mark of the tunnel in front of Pooler. The same network in front of a provider takes it for a loop.
  "cdn-loop",
]);
const REQUEST_DROPPED_PREFIXES = [
  "x-forwarded-", "cf-", "tailscale-",
  // Between BB, Pooler and their launchers: keys, names of machines, routes.
  "x-bb-",
];

const RESPONSE_DROPPED: ReadonlySet<string> = new Set([
  ...CONNECTION, "proxy-authenticate", "proxy-authorization",
  // The transport has already unpacked the body.
  "content-encoding",
  // The session of the account with the provider. Pooler does not send cookies back either.
  "set-cookie", "set-cookie2",
  // They tell a client how to reach the provider's own address, not the address of Pooler.
  "alt-svc", "strict-transport-security",
]);
/** Only this Pooler speaks in its own name. Its marks are added after this. */
const RESPONSE_DROPPED_PREFIXES = ["x-bb-"];

/** Who the account is. BB on its own machines may know, the holder of an issued key and the user of somebody else's pool must not. */
const ACCOUNT_NAMES: ReadonlySet<string> = new Set(["chatgpt-account-id", "openai-organization", "openai-project", "anthropic-organization-id"]);
/** How much the account has left. Clients warn their users with this, so an issued key gets it too. The relay
 * has never passed it: BB would take the quotas of an account in another pool for those of its own. */
const ACCOUNT_QUOTA = new RegExp([
  "rate-?limit", "quota",
  "^x-codex-(?:.+-)?(?:primary|secondary|credits|plan|promo)-", "^x-codex-.*(?:limit|used-percent|window-minutes|reset-at|reset-after-seconds)",
  "^anthropic-.+-(?:limit|remaining|reset)$",
].join("|"));

/** The headers that `connection` names belong to that connection as well. */
const named = (headers: Headers) => new Set((headers.get("connection") ?? "").toLowerCase().split(",").map(name => name.trim()));

function without(headers: Headers, dropped: (name: string, value: string) => boolean): Headers {
  const kept = new Headers();
  for (const [name, value] of headers) if (!dropped(name.toLowerCase(), value)) kept.append(name, value);
  return kept;
}

/** The keys that the caller presented, so that a copy under an unknown name does not reach the provider. */
function presentedKeys(headers: Headers): string[] {
  return ["authorization", "x-bb-account-pool-token", "x-api-key", "api-key", "x-goog-api-key"]
    .map(name => (headers.get(name) ?? "").replace(/^(?:bearer|basic)\s+/i, "").trim()).filter(key => key.length >= 16);
}

/** `rewritten`: the adapter changes the body, so a checksum of the original one is wrong. */
export function forwardRequestHeaders(inbound: Headers, { rewritten = false } = {}): Headers {
  const connection = named(inbound), keys = presentedKeys(inbound);
  // The gateway in front of Pooler replaces this one with its own label for the log.
  const label = gatewayLabel(inbound) !== undefined;
  return without(inbound, (name, value) => REQUEST_DROPPED.has(name) || connection.has(name) ||
    REQUEST_DROPPED_PREFIXES.some(prefix => name.startsWith(prefix)) || label && name === "x-request-id" ||
    rewritten && /^(?:content-md5|(?:content-|repr-)?digest)$/.test(name) || keys.some(key => value.includes(key)));
}

const ONE_READER = /^(?:if-.+|range|cache-control|pragma|x-request-id|x-client-request-id|traceparent|tracestate|baggage|idempotency-key)$/;
/** One read of the model list serves many callers, so it carries no condition and no trace of one of them. */
export const sharedReadHeaders = (headers: Headers): Headers => without(headers, name => ONE_READER.test(name));

/** `bb`: a machine of this BB. `key`: the holder of an issued key, or another plugin. `relay`: BB, with an answer from somebody else's pool. */
export type Audience = "bb" | "key" | "relay";

/** `own`: Pooler itself wrote the answer. */
export function returnedHeaders(upstream: Headers, audience: Audience, { own = false } = {}): Headers {
  const connection = named(upstream);
  return without(upstream, name => RESPONSE_DROPPED.has(name) || connection.has(name) ||
    !own && RESPONSE_DROPPED_PREFIXES.some(prefix => name.startsWith(prefix)) ||
    audience !== "bb" && ACCOUNT_NAMES.has(name) || audience === "relay" && ACCOUNT_QUOTA.test(name));
}
