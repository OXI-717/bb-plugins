import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { pluginIdOf, pluginPrincipal, ROUTED_APIS, type RoutedApi, type RoutedProvider } from "./plugin-principal.js";

/** BB plugins find the pool by this name, whatever the plugin that answers is called. */
export const pluginRouteMethod = "account-pool.v1.route";

/**
 * Newer versions of BB look for the pool by a service, which only a plugin of the new API can provide. The plugin
 * `account-pool-route` provides it and passes each question on with the id that BB gave it of the plugin that asked.
 */
export const forwardedRouteMethod = "account-pool-balanced.v1.forwardedRoute";
export const ROUTE_BRIDGE_ID = "account-pool-route";

export const pluginRouteSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("routed"), baseUrl: z.string().url(), token: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("unavailable") }).strict(),
]);
export type PluginRoute = z.infer<typeof pluginRouteSchema>;

const routedApiSchema = z.enum(Object.keys(ROUTED_APIS) as [RoutedApi, ...RoutedApi[]]);

export const forwardedRouteContract = defineRpcContract({
  [forwardedRouteMethod]: {
    input: z.object({ api: routedApiSchema, plugin: z.string().min(1).max(120) }).strict(),
    output: pluginRouteSchema,
  },
});

export const pluginRouteContract = defineRpcContract({
  [pluginRouteMethod]: {
    input: z.object({ api: routedApiSchema }).strict(),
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
  canServe(provider: RoutedProvider, principal: string): Promise<boolean>;
  baseUrl(provider: RoutedProvider): string;
  tokenFor(principal: string): Promise<string>;
}

const PROVIDER_NAMES: Readonly<Record<RoutedProvider, string>> = { claude: "Claude", codex: "ChatGPT (Codex)" };

/** Why the project rules of the accounts leave a plugin without a provider, and the command that helps. */
export function closedByProjectsText(principal: string, provider: RoutedProvider, projectId: string | null): string {
  const plugin = pluginIdOf(principal), name = PROVIDER_NAMES[provider], command = `bb pool client project ${plugin} --project <project-id>`;
  const [ru, en] = projectId === null
    ? ["проект плагина не задан или удалён", "the plugin has no project or its project is deleted"]
    : [`проекта ${projectId} среди них нет`, `project ${projectId} is not one of them`];
  return `Account Pooler: плагин ${plugin} не получил ${name}: все включённые аккаунты открыты только выбранным проектам, а ${ru}. Задать проект: ${command}` +
    ` / Plugin ${plugin} did not get ${name}: all accounts that are on are limited to selected projects, and ${en}. Set a project: ${command}`;
}

/**
 * BB itself names the caller. It gives every running plugin a random token and looks the plugin up by it,
 * so the page, the CLI and an agent in a chat arrive as a client, and a made-up token is refused earlier.
 */
function callingPlugin(context: unknown): string {
  const caller = (context as { experimental_caller?: { kind?: unknown; pluginId?: unknown } } | undefined)?.experimental_caller;
  if (caller?.kind !== "plugin" || typeof caller.pluginId !== "string")
    throw new RouteRefused("forbidden", "Only a plugin can ask Account Pooler for a route.");
  return caller.pluginId;
}

function principalOf(pluginId: string): string {
  const principal = pluginPrincipal(pluginId);
  if (principal === null) throw new RouteRefused("invalid", "Account Pooler cannot route a plugin with this id.");
  return principal;
}

/** The route plugin has no access of its own: it has to say who asked. */
function askingPlugin(context: unknown): string {
  const plugin = callingPlugin(context);
  if (plugin === ROUTE_BRIDGE_ID)
    throw new RouteRefused("forbidden", "The route plugin of Account Pooler gets no route for itself.");
  return principalOf(plugin);
}

/** The key, the project and the rules are those of the plugin that asked, never those of the bridge. */
function forwardedPlugin(context: unknown, plugin: string): string {
  if (callingPlugin(context) !== ROUTE_BRIDGE_ID)
    throw new RouteRefused("forbidden", "Only the route plugin of Account Pooler can ask for another plugin.");
  // BB names a person, the CLI or an agent "bb".
  if (plugin === "bb" || plugin === ROUTE_BRIDGE_ID)
    throw new RouteRefused("forbidden", "Only a plugin can ask Account Pooler for a route.");
  return principalOf(plugin);
}

export function registerPluginRoute(bb: Pick<BbPluginApi, "rpc">, source: PluginRouteSource): void {
  const route = async (api: RoutedApi, principal: string): Promise<PluginRoute> => {
    const provider = ROUTED_APIS[api];
    if (!await source.canServe(provider, principal)) return { kind: "unavailable" };
    return { kind: "routed", baseUrl: source.baseUrl(provider), token: await source.tokenFor(principal) };
  };
  bb.rpc.register(pluginRouteContract, {
    [pluginRouteMethod]: async ({ api }: { api: RoutedApi }, context?: unknown) => route(api, askingPlugin(context)),
  }, {
    experimental_discoverable: true,
    experimental_description: "Account Pooler routes for plugins that call the model API of a provider from inside the bb server.",
  });
  bb.rpc.register(forwardedRouteContract, {
    [forwardedRouteMethod]: async ({ api, plugin }: { api: RoutedApi; plugin: string }, context?: unknown) =>
      route(api, forwardedPlugin(context, plugin)),
  });
}
