import { defineRpcContract } from "@get-bb/plugin-sdk";
import type { NewThreadRequest } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import { DETAIL_CODES } from "./copy";
export const id = z.string().min(1).max(160);
export const reasoning = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "ultracode",
]);
export const selection = z
  .object({
    providerId: id,
    model: z.string().min(1).max(200),
    reasoningLevel: reasoning,
  })
  .strict();
export const detailCodeSchema = z.enum(DETAIL_CODES);
export const rowSchema = z.object({
  id,
  name: z.string(),
  available: z.boolean(),
  logoUrl: z.string().nullable(),
  icon: z.string(),
  group: z.enum(["local", "pool"]),
  selectable: z.boolean(),
  hidden: z.boolean(),
  detail: z.string(),
  detailCode: detailCodeSchema.optional(),
  mark: z.string().nullable(),
  placement: z.literal("server").optional(),
});
export const catalogInput = z
  .object({
    threadId: id.optional(),
    hostId: id.optional(),
    // The project of a new chat; a started one has its own.
    projectId: id.optional(),
  })
  .strict();
export const catalogOutput = z.object({
  hostId: id,
  hosts: z.array(z.object({ id, name: z.string() })),
  environmentId: id.nullable(),
  projectId: id.nullable(),
  currentProviderId: id.nullable(),
  poolAvailable: z.boolean(),
  // Set when the pool is not available only because it did not answer in time.
  poolTimedOut: z.literal(true).optional(),
  connections: z.array(rowSchema),
});
export const favoriteSchema = z
  .object({
    providerId: id,
    model: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
  })
  .strict();
export const pickerOutput = z.object({
  hostId: id,
  environmentId: id.nullable(),
  projectId: id.nullable(),
  currentProviderId: id.nullable(),
  hidden: z.array(id),
  favorites: z.array(favoriteSchema),
  // What the pool confirmed last on this machine; null until it has answered once.
  groups: z.record(id, z.enum(["local", "pool"])).nullable(),
});
const composerEnvelope = z
  .object({
    projectId: id,
    providerId: id,
    model: z.string().min(1),
    reasoningLevel: reasoning,
    permissionMode: z.enum(["auto", "full", "accept-edits"]),
    serviceTier: z.string().optional(),
    // Options that the provider declares, such as its account. The same form as in BB;
    // the composer sends it only after the user has changed one.
    sessionOptions: z
      .record(z.string().min(1), z.union([z.string(), z.boolean()]))
      .optional(),
    executionInputSources: z.record(
      z.string(),
      z.enum(["explicit", "client-preference"]),
    ),
    environment: z
      .object({
        type: z.enum(["reuse", "host", "provider", "project-default"]),
      })
      .passthrough(),
    input: z.array(z.json()).min(1),
    sendAt: z.number().int().positive().optional(),
  })
  .strict();
const composerRequest = z.custom<NewThreadRequest>(
  (value) => composerEnvelope.safeParse(value).success,
  "Invalid host composer request",
);
export const contract = defineRpcContract({
  catalog: { input: catalogInput, output: catalogOutput },
  // Reads only what the plugin keeps, so that the list beside the composer opens at once.
  picker: {
    input: z
      .object({
        threadId: id.optional(),
        environmentId: id.optional(),
        hostId: id.optional(),
      })
      .strict(),
    output: pickerOutput,
  },
  favorite: {
    input: z.object({ favorite: favoriteSchema, starred: z.boolean() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  visibility: {
    input: z
      .object({ hostId: id, providerId: id, hidden: z.boolean() })
      .strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  apply: {
    input: selection
      .extend({ threadId: id, expectedGroup: z.enum(["local", "pool"]) })
      .strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  create: {
    input: z
      .object({
        request: composerRequest,
        requestId: z.string().uuid(),
        expectedProviderId: id,
        expectedGroup: z.enum(["local", "pool"]),
        sourceThreadId: id.optional(),
      })
      .strict(),
    output: z.object({ threadId: id }),
  },
});
