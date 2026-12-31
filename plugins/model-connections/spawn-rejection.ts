import { z } from "zod";
// Answers with which BB refuses a new thread. Whatever it had begun to create is
// deleted before the answer is sent, so no thread is left and a repeat is safe.
// Every 5xx, 408, 429, timeout and lost connection stays uncertain.
const validation = [
  "invalid_request",
  "validation_error",
  "project_not_found",
  "environment_not_found",
  "section_not_found",
  "provider_not_found",
  "model_not_found",
  "attachment_not_found",
  "invalid_attachment_reference",
];
const rejections = new Map<number, ReadonlySet<string>>([
  [400, new Set([...validation, "parent_thread_invalid", "model_required"])],
  [
    404,
    new Set([
      ...validation,
      "project_unavailable",
      "host_not_found",
      "host_unavailable",
    ]),
  ],
  [
    409,
    new Set([
      "invalid_request",
      "provider_disabled",
      "provider_unavailable",
      "no_provider_available",
      "workspace_busy",
      "environment_held",
      "environment_not_ready",
      "environment_provider_rejected",
      "machine_provider_rejected",
      "machine_removing",
      "machine_maintenance",
    ]),
  ],
  [422, new Set([...validation, "plugin_mention_resolve_failed"])],
]);
const sdkError = z.object({
  name: z.literal("BbHttpError"),
  status: z.number(),
  code: z.string(),
  body: z.object({ code: z.string(), details: z.unknown().optional() }),
});
const tooDeep = z.object({ reason: z.literal("too_deep") });
/** Null while it is not certain that BB has created no thread. */
export function spawnRejection(
  error: unknown,
): "threadTreeTooDeep" | "other" | null {
  if (!(error instanceof Error)) return null;
  const { success, data } = sdkError.safeParse(error);
  if (
    !success ||
    data.body.code !== data.code ||
    !rejections.get(data.status)?.has(data.code)
  )
    return null;
  return data.code === "parent_thread_invalid" &&
    tooDeep.safeParse(data.body.details).success
    ? "threadTreeTooDeep"
    : "other";
}
