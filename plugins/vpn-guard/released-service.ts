import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Service = Parameters<BbPluginApi["background"]["service"]>[1];

/**
 * Registers a service that lets go of the plugin when the plugin is unloaded. BB keeps the
 * registration for as long as any timer or connection opened while the service ran is alive,
 * also one that BB itself opened for a call of its API and goes on using. Without this, such a
 * connection keeps the whole previous version in memory.
 */
export function releasedService(bb: BbPluginApi, name: string, service: Service): void {
  let current: Service | null = service;
  bb.onDispose(() => { current = null; });
  bb.background.service(name, { start: async signal => { await current?.start(signal); } });
}
