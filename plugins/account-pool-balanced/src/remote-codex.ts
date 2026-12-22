import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";
import { codexRelay } from "./codex-relay.js";
import type { PoolMaintenance } from "./maintenance.js";
import { readPrivateJson, writePrivateJson } from "./private-file.js";
import type { RemoteCodexInput, RemoteCodexPin } from "./rpc.js";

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
    const saved = stored.parse(await readPrivateJson(file, 4096));
    if (pin && matches(pin, saved)) token = saved.token;
  } catch (error) {
    // Removing the pin alone must not silently restore local authentication.
    if (raw === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
  }

  let writing = false;
  const relay = codexRelay({
    base, send, now, maintenance,
    target: () => pin && token ? { url: pin.url, token } : null,
    permits: ctx => !!pin && !!token && ctx.hostId === pin.hostId &&
      (ctx.projectId === pin.projectId || (ctx.projectId == null && ctx.threadId == null)),
  });
  async function save(input: RemoteCodexInput) {
    if (!pin || !matches(pin, input) || writing) throw Error("Remote destination unavailable.");
    writing = true;
    try {
      const next = stored.parse(input);
      await writePrivateJson(file, next);
      token = next.token;
      relay.invalidate();
      return null;
    } catch { throw Error("Cannot save remote credential."); }
    finally { writing = false; }
  }

  return {
    env: relay.env, ready: relay.ready, relay: relay.relay, admitting: relay.admitting, save,
    refusal: () => "Remote Codex unavailable for this project or machine.",
    status: () => ({ pin, configured: token !== null }),
    dispose() { token = null; relay.invalidate(); },
  };
}
