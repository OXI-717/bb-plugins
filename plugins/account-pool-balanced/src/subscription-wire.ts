import { z } from "zod";
import { MODEL_ID } from "./contracts.js";

/** `GET /v1/subscription`: what one pool credential may use through the gateway. */
export const SUBSCRIPTION_SCHEMA = "bb-account-pool/subscription/1";
/** Providers this version can both publish and consume. Extend here for the next stage. */
export const SUBSCRIPTION_PROVIDERS = ["codex"] as const;
export const SUBSCRIPTION_MAX_MODELS = 200;

export const CLIENT_VERSION = /^[a-zA-Z0-9._-]{1,64}$/;
/**
 * Other clients report that the provider refuses a Codex catalog request without `client_version`.
 * It lists only the models that version supports. A check made before any local Codex has asked
 * uses this public release.
 */
export const CODEX_CATALOG_CLIENT_VERSION = "0.179.0";

// A later server may describe more providers or add fields. Readers skip what they do not know.
export const subscriptionManifestSchema = z.object({
  schema: z.literal(SUBSCRIPTION_SCHEMA),
  providers: z.array(z.object({
    id: z.string().min(1).max(40),
    available: z.boolean(),
    models: z.array(z.string().regex(MODEL_ID)).max(SUBSCRIPTION_MAX_MODELS),
  })).max(64),
});
export type SubscriptionManifest = z.infer<typeof subscriptionManifestSchema>;

const codexCatalogSchema = z.object({ models: z.array(z.object({ slug: z.string() })).min(1) });
/** Model IDs of a native Codex catalog, or null when the payload is something else. */
export function codexCatalogModels(payload: unknown): string[] | null {
  const parsed = codexCatalogSchema.safeParse(payload);
  if (!parsed.success) return null;
  const ids = parsed.data.models.map(row => row.slug).filter(id => MODEL_ID.test(id));
  return [...new Set(ids)].slice(0, SUBSCRIPTION_MAX_MODELS);
}
