import { z } from "zod";
import { MODEL_ID, MODEL_RULE_PROVIDERS, providerSchema, type PoolProvider } from "./contracts.js";

/*
 * "Models without approval": the models of a provider that every chat may use. The owner opens any other model
 * for one chat and for a limited time.
 */

/** Providers whose requests name the model in a form that Pooler reads. */
export const OPEN_MODEL_PROVIDERS: readonly PoolProvider[] = [...MODEL_RULE_PROVIDERS, "kimi"];

export const MODEL_GRANT_HOURS = [1, 4, 24] as const;
export type ModelGrantHours = (typeof MODEL_GRANT_HOURS)[number];

const model = z.string().regex(MODEL_ID);
const models = z.array(model).max(64);

/** One chat, or the key of a client that names no chat, and one model. */
const pairShape = {
  provider: providerSchema,
  model,
  threadId: z.string().min(1).max(200).nullable(),
  /** The key that sent the request. Null when a chat is named. */
  client: z.string().min(1).max(200).nullable(),
  /** The project of that key: on one machine each project has a key of its own. Null for a chat, which names its project itself. */
  projectId: z.string().min(1).max(200).nullable(),
};
export const modelPairSchema = z.object(pairShape).strict().refine(pair => pair.threadId === null ? pair.client !== null : pair.client === null && pair.projectId === null);
export type ModelPair = z.infer<typeof modelPairSchema>;

export const modelGrantSchema = z.object({ ...pairShape, grantedAt: z.number(), expiresAt: z.number() }).strict();
export type ModelGrant = z.infer<typeof modelGrantSchema>;
export const modelRefusalSchema = z.object({ ...pairShape, count: z.number().int().positive(), lastAt: z.number() }).strict();
export type ModelRefusal = z.infer<typeof modelRefusalSchema>;

/** What `bb pool models --json` prints. A provider without a list is not named: all its models are open. */
export const modelAccessReportSchema = z.object({
  providers: z.array(z.object({ provider: providerSchema, models }).strict()),
  grants: z.array(modelGrantSchema),
  refusals: z.array(modelRefusalSchema),
}).strict();
export type ModelAccessReport = z.infer<typeof modelAccessReportSchema>;

/** For the page: the same with the titles of the chats and the names of the projects. */
export const modelAccessViewSchema = modelAccessReportSchema.extend({ titles: z.record(z.string(), z.string()) }).strict();
export type ModelAccessView = z.infer<typeof modelAccessViewSchema>;

export const openModelsInputSchema = z.object({ provider: providerSchema, models, expected: models }).strict();
export type OpenModelsInput = z.infer<typeof openModelsInputSchema>;
export const modelGrantInputSchema = z.object({ ...pairShape, hours: z.union([z.literal(1), z.literal(4), z.literal(24)]) }).strict();
export type ModelGrantInput = z.infer<typeof modelGrantInputSchema>;
