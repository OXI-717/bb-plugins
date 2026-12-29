import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { pluginPrincipal, ROUTED_APIS, type RoutedApi, type RoutedProvider } from "./plugin-principal.js";

/** BB plugins find the pool by this name, whatever the plugin that answers is called. */
export const pluginRouteMethod = "account-pool.v1.route";

export const pluginRouteSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("routed"), baseUrl: z.string().url(), token: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("unavailable") }).strict(),
]);
export type PluginRoute = z.infer<typeof pluginRouteSchema>;

export const pluginRouteContract = defineRpcContract({
  [pluginRouteMethod]: {
    input: z.object({ api: z.enum(Object.keys(ROUTED_APIS) as [RoutedApi, ...RoutedApi[]]) }).strict(),
    output: pluginRouteSchema,
    experimental_description:
      "A route through Account Pooler for a plugin that calls a model API from inside the bb server. anthropic-messages is served at <baseUrl>/v1/messages by the Claude accounts, openai-codex-responses at <baseUrl>/responses (HTTP, no WebSocket) by the Codex accounts. Routed gives the base URL and a bearer token of the calling plugin; the pool picks the account for each request and signs it. Unavailable means that routing is off for these accounts, the network is not allowed, or none can serve. Only plugins may call it.",
  },
});

/** BB passes on the code and the text of an error with this mark. The SDK that builds this plugin has no class for it. */
class RouteRefused extends Error {
  constructor(readonly code: "forbidden" | "invalid", message: string) {
    super(message);
    Object.assign(this, { [Symbol.for("@get-bb/plugin-sdk/rpc-refusal")]: true });
  }
}

export interface PluginRouteSource {
  canServe(provider: RoutedProvider): Promise<boolean>;
  baseUrl(provider: RoutedProvider): string;
  tokenFor(principal: string): Promise<string>;
}

/**
 * BB itself names the caller. It gives every running plugin a random token and looks the plugin up by it,
 * so the page, the CLI and an agent in a chat arrive as a client, and a made-up token is refused earlier.
 */
function callingPlugin(context: unknown): string {
  const caller = (context as { experimental_caller?: { kind?: unknown; pluginId?: unknown } } | undefined)?.experimental_caller;
  if (caller?.kind !== "plugin" || typeof caller.pluginId !== "string")
    throw new RouteRefused("forbidden", "Only a plugin can ask Account Pooler for a route.");
  const principal = pluginPrincipal(caller.pluginId);
  if (principal === null) throw new RouteRefused("invalid", "Account Pooler cannot route a plugin with this id.");
  return principal;
}

export function registerPluginRoute(bb: Pick<BbPluginApi, "rpc">, source: PluginRouteSource): void {
  bb.rpc.register(pluginRouteContract, {
    async [pluginRouteMethod]({ api }: { api: RoutedApi }, context?: unknown): Promise<PluginRoute> {
      const principal = callingPlugin(context);
      const provider = ROUTED_APIS[api];
      if (!await source.canServe(provider)) return { kind: "unavailable" };
      return { kind: "routed", baseUrl: source.baseUrl(provider), token: await source.tokenFor(principal) };
    },
  }, {
    experimental_discoverable: true,
    experimental_description: "Account Pooler routes for plugins that call the model API of a provider from inside the bb server.",
  });
}
