import { Plugins } from "@get-bb/plugin";
import { definePlugin, HttpError, Refusal } from "@get-bb/plugin/server";
import { PoolRoute, poolRouteSchema } from "./contract.js";

export const POOL_ID = "account-pool-balanced";
export const FORWARDED_ROUTE = "account-pool-balanced.v1.forwardedRoute";
export const UPDATE_POOL = "Обновите Account Pooler до версии 0.4.208 или новее / Update Account Pooler to version 0.4.208 or later.";

/**
 * BB takes a service only from a plugin of its new API. This one provides the service of Account Pooler and
 * nothing else. It passes on the id that BB gave it of the plugin that asked, and the pool answers with the key,
 * the project and the rules of that plugin. There is no key, setting or right of its own here.
 */
export default definePlugin({
  inject: [Plugins],
  provides: [PoolRoute],
  apply(ctx) {
    ctx.provide(PoolRoute, {
      async route({ api }, call) {
        // BB names a person, the CLI or an agent "bb".
        if (call.plugin === "bb")
          throw new Refusal({ code: "forbidden", message: "Only a plugin can ask Account Pooler for a route." });
        try {
          return await ctx.plugins.callRpc(POOL_ID, {
            method: FORWARDED_ROUTE,
            input: { api, plugin: call.plugin },
            outputSchema: poolRouteSchema,
            signal: call.signal,
          });
        } catch (error) {
          // A pool without this method is an older one. Its method for everyone would answer for this plugin.
          if (error instanceof HttpError && error.code === "unknown_method")
            throw new Refusal({ code: "conflict", message: UPDATE_POOL });
          throw error;
        }
      },
    });
  },
});
