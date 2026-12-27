import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "./server.js";

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

/** BB runs a service in a context that names its registration. Whatever is opened there keeps that context. */
const serviceContext = new AsyncLocalStorage<object>();
/** Connections of BB that were opened for a call of a service and stay in use after the plugin is gone. */
const connections: AsyncResource[] = [];

/** One version of the plugin from its start to its unloading. Only a weak reference to its API is returned. */
async function version(): Promise<WeakRef<object>> {
  type Service = Parameters<BbPluginApi["background"]["service"]>[1];
  const data = new Map<string, unknown>([["permanent-migration-v1", true]]);
  const services: Service[] = [];
  const disposers: (() => unknown)[] = [];
  let cli: { run: (args: string[], context: { signal: AbortSignal }) => Promise<{ exitCode?: number }> } | undefined;
  const bb = {
    settings: { define: (defs: Record<string, { default: unknown }>) => ({
      get: async () => Object.fromEntries(Object.entries(defs).map(([key, value]) => [key, value.default])),
    }) },
    storage: { kv: { get: async (key: string) => data.get(key), set: async (key: string, value: unknown) => { data.set(key, value); } } },
    background: { service: (_name: string, service: Service) => { services.push(service); } },
    cli: { register: (command: typeof cli) => { cli = command; } },
    onDispose: (dispose: () => unknown) => { disposers.push(dispose); },
    log: { info() {}, warn() {}, error() {} },
    sdk: {
      threads: { list: async () => [], experimental_listPluginMetadata: async () => ({ threads: [] }) },
      plugins: { callRpc: async ({ outputSchema }: { outputSchema: { parse: (value: unknown) => unknown } }) => outputSchema.parse({ automations: [] }) },
    },
  } as unknown as BbPluginApi;
  await plugin(bb);
  expect(services).toHaveLength(1);
  const service = services[0]!;
  const record = { start: service.start.bind(service) };
  const controller = new AbortController();
  const running = serviceContext.run({ service: { record } }, () => {
    connections.push(new AsyncResource("connection"));
    return record.start(controller.signal);
  });
  await vi.waitFor(() => { expect(data.get("last-child-sweep-hour")).toBeTruthy(); });
  expect((await cli!.run(["status"], { signal: controller.signal })).exitCode).toBe(0);
  controller.abort();
  await running;
  for (const dispose of disposers) await dispose();
  return new WeakRef(bb);
}

it("leaves nothing of an unloaded version in memory", async () => {
  const released = await version();
  // Finalizers let go of some objects only in the next round. A look at the weak reference in between would hold its target.
  for (let round = 0; round < 6; round++) {
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    collectGarbage();
  }
  expect(connections).toHaveLength(1);
  expect(released.deref() === undefined).toBe(true);
});
