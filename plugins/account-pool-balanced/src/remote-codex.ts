import { randomBytes, randomUUID } from "node:crypto";
import { lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";
import { POOL_TOKEN_HEADER } from "./contracts.js";
import type { PoolMaintenance } from "./maintenance.js";
import type { RemoteCodexInput, RemoteCodexPin } from "./rpc.js";

type Context = { hostId: string; projectId?: string | null; threadId?: string | null };
const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const destination = z.object({
  hostId: id, projectId: id,
  url: z.string().max(512).refine(raw => {
    if (!URL.canParse(raw)) return false;
    const url = new URL(raw);
    // The origin excludes userinfo and the pathname excludes query and fragment.
    return url.protocol === "https:" && url.origin + url.pathname === raw &&
      url.hostname.includes(".") && !url.hostname.endsWith(".") && !isIP(url.hostname) && !url.hostname.endsWith(".localhost") &&
      /^\/(?:[A-Za-z0-9_-]+\/)*v1$/.test(url.pathname);
  }),
}).strict();
const stored = destination.extend({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const matches = (a: RemoteCodexPin, b: RemoteCodexPin) =>
  a.url === b.url && a.hostId === b.hostId && a.projectId === b.projectId;

const prefix = "/remote-codex/v1";
const unavailable = (status = 503) => Response.json(
  { error: { message: "Remote Codex unavailable." } }, { status, headers: { "cache-control": "no-store" } });

export function remotePinFromEnv(): unknown {
  const { BB_POOL_REMOTE_CODEX_URL: url, BB_POOL_REMOTE_CODEX_PROJECT: projectId,
    BB_POOL_REMOTE_CODEX_HOST: hostId } = process.env;
  return [url, projectId, hostId].every(v => v === undefined) ? undefined : { url, projectId, hostId };
}

// One dedicated BB client. The trust anchor comes from the server operator,
// never from a prompt, request, thread environment or settings RPC.
export async function remoteCodexClient(raw: unknown, directory: string, base: string,
  send: typeof fetch, now: () => number, maintenance: PoolMaintenance) {
  const file = path.join(directory, "remote-codex.json");
  const parsed = destination.safeParse(raw);
  const pin = parsed.success ? parsed.data : null;
  let token: string | null = null;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 4096 || info.nlink !== 1 ||
        (process.platform !== "win32" && (info.mode & 0o077))) throw Error("Unsafe credential file.");
    const saved = stored.parse(JSON.parse(await readFile(file, "utf8")));
    if (pin && matches(pin, saved)) token = saved.token;
  } catch (error) {
    // Removing the pin alone must not silently restore local authentication.
    if (raw === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
  }

  let generation = new AbortController();
  let writing = false;
  const denied = randomBytes(32).toString("base64url");
  const handles = new Map<string, { expires: number; scope: string; catalog: boolean }>();
  function invalidate() {
    handles.clear();
    generation.abort();
    generation = new AbortController();
  }
  async function save(input: RemoteCodexInput) {
    if (!pin || !matches(pin, input) || writing) throw Error("Remote destination unavailable.");
    writing = true;
    const temporary = file + "." + randomUUID();
    try {
      const next = stored.parse(input);
      await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      await rename(temporary, file);
      token = next.token;
      invalidate();
      return null;
    } catch {
      await unlink(temporary).catch(() => {});
      throw Error("Cannot save remote credential.");
    } finally { writing = false; }
  }

  function permits(ctx: Context) {
    return pin && token && ctx.hostId === pin.hostId &&
      (ctx.projectId === pin.projectId || (ctx.projectId == null && ctx.threadId == null));
  }

  function env(ctx: Context) {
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
      { name: "CODEX_OPENAI_BASE_URL", value: { serverPath: base + prefix }, reason: "Remote Codex relay" },
      { name: "CODEX_POOL_AUTH_TOKEN", value: handle, reason: "Temporary Codex relay access" },
    ];
  }

  // Count admitted work across the asynchronous network check. NetworkFlights
  // owns the response stream once the headers arrive.
  let admitting = 0;
  async function remote(route: string, req?: Request, deadline?: AbortSignal) {
    if (!pin || !token || maintenance.nativeAdmission !== "open") return unavailable();
    const current = generation;
    const signal = AbortSignal.any([current.signal, deadline ?? AbortSignal.timeout(route === "/models" ? 5000 : 1_800_000),
      ...(req ? [req.signal] : [])]);
    try {
      const method = route === "/models" ? "GET" : "POST";
      const url = new URL(pin.url + route);
      const headers = new Headers({ authorization: "Bearer " + token });
      if (req) {
        const version = new URL(req.url).searchParams.get("client_version");
        if (method === "GET" && version && /^[a-zA-Z0-9._-]{1,64}$/.test(version))
          url.searchParams.set("client_version", version);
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
        if (current === generation && response.status === 401) invalidate();
        return unavailable(response.status >= 400 && response.status <= 599 ? response.status : 502);
      }
      const outgoing = new Headers({ "content-type": type, "cache-control": "no-store" });
      const state = response.headers.get("x-codex-turn-state");
      if (state) outgoing.set("x-codex-turn-state", state);
      return new Response(response.body, { status: response.status, headers: outgoing });
    } catch { return unavailable(); }
  }

  async function ready(ctx: Context) {
    if (!permits(ctx)) return false;
    const current = generation;
    // Stay inside BB's five-second health budget even if policy admission stalls.
    const deadline = AbortSignal.timeout(4000);
    const probe = async () => {
      const response = await remote("/models", undefined, deadline);
      if (!response.ok || !response.body) return false;
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 4 * 1024 * 1024) return false;
          chunks.push(part.value);
        }
        const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        return current === generation && Array.isArray(data?.models) &&
          data.models.some((entry: { slug?: unknown }) => typeof entry?.slug === "string" && entry.slug.trim().length > 0);
      } finally { void reader.cancel().catch(() => {}); }
    };
    return Promise.race([probe().catch(() => false), new Promise<boolean>(resolve =>
      deadline.addEventListener("abort", () => resolve(false), { once: true }))]);
  }

  return {
    env, ready, save,
    admitting: () => admitting,
    status: () => ({ pin, configured: token !== null }),
    dispose() { token = null; invalidate(); },
    async relay(req: Request, route: "/models" | "/responses" | "/responses/compact") {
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
