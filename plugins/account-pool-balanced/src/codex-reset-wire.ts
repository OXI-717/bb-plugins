import { z } from "zod";

export const codexResetSource = "codex-resets.com";
export const CODEX_RESET_POLL_MS = 5 * 60_000;
export const CODEX_RESET_FRESH_MS = 2 * CODEX_RESET_POLL_MS;
export const codexResetIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const codexResetKindSchema = z.enum(["regular", "banked"]);
const utcDate = z.iso.datetime({ precision: 3 });
const reset = z.strictObject({
  id: codexResetIdSchema,
  resetType: codexResetKindSchema,
  announcedAt: utcDate,
  source: z.enum(["x_post", "observed"]),
});
const observation = z.strictObject({
  generatedAt: utcDate,
  checkedAt: utcDate,
  latestReset: reset.nullable(),
  scheduledReset: reset.extend({ scheduledFor: utcDate.nullable() }).nullable(),
});
const source = z.literal(codexResetSource);

export const codexResetStatusSchema = z.discriminatedUnion("state", [
  z.strictObject({ source, state: z.literal("disabled") }),
  z.strictObject({ source, state: z.literal("unknown") }),
  z.strictObject({ source, state: z.literal("stale"), lastKnown: observation }),
  z.strictObject({ source, state: z.literal("fresh"), data: observation }),
]);
export type CodexResetStatus = z.infer<typeof codexResetStatusSchema>;
export type CodexResetObservation = Extract<CodexResetStatus, { state: "fresh" }>["data"];

export const codexResetSignalSchema = z.strictObject({
  schema: z.literal("bb-account-pool/codex-reset-signal/1"),
  preparation: observation.shape.scheduledReset,
  ready: z.strictObject({
    eventId: codexResetIdSchema,
    key: z.string().regex(/^codex-resets\.com\/v1\/[A-Za-z0-9_-]{1,64}$/),
    provedAt: utcDate,
    validUntil: utcDate,
  }).nullable(),
});
export type CodexResetSignal = z.infer<typeof codexResetSignalSchema>;
