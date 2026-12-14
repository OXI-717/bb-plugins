import { z } from "zod";
import {
  CONDUCTORS_MAX_COUNT,
  isValidThreadId,
  normalizeConductorIds,
} from "./conductors.js";

/**
 * Thread roles. Storage keeps one sorted id list per role:
 *
 * - `conductors:v1` stays the canonical conductor list, byte-for-byte the
 *   format 0.1.5 wrote, so existing marks need no migration and a rollback
 *   still sees every conductor, including ones marked after the upgrade.
 * - `orchestrators:v1` holds orchestrators in the same shape. Older versions
 *   ignore it.
 *
 * A thread has at most one role. If an interrupted write ever leaves an id in
 * both lists, the conductor role wins and the next write for that id clears
 * the stale entry.
 */
export const ORCHESTRATORS_KV_KEY = "orchestrators:v1";
export const THREAD_ROLES_CHANGED_CHANNEL = "thread-roles";
export const THREAD_ROLE_MAX_COUNT = CONDUCTORS_MAX_COUNT;

export const ASSIGNED_THREAD_ROLES = ["orchestrator", "conductor"] as const;
export const THREAD_ROLES = ["none", ...ASSIGNED_THREAD_ROLES] as const;

export type AssignedThreadRole = (typeof ASSIGNED_THREAD_ROLES)[number];
export type ThreadRole = (typeof THREAD_ROLES)[number];

export const assignedThreadRoleSchema = z.enum(ASSIGNED_THREAD_ROLES);
export const threadRoleSchema = z.enum(THREAD_ROLES);

export function isAssignedThreadRole(value: unknown): value is AssignedThreadRole {
  return value === "orchestrator" || value === "conductor";
}

export function isThreadRole(value: unknown): value is ThreadRole {
  return value === "none" || isAssignedThreadRole(value);
}

/** Thread id to role; only threads with a role appear. */
export type ThreadRoleMap = ReadonlyMap<string, AssignedThreadRole>;

/** Combine the per-role lists; a conductor mark wins over a stale orchestrator one. */
export function roleMapFromLists(
  conductors: readonly string[],
  orchestrators: readonly string[],
): Map<string, AssignedThreadRole> {
  const roles = new Map<string, AssignedThreadRole>();
  for (const threadId of orchestrators) roles.set(threadId, "orchestrator");
  for (const threadId of conductors) roles.set(threadId, "conductor");
  return roles;
}

/** Sorted thread ids holding `role`, or every role when it is omitted. */
export function threadIdsWithRole(
  roles: ThreadRoleMap,
  role?: AssignedThreadRole,
): string[] {
  const ids: string[] = [];
  for (const [threadId, assigned] of roles) {
    if (role === undefined || assigned === role) ids.push(threadId);
  }
  return normalizeConductorIds(ids);
}

/**
 * The wire shape: a plain object sorted by thread id. Built with
 * `Object.fromEntries`, so every id, `__proto__` included, is an own key.
 */
export function rolesRecord(
  roles: ThreadRoleMap,
  role?: AssignedThreadRole,
): Record<string, AssignedThreadRole> {
  return Object.fromEntries(
    threadIdsWithRole(roles, role).map((threadId) => [
      threadId,
      roles.get(threadId)!,
    ]),
  );
}

/**
 * Read a roles record from the wire without trusting it. Returns null when it
 * is not an object or holds more ids than storage can; invalid entries are
 * dropped so one bad id never hides the rest.
 */
export function parseRolesRecord(value: unknown): Map<string, AssignedThreadRole> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const entries = Object.entries(value);
  if (entries.length > THREAD_ROLE_MAX_COUNT * ASSIGNED_THREAD_ROLES.length) {
    return null;
  }
  const roles = new Map<string, AssignedThreadRole>();
  for (const [threadId, role] of entries) {
    if (isValidThreadId(threadId) && isAssignedThreadRole(role)) {
      roles.set(threadId, role);
    }
  }
  return roles;
}

export const THREAD_ROLE_LABELS: Record<ThreadRole, string> = {
  none: "Обычная",
  orchestrator: "Оркестратор",
  conductor: "Дирижёр",
};
