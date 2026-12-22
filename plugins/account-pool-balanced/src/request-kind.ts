import type { PoolProvider } from "./contracts.js";
import { CURSOR_PROXIED_PATHS } from "./cursor-adapter.js";
import { CURSOR_RPC_PATH_HEADER } from "./cursor-rpc.js";
import { DEVIN_PROXIED_PATHS } from "./devin-adapter.js";

const CURSOR_RUNS = ["agent.v1.AgentService/Run", "agent.v1.AgentService/RunSSE", "agent.v1.AgentService/RunPoll"];
const DEVIN_CHAT = "exa.api_server_pb.ApiServerService/GetChatMessage";

/** The Cursor method the adapter will call: named by the gateway header or by the mounted path. */
export function cursorRpc(request: Request): string | undefined {
  return request.headers.get(CURSOR_RPC_PATH_HEADER) ?? new URL(request.url).pathname.split("/cursor/")[1];
}

/** Only known control methods. An unknown one is treated as a run. */
export function isCursorControl(request: Request): boolean {
  const rpc = cursorRpc(request);
  return rpc !== undefined && CURSOR_PROXIED_PATHS.includes(rpc) && !CURSOR_RUNS.includes(rpc);
}

export function isTokenCount(request: Request): boolean {
  return /\/v1\/messages\/count_tokens$/u.test(new URL(request.url).pathname);
}

/** Whether a request may spend quota: everything not known to be a catalog, a token count or a control call. */
export function isModelRequest(request: Request, provider: PoolProvider): boolean {
  if (provider === "cursor") return !isCursorControl(request);
  const { pathname } = new URL(request.url);
  if (provider === "devin") return !DEVIN_PROXIED_PATHS.some(path => path !== DEVIN_CHAT && pathname.endsWith(`/${path}`));
  if (provider === "grok" && /\/grok\/v1\/(?:settings|feedback\/config|user)$/u.test(pathname)) return false;
  return !pathname.endsWith("/models") && !isTokenCount(request);
}
