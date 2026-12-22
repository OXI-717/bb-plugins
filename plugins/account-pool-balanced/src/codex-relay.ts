import { randomBytes } from "node:crypto";
import { POOL_TOKEN_HEADER } from "./contracts.js";
import type { PoolMaintenance } from "./maintenance.js";
import { CLIENT_VERSION } from "./subscription-wire.js";

export type RelayContext = { hostId: string; projectId?: string | null; threadId?: string | null };
export type RelayTarget = { url: string; token: string };
export const RELAY_PREFIX = "/remote-codex/v1";
export const RELAY_ROUTES = ["/models", "/responses", "/responses/compact"] as const;
export type RelayRoute = (typeof RELAY_ROUTES)[number];
export const CATALOG_MAX_BYTES = 4 * 1024 * 1024;

const unavailable = (status = 503) => Response.json(
  { error: { message: "Remote Codex unavailable." } }, { status, headers: { "cache-control": "no-store" } });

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

/**
 * Local Codex reaches one external pool through this server. The BB bridge gets a temporary handle,
 * never the pool credential. Who may use the target, and which target it is, belongs to the caller.
 */
export function codexRelay({ base, send, now, maintenance, target, permits, rejected, catalogVersion }: {
  base: string; send: typeof fetch; now: () => number; maintenance: PoolMaintenance;
  target: () => RelayTarget | null;
  permits: (ctx: RelayContext) => boolean;
  /** The pool answered 401: every handle is already revoked. */
  rejected?: () => void;
  /** Added to catalog requests that carry no client version, until a local Codex reports its own. */
  catalogVersion?: string;
}) {
  let generation = new AbortController();
  let version = catalogVersion ?? null;
  const denied = randomBytes(32).toString("base64url");
  const handles = new Map<string, { expires: number; scope: string; catalog: boolean }>();
  function invalidate() {
    handles.clear();
    generation.abort();
    generation = new AbortController();
  }

  function env(ctx: RelayContext) {
    // BB drops failed contributions. Even a denied launch gets a nonempty
    // pair pointing to the rejecting route instead of local Codex OAuth.
    let handle = denied;
    const at = now();
    // BB fingerprints catalog and session environments. Reuse an unexpired
    // handle only in the same context, without extending its lifetime.
    const scope = JSON.stringify([ctx.hostId, ctx.projectId, ctx.threadId]);
    for (const [key, lease] of handles) {
      if (lease.expires <= at) handles.delete(key);
      else if (lease.scope === scope) handle = key;
    }
    if (handle === denied && permits(ctx) && handles.size < 4096) {
      handle = randomBytes(32).toString("base64url");
      handles.set(handle, { scope, expires: at + 300_000, catalog: !ctx.threadId });
    }
    return [
      { name: "CODEX_OPENAI_BASE_URL", value: { serverPath: base + RELAY_PREFIX }, reason: "Remote Codex relay" },
      { name: "CODEX_POOL_AUTH_TOKEN", value: handle, reason: "Temporary Codex relay access" },
    ];
  }

  // Count admitted work across the asynchronous network check. NetworkFlights
  // owns the response stream once the headers arrive.
  let admitting = 0;
  async function remote(route: RelayRoute, req?: Request, deadline?: AbortSignal) {
    const pool = target();
    if (!pool || maintenance.nativeAdmission !== "open") return unavailable();
    const current = generation;
    const signal = AbortSignal.any([current.signal, deadline ?? AbortSignal.timeout(route === "/models" ? 5000 : 1_800_000),
      ...(req ? [req.signal] : [])]);
    try {
      const method = route === "/models" ? "GET" : "POST";
      const url = new URL(pool.url + route);
      const headers = new Headers({ authorization: "Bearer " + pool.token });
      if (method === "GET") {
        const reported = req ? new URL(req.url).searchParams.get("client_version") : null;
        const known = reported && CLIENT_VERSION.test(reported) ? reported : null;
        if (known && version) version = known;
        if (known ?? version) url.searchParams.set("client_version", (known ?? version)!);
      }
      if (req) {
        for (const name of ["accept", "content-type", "content-encoding", "originator", "openai-beta",
          "session-id", "session_id", "thread-id", "x-codex-turn-state", "x-codex-turn-metadata"]) {
          const value = req.headers.get(name);
          if (value) headers.set(name, value);
        }
      }
      const upload = method === "POST" ? { body: req!.body, duplex: "half" } : {};
      signal.throwIfAborted();
      let response: Response;
      admitting++;
      try {
        response = await send(url.href, { method, headers, ...upload, signal, redirect: "error", credentials: "omit" });
      } finally { admitting--; }
      const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
      if (current !== generation || !response.ok ||
          !(type === "application/json" || (route === "/responses" && type === "text/event-stream"))) {
        void response.body?.cancel().catch(() => {});
        if (current === generation && response.status === 401) { invalidate(); rejected?.(); }
        return unavailable(response.status >= 400 && response.status <= 599 ? response.status : 502);
      }
      const outgoing = new Headers({ "content-type": type, "cache-control": "no-store" });
      const state = response.headers.get("x-codex-turn-state");
      if (state) outgoing.set("x-codex-turn-state", state);
      return new Response(response.body, { status: response.status, headers: outgoing });
    } catch { return unavailable(); }
  }

  async function ready(ctx: RelayContext) {
    if (!permits(ctx)) return false;
    const current = generation;
    // Stay inside BB's five-second health budget even if policy admission stalls.
    const deadline = AbortSignal.timeout(4000);
    const probe = async () => {
      const response = await remote("/models", undefined, deadline);
      const body = response.ok ? await readBounded(response, CATALOG_MAX_BYTES) : null;
      if (body === null) return false;
      const data = JSON.parse(body);
      return current === generation && Array.isArray(data?.models) &&
        data.models.some((entry: { slug?: unknown }) => typeof entry?.slug === "string" && entry.slug.trim().length > 0);
    };
    return Promise.race([probe().catch(() => false), new Promise<boolean>(resolve =>
      deadline.addEventListener("abort", () => resolve(false), { once: true }))]);
  }

  return {
    env, ready, invalidate,
    admitting: () => admitting,
    catalogVersion: () => version,
    async relay(req: Request, route: RelayRoute) {
      const key = req.headers.get(POOL_TOKEN_HEADER) ?? req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
      const lease = key && handles.get(key);
      if (!lease || lease.expires <= now()) return unavailable(401);
      if (lease.catalog && route !== "/models") return unavailable(403);
      if (maintenance.nativeAdmission !== "open") {
        // Only authenticated requests may occupy an upgrade waiter. A parked
        // request must never inherit the next credential on rotation.
        const signal = AbortSignal.any([req.signal, generation.signal, maintenance.signal]);
        try {
          for (let held = maintenance.waitForUpgrade(signal); held; held = maintenance.waitForUpgrade(signal)) {
            await held;
          }
          signal.throwIfAborted();
        } catch { return unavailable(handles.has(key) ? 503 : 401); }
        if (handles.get(key) !== lease || lease.expires <= now()) return unavailable(401);
      }
      return remote(route, req);
    },
  };
}
export type CodexRelay = ReturnType<typeof codexRelay>;
