import { randomBytes } from "node:crypto";
import { forwardRequestHeaders, returnedHeaders, sharedReadHeaders } from "./forward-headers.js";
import { POOL_TOKEN_HEADER } from "./contracts.js";
import { linkSignals, type LinkedSignal } from "./linked-signal.js";
import { PoolMaintenanceError, type PoolMaintenance } from "./maintenance.js";
import { VpnRequiredError } from "./network-errors.js";
import { guardUnreadable } from "./network-flights.js";
import { releaseAfter } from "./request-limit.js";
import { CLIENT_VERSION } from "./subscription-wire.js";

export type RelayContext = { hostId: string; projectId?: string | null; threadId?: string | null };
export type RelayTarget = { url: string; token: string };
export const RELAY_PREFIX = "/remote-codex/v1";
export const RELAY_ROUTES = ["/models", "/responses", "/responses/compact"] as const;
export type RelayRoute = (typeof RELAY_ROUTES)[number];
export const CATALOG_MAX_BYTES = 4 * 1024 * 1024;

const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const CATALOG_TTL_MS = 5 * 60 * 1000;
const MAX_HANDLES = 4096;
// Stay inside BB's five-second health budget even if policy admission stalls.
const HEALTH_BUDGET_MS = 4000;
// BB gives a dispatch hook ten seconds in total, and the retry journal may need 1.5 of them after this check.
const DISPATCH_BUDGET_MS = 8000;
const DISPATCH_FIRST_PROBE_MS = 5000;
const DISPATCH_RETRY_DELAY_MS = 300;
/** How long a good answer lets turns start while the pool is only slow or briefly unreachable. */
const RECENT_SUCCESS_MS = 10 * 60 * 1000;
/** The pool or the way to it is busy or restarting: a second try may help at once. */
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([499, 502, 503, 504]);
/** `busy` is not worth a second try, but like `transient` it says nothing about the credential. */
const probeFailure = (status: number): Probe => TRANSIENT_STATUSES.has(status) ? "transient"
  : status === 408 || status === 429 || status >= 500 ? "busy" : "refused";
/** VPN Guard or the VPN requirement refused. A Guard that gave no answer refused nothing: `send` asks it again for every request. */
const networkRefusal = (error: unknown) => error instanceof VpnRequiredError && !guardUnreadable(error);
/** A refusal by this BB itself is final. A timeout or a lost connection is not. */
const transientError = (error: unknown) => !(networkRefusal(error) || error instanceof PoolMaintenanceError);
type Probe = "ready" | "transient" | "busy" | "refused";
export type ReadyOptions = {
  /** A turn is about to start: there is time for a second try. */
  dispatch?: boolean;
  budgetMs?: number;
};
/** `tolerated`: no answer now, but this same connection worked recently. The request itself still goes to that pool alone. */
export type Readiness = "ready" | "tolerated" | "refused";
type Lease = { scope: string; ctx: Readonly<RelayContext>; expires: number };

const ERROR_BODY = { error: { message: "Remote Codex unavailable." } };
const unavailable = (status = 503, headers = new Headers()) => {
  headers.delete("content-type");
  headers.set("cache-control", "no-store");
  return Response.json(ERROR_BODY, { status, headers });
};

/** The whole body as text, or null once it exceeds the limit. */
export async function readBounded(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) return null;
      chunks.push(part.value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally { void reader.cancel().catch(() => {}); }
}

/** Node passes the client's leaving on only while its Request exists: keep it until the body ends, fails or is cancelled. */
function heldUntilDone(response: Response, { signal, release }: LinkedSignal, req?: Request): Response {
  const held = new Set([req]);
  return releaseAfter(response, signal, () => { held.clear(); release(); });
}

/**
 * Local Codex reaches one external pool through this server. The BB bridge gets a temporary handle,
 * never the pool credential. Who may use the target, and which target it is, belongs to the caller.
 */
export function codexRelay({ base, send, now, maintenance, target, permits, rejected, accepted, catalogVersion }: {
  base: string; send: typeof fetch; now: () => number; maintenance: PoolMaintenance;
  target: () => RelayTarget | null;
  permits: (ctx: RelayContext) => boolean;
  /** The pool answered 401: every handle is already revoked. */
  rejected?: () => void;
  /** The pool served a request with the current credential. */
  accepted?: () => void;
  /** Added to catalog requests that carry no client version, until a local Codex reports its own. */
  catalogVersion?: string;
}) {
  let generation = new AbortController();
  let version = catalogVersion ?? null;
  const denied = randomBytes(32).toString("base64url");
  // Map iteration order is LRU, including when several uses share a timestamp.
  const handles = new Map<string, Lease>();
  const byScope = new Map<string, string>();
  /** The last good answer, until the pool or this BB refuses the connection. An interruption is no refusal. */
  let confirmed: (RelayTarget & { at: number }) | null = null;
  function confirm({ url, token }: RelayTarget) {
    confirmed = { url, token, at: now() };
    accepted?.();
  }
  function distrust() { confirmed = null; }

  function invalidate() {
    distrust();
    handles.clear();
    byScope.clear();
    generation.abort();
    generation = new AbortController();
  }

  const closed = new AbortController();
  /** For a plugin stop: revoke every handle but let the open responses finish. */
  function close() {
    handles.clear();
    byScope.clear();
    closed.abort();
  }

  function remove(key: string, lease: Lease) {
    handles.delete(key);
    byScope.delete(lease.scope);
  }

  function authorized(key: string): Lease | undefined {
    const lease = handles.get(key);
    if (!lease) return;
    if (lease.expires <= now() || !permits(lease.ctx)) {
      remove(key, lease);
      return;
    }
    return lease;
  }

  function touch(key: string, lease: Lease, at: number, environment: boolean) {
    // A session process can outlive its only environment contribution.
    // Catalog reads update recency but only a new env renews their TTL.
    if (lease.ctx.threadId) lease.expires = at + SESSION_IDLE_MS;
    else if (environment) lease.expires = at + CATALOG_TTL_MS;
    handles.delete(key);
    handles.set(key, lease);
  }

  function issue({hostId, projectId, threadId}: RelayContext) {
    const at = now();
    const ctx = Object.freeze({hostId, projectId, threadId});
    const scope = JSON.stringify([hostId, projectId, threadId]);
    const allowed = permits(ctx);
    const key = byScope.get(scope);
    if (key) {
      const previous = handles.get(key)!;
      if (allowed && previous.expires > at) {
        touch(key, previous, at, true);
        return key;
      }
      remove(key, previous);
    }
    if (!allowed) return denied;
    if (handles.size >= MAX_HANDLES) {
      // Catalog and session deadlines differ, so expiry does not follow LRU order.
      for (const [id, lease] of handles) if (lease.expires <= at) remove(id, lease);
      if (handles.size >= MAX_HANDLES) {
        const [id, lease] = handles.entries().next().value!;
        remove(id, lease);
      }
    }
    const handle = randomBytes(32).toString("base64url");
    byScope.set(scope, handle);
    touch(handle, { scope, ctx, expires: 0 }, at, true);
    return handle;
  }

  function env(ctx: RelayContext) {
    // BB drops failed contributions. Even a denied launch gets a nonempty
    // pair pointing to the rejecting route instead of local Codex OAuth.
    const handle = issue(ctx);
    return [
      { name: "CODEX_OPENAI_BASE_URL", value: { serverPath: base + RELAY_PREFIX }, reason: "Remote Codex relay" },
      { name: "CODEX_POOL_AUTH_TOKEN", value: handle, reason: "Temporary Codex relay access" },
    ];
  }

  // Count admitted work across the asynchronous network check. NetworkFlights
  // owns the response stream once the headers arrive.
  let admitting = 0;
  async function remote(route: RelayRoute, req?: Request, deadline?: AbortSignal, admitted?: () => void) {
    const failed = (status = 503, failure: Probe = "refused", headers?: Headers) => ({ response: unavailable(status, headers), failure });
    const pool = target();
    if (!pool || maintenance.nativeAdmission !== "open") return failed();
    const current = generation;
    const link = linkSignals(current.signal, deadline ?? AbortSignal.timeout(route === "/models" ? 5000 : 1_800_000), req?.signal);
    const { signal } = link;
    let delivered = false;
    try {
      const method = route === "/models" ? "GET" : "POST";
      const url = new URL(pool.url + route);
      const kept = req ? forwardRequestHeaders(req.headers) : new Headers();
      const headers = method === "GET" ? sharedReadHeaders(kept) : kept;
      headers.set("authorization", "Bearer " + pool.token);
      if (method === "GET") {
        const reported = req ? new URL(req.url).searchParams.get("client_version") : null;
        const known = reported && CLIENT_VERSION.test(reported) ? reported : null;
        if (known && version) version = known;
        if (known ?? version) url.searchParams.set("client_version", (known ?? version)!);
      }
      const upload = method === "POST" ? { body: req!.body, duplex: "half" } : {};
      signal.throwIfAborted();
      admitted?.();
      let response: Response;
      admitting++;
      try {
        response = await send(url.href, { method, headers, ...upload, signal, redirect: "error", credentials: "omit" });
      } finally { admitting--; }
      const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
      if (current !== generation || !response.ok ||
          !(type === "application/json" || (route === "/responses" && type === "text/event-stream"))) {
        void response.body?.cancel().catch(() => {});
        if (current === generation) {
          if (response.status === 401) { invalidate(); rejected?.(); }
          // A foreign page or a ban. Other replies are about one request or a passing state.
          else if (req && (response.ok || response.status === 403)) distrust();
        }
        return failed(response.status >= 400 && response.status <= 599 ? response.status : 502, response.ok ? "refused" : probeFailure(response.status),
          // The text of a refusal may name the account. Its headers say when to come back.
          response.ok ? undefined : returnedHeaders(response.headers, "relay"));
      }
      // A probe also reads the catalog before it counts as a success.
      if (req) confirm(pool);
      const outgoing = returnedHeaders(response.headers, "relay");
      outgoing.set("cache-control", "no-store");
      const answer = new Response(response.body, { status: response.status, headers: outgoing });
      const held = heldUntilDone(answer, link, req);
      delivered = true;
      return { response: held, failure: null };
    } catch (error) {
      if (current === generation && networkRefusal(error)) distrust();
      return failed(503, transientError(error) ? "transient" : "refused");
    } finally { if (!delivered) link.release(); }
  }

  /** One catalog read. The network check inside `send` does not take the signal, so the deadline is raced as well. */
  async function probe(deadline: AbortSignal): Promise<Probe> {
    const current = generation;
    const pool = target();
    const read = async (): Promise<Probe> => {
      const { response, failure } = await remote("/models", undefined, deadline);
      if (failure) return failure;
      let body: string | null;
      try { body = await readBounded(response, CATALOG_MAX_BYTES); }
      catch (error) { return transientError(error) ? "transient" : "refused"; }
      const models: unknown = body === null ? null : JSON.parse(body)?.models;
      return Array.isArray(models) && models.some((entry: { slug?: unknown }) =>
        typeof entry?.slug === "string" && entry.slug.trim().length > 0) ? "ready" : "refused";
    };
    const result = await Promise.race([read().catch((): Probe => "refused"), new Promise<Probe>(resolve =>
      deadline.addEventListener("abort", () => resolve("transient"), { once: true }))]);
    // An answer to a replaced credential says nothing about the current one.
    if (current !== generation || !pool) return "refused";
    if (result === "ready") confirm(pool);
    else if (result === "refused" && maintenance.nativeAdmission === "open") distrust();
    return result;
  }

  async function check(ctx: RelayContext, { dispatch = false, budgetMs = dispatch ? DISPATCH_BUDGET_MS : HEALTH_BUDGET_MS }: ReadyOptions = {}): Promise<Readiness> {
    if (!permits(ctx)) return "refused";
    const current = generation;
    const deadline = AbortSignal.timeout(budgetMs);
    let result = await probe(dispatch ? AbortSignal.timeout(DISPATCH_FIRST_PROBE_MS) : deadline);
    if (dispatch && result === "transient") {
      await new Promise(resolve => { setTimeout(resolve, DISPATCH_RETRY_DELAY_MS); });
      if (current !== generation) return "refused";
      result = await probe(deadline);
    }
    if (result === "ready" || result === "refused") return result;
    const pool = target();
    const recent = confirmed && now() - confirmed.at < RECENT_SUCCESS_MS && pool?.url === confirmed.url && pool.token === confirmed.token;
    return recent && current === generation && permits(ctx) && maintenance.nativeAdmission === "open" ? "tolerated" : "refused";
  }

  return {
    env, check, invalidate, close,
    ready: async (ctx: RelayContext, options?: ReadyOptions) => await check(ctx, options) !== "refused",
    admitting: () => admitting,
    catalogVersion: () => version,
    async relay(req: Request, route: RelayRoute) {
      const key = req.headers.get(POOL_TOKEN_HEADER) ?? req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
      if (!key) return unavailable(401);
      const lease = authorized(key);
      if (!lease) return unavailable(401);
      if (!lease.ctx.threadId && route !== "/models") return unavailable(403);
      if (maintenance.nativeAdmission !== "open") {
        // Only authenticated requests may occupy an upgrade waiter. A parked
        // request must never inherit the next credential on rotation.
        const { signal, release } = linkSignals(req.signal, generation.signal, closed.signal, maintenance.signal);
        try {
          for (let held = maintenance.waitForUpgrade(signal); held; held = maintenance.waitForUpgrade(signal)) {
            await held;
          }
          signal.throwIfAborted();
        } catch { return unavailable(handles.has(key) ? 503 : 401); } finally { release(); }
        if (authorized(key) !== lease) return unavailable(401);
      }
      return (await remote(route, req, undefined, () => touch(key, lease, now(), false))).response;
    },
  };
}
export type CodexRelay = ReturnType<typeof codexRelay>;
