import { z } from "zod";

/** KV key holding every conductor thread id as one sorted, unique array. */
export const CONDUCTORS_KV_KEY = "conductors:v1";
export const CONDUCTORS_CHANGED_CHANNEL = "conductors";

export const THREAD_ID_MAX_LENGTH = 256;
export const CONDUCTORS_MAX_COUNT = 10_000;

/** A non-empty id of reasonable length without whitespace or control characters. */
export const threadIdSchema = z
  .string()
  .min(1)
  .max(THREAD_ID_MAX_LENGTH)
  .regex(/^[^\s\p{Cc}\p{Cf}]+$/u, {
    message: "Thread ids cannot contain whitespace or control characters",
  });

export function isValidThreadId(value: unknown): value is string {
  return threadIdSchema.safeParse(value).success;
}

function compareCodepoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Sorted unique list; the canonical shape stored, returned and broadcast. */
export function normalizeConductorIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort(compareCodepoints);
}

export type StoredConductorsParseResult =
  | { valid: true; threadIds: string[] }
  | { valid: false; threadIds: string[]; message: string };

/**
 * Read whatever is in storage without throwing. Invalid entries are dropped
 * so one corrupt id never hides the rest; a non-array value reads as empty.
 */
export function parseStoredConductors(
  value: unknown,
): StoredConductorsParseResult {
  if (value === undefined) return { valid: true, threadIds: [] };
  if (!Array.isArray(value)) {
    return { valid: false, threadIds: [], message: "not an array" };
  }
  const valid = value.filter(isValidThreadId);
  const threadIds = normalizeConductorIds(valid).slice(0, CONDUCTORS_MAX_COUNT);
  if (valid.length !== value.length) {
    return {
      valid: false,
      threadIds,
      message: `${value.length - valid.length} invalid thread id(s) dropped`,
    };
  }
  return { valid: true, threadIds };
}

export const conductorsChangedSignalSchema = z
  .object({
    threadIds: z.array(z.string()).max(CONDUCTORS_MAX_COUNT),
    origin: z.string().nullable(),
  })
  .strict();

export type ConductorsChangedSignal = z.infer<
  typeof conductorsChangedSignalSchema
>;
