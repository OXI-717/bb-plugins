import type { PoolProvider } from "./contracts.js";

/** Another plugin of this BB, as an owner of a pool key. It stands where the id of a machine stands. */
const PREFIX = "plugin-";
const PLUGIN_ID = /^[A-Za-z0-9_-]{1,120}$/u;

export const pluginPrincipal = (pluginId: string): string | null => PLUGIN_ID.test(pluginId) ? PREFIX + pluginId : null;
export const isPluginPrincipal = (hostId: string): boolean => hostId.startsWith(PREFIX);
export const pluginIdOf = (principal: string): string => principal.slice(PREFIX.length);

/** The APIs that a plugin can ask a route for. Its key opens nothing else. */
export const ROUTED_APIS = {
  "anthropic-messages": "claude",
  "openai-codex-responses": "codex",
} as const satisfies Record<string, PoolProvider>;
export type RoutedApi = keyof typeof ROUTED_APIS;
export type RoutedProvider = typeof ROUTED_APIS[RoutedApi];

export const servesPlugins = (provider: PoolProvider): boolean => Object.values<PoolProvider>(ROUTED_APIS).includes(provider);
