import {agyRoute} from "../agy-wire.js";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { PoolProvider } from "../contracts.js";
import { DEVIN_PROXIED_PATHS, devinMachineToken } from "../devin-adapter.js";
import type { StandalonePool } from "./runtime.js";
import { CURSOR_EXCHANGE_PATH } from "../cursor-adapter.js";
import { CURSOR_RPC_PATH_HEADER, isCursorRpcPath } from "../cursor-rpc.js";
import { VpnRequiredError } from "../vpn-policy.js";
import { readRequestBody, RequestTooLarge } from "../request-limit.js";

const routes = new Map<string, PoolProvider>([
  ["/neuraldeep/v1/chat/completions", "neuraldeep"],
  ["/neuraldeep/v1/models", "neuraldeep"],
  ["/v1/messages", "claude"], ["/v1/messages/count_tokens", "claude"], ["/claude/v1/models", "claude"],
  ["/v1/responses", "codex"], ["/v1/responses/compact", "codex"],
  ["/v1/models", "codex"], ["/v1/images/generations", "codex"], ["/v1/images/edits", "codex"], ["/v1/alpha/search", "codex"],
  ["/kimi/v1/messages", "kimi"], ["/kimi/v1/messages/count_tokens", "kimi"],
  ["/zai/v1/chat/completions", "zai"], ["/opencode-go/v1/chat/completions", "opencode-go"],
  ["/opendesign/v1/chat/completions", "opendesign"], ["/opendesign/v1/responses", "opendesign"],
  ["/opendesign/v1/messages", "opendesign"], ["/opendesign/v1/models", "opendesign"],
  ["/grok/v1/chat/completions", "grok"],
]);
for (const rpcPath of DEVIN_PROXIED_PATHS) {
  routes.set(`/devin/${rpcPath}`, "devin");
  routes.set(`/${rpcPath}`, "devin");
}

export async function listenPool(pool: StandalonePool, options: { port: number; host?: string }) {
  // start() becomes accepting synchronously, then refreshes quotas in the background.
  let backgroundError = false;
  void pool.start().catch(() => { backgroundError = true; });
  const pending = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    controllers.add(controller);
    let finish = () => {};
    const completed = new Promise<void>(resolve => { finish = resolve; });
    pending.add(completed);
    res.once("close", () => { if (!res.writableFinished) controller.abort(); });
    const fail = (status: number, message: string) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: message }));
    };
    try {
      const url = new URL(req.url ?? "/", "http://pool.invalid");
      const cursorPath = url.pathname.startsWith("/cursor/") ? url.pathname.slice("/cursor/".length) : null;
      const cursorExchange = cursorPath === CURSOR_EXCHANGE_PATH;
      const cursorGateway = cursorPath === "rpc";
      const cursorRoute = cursorExchange || cursorGateway || (cursorPath !== null && isCursorRpcPath(cursorPath));
      const agy=agyRoute(url);
      const provider = agy ? 'agy' : cursorRoute ? "cursor" : routes.get(url.pathname);
      const devinCreate = url.pathname === "/agents/devin/sessions" && req.method === "POST";
      const devinSession = /^\/agents\/devin\/sessions\/([A-Za-z0-9_-]{1,160})(\/messages)?$/.exec(url.pathname);
      const devinRoute = devinSession && (devinSession[2] ? req.method === "POST" : req.method === "GET" || req.method === "DELETE");
      const modelMethod = agy ? (agy.kind==='models'?'GET':'POST') : cursorRoute && req.method === "GET" && !cursorExchange ? "GET" : url.pathname.endsWith("/v1/models") ? "GET" : "POST";
      if ((!provider || req.method !== modelMethod) && !devinCreate && !devinRoute) { fail(404, "Unknown pool route."); return; }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      // Authenticate before buffering input, including Anthropic's x-api-key form.
      const credential = headers.get("x-bb-account-pool-token") ?? (provider === "devin" ? devinMachineToken(headers) : headers.get("authorization")?.replace(/^Bearer\s+/i, "")) ?? headers.get("x-api-key") ?? null;
      const client = await pool.tokens.authenticate(credential);
      if (client === null) { fail(401, "Invalid pool token."); return; }
      headers.set("x-bb-account-pool-token", credential!);
      if (cursorGateway && !isCursorRpcPath(headers.get(CURSOR_RPC_PATH_HEADER) ?? "")) { fail(400, "Invalid Cursor RPC path."); return; }
      if (backgroundError) { fail(503, "Pool service unavailable."); return; }
      if (!cursorExchange) await pool.hub.assertNetworkAllowed(provider ?? "devin");
      if (cursorExchange) {
        await readRequestBody(req, req.headers["content-length"]);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ accessToken: credential, refreshToken: credential }));
        return;
      }
      if (devinCreate || devinRoute) {
        const body = await readRequestBody(req, req.headers["content-length"]);
        let input: unknown;
        try { input = body.length ? JSON.parse(new TextDecoder().decode(body)) : undefined; }
        catch { fail(400, "Invalid JSON."); return; }
        const response = devinCreate
          ? await pool.devin.create(client, input, controller.signal)
          : await pool.devin.session(client, devinSession![1], req.method as "GET" | "POST" | "DELETE", input, controller.signal);
        res.writeHead(response.status, { ...Object.fromEntries(response.headers), "cache-control": "no-store" });
        res.end(await response.text());
        return;
      }
      // The hub reads the body itself, once, after the limits of the client. A refusal in the middle
      // of it must still reach the client, so leaving the loop does not close the connection.
      const input = modelMethod === "GET" ? undefined : req.iterator({ destroyOnReturn: false }) as unknown as BodyInit;
      const request = new Request(url, { method: modelMethod, headers, body: input, signal: controller.signal, duplex: "half" } as RequestInit);
      const response = await pool.hub.handle(request, provider!);
      const responseHeaders = Object.fromEntries(response.headers);
      responseHeaders["cache-control"] = "no-store";
      res.writeHead(response.status, responseHeaders);
      if (response.body) await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res);
      else res.end();
    } catch (error) {
      if (error instanceof VpnRequiredError && !res.headersSent && !res.destroyed) {
        res.setHeader("x-bb-pool-error", error.code);
        fail(403, error.message);
        return;
      }
      if (!res.headersSent && !res.destroyed) fail(error instanceof RequestTooLarge ? 413 : 502, error instanceof RequestTooLarge ? "Request too large." : "Pool request failed.");
      else res.destroy();
    } finally {
      controllers.delete(controller);
      pending.delete(completed);
      finish();
    }
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address() as { port: number; address: string };
  return {
    url: `http://${address.address.includes(":") ? `[${address.address}]` : address.address}:${address.port}`,
    async close() {
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      for (const controller of controllers) controller.abort();
      server.closeAllConnections();
      await Promise.all(pending);
      await pool.close();
      await closed;
    },
  };
}
