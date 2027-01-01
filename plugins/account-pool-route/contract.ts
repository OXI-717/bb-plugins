import { defineService, method } from "@get-bb/plugin";
import { z } from "zod";

export const poolRouteSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("routed"), baseUrl: z.string().url(), token: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("unavailable") }).strict(),
]);

/** Published by bb as `account-pool/route`: this is how its harness asks a pool for Claude and Codex. */
export const PoolRoute = defineService("account-pool/route", {
  route: method({
    input: z.object({ api: z.enum(["anthropic-messages", "openai-codex-responses"]) }).strict(),
    output: poolRouteSchema,
    description: "A route through Account Pooler for a plugin that calls a model API from inside the bb server. Only plugins may call it.",
  }),
}, { description: "Account Pooler routes for plugins that call a provider's model API from inside the bb server." });
