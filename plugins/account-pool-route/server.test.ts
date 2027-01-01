import { Plugins } from "@get-bb/plugin";
import { HttpError } from "@get-bb/plugin/server";
import { expect, it, vi } from "vitest";
import { PoolRoute } from "./contract.js";
import plugin, { FORWARDED_ROUTE, POOL_ID, UPDATE_POOL } from "./server.js";

type Route = (input: { api: "anthropic-messages" | "openai-codex-responses" }, call: { plugin: string; signal: AbortSignal }) => Promise<unknown>;
type Options = { method: string; outputSchema: { parse(value: unknown): unknown } };

/** The entry as BB applies it, with a stand-in for the pool behind BB's own call. */
function start(pool: (method: string) => unknown) {
  const callRpc = vi.fn(async (_id: string, { method, outputSchema }: Options) => outputSchema.parse(await pool(method)));
  let route: Route | undefined;
  void plugin.apply({ plugins: { callRpc }, provide: (service: unknown, own: { route: Route }) => { expect(service).toBe(PoolRoute); route = own.route; } } as never);
  return { callRpc, route: route! };
}
/** As the call fails in BB 0.52.1 and 0.52.2: the answer of the server, with its code. */
const answer = (status: number, code: string) => new HttpError({ status, code, message: "synthetic", body: { ok: false, error: { code, message: "synthetic" } } });
const { signal } = new AbortController();
const ROUTED = { kind: "routed", baseUrl: "http://127.0.0.1:1/pool", token: "fixture" };
const HARNESS = { plugin: "bb--harness", signal };
const claude = { api: "anthropic-messages" } as const;

it("provides the service that bb harness looks for, and needs nothing but calls to plugins", () => {
  expect(plugin.provides.map(({ id }) => id)).toEqual(["account-pool/route"]);
  expect(plugin.inject).toEqual([Plugins]);
});

it("passes on the plugin that asked, for both APIs", async () => {
  const f = start(() => ROUTED);
  for (const api of ["anthropic-messages", "openai-codex-responses"] as const) {
    await expect(f.route({ api }, HARNESS)).resolves.toEqual(ROUTED);
    expect(f.callRpc).toHaveBeenLastCalledWith(POOL_ID, expect.objectContaining({ method: FORWARDED_ROUTE, input: { api, plugin: "bb--harness" }, signal }));
  }
  // The name is the contract with the pool, which keeps the same one in its src/plugin-route.ts.
  expect([POOL_ID, FORWARDED_ROUTE]).toEqual(["account-pool-balanced", "account-pool-balanced.v1.forwardedRoute"]);
  await expect(start(() => ({ kind: "unavailable" })).route(claude, HARNESS)).resolves.toEqual({ kind: "unavailable" });
});

it("does not ask the pool for a person, the CLI or an agent", async () => {
  const f = start(() => ROUTED);
  await expect(f.route(claude, { plugin: "bb", signal })).rejects.toMatchObject({ code: "forbidden" });
  expect(f.callRpc).not.toHaveBeenCalled();
});

it("asks for an update of an older pool and never takes a route of its own from it", async () => {
  // Pooler 0.4.207 knows only the method for everyone, which answers for the plugin that calls.
  const f = start(method => {
    if (method === "account-pool.v1.route") return ROUTED;
    throw answer(404, "unknown_method");
  });
  await expect(f.route(claude, HARNESS)).rejects.toMatchObject({ code: "conflict", message: UPDATE_POOL });
  expect(f.callRpc).toHaveBeenCalledTimes(1);
});

it("leaves every other error as it is", async () => {
  const off = answer(503, "plugin_not_running");
  await expect(start(() => { throw off; }).route(claude, HARNESS)).rejects.toBe(off);
  await expect(start(() => ({ kind: "routed", token: "fixture" })).route(claude, HARNESS)).rejects.toThrow();
});
