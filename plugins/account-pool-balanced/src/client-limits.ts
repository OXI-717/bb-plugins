import { z } from "zod";
import type { PoolProvider } from "./contracts.js";

const requests = (max: number) => z.number().int().min(1).max(max).nullish();
const percent = z.number().min(1).max(99).nullish();
/** Spending limits of one issued client key. A field left out keeps its limit, null removes it. */
export const clientLimitsSchema = z.object({
  maxConcurrentRequests: requests(16),
  maxRequestsPer5h: requests(100_000),
  maxRequestsPer24h: requests(1_000_000),
  /** Percent of the account's own five-hour and weekly quota that this key must leave untouched. */
  minAccountRemaining5hPercent: percent,
  minAccountRemainingWeeklyPercent: percent,
}).strict();
/** A saved file names every limit: one this release does not know makes it unreadable, not absent. */
export const savedClientLimitsSchema = clientLimitsSchema.required();
export type ClientLimits = Readonly<z.infer<typeof savedClientLimitsSchema>>;

const names = Object.keys(clientLimitsSchema.shape) as (keyof ClientLimits)[];
export const NO_CLIENT_LIMITS = Object.freeze(Object.fromEntries(names.map(name => [name, null]))) as ClientLimits;

/** The identity a key belongs to and its limits, or null limits when they could not be read. */
export interface ClientPolicy { hostId: string; limits: ClientLimits | null }

/** Why a request of a limited client was refused. Written to the log, never sent to the client. */
export type ClientLimitReason = "concurrency" | "window_5h" | "window_24h" |
  "account_reserve_5h" | "account_reserve_weekly" | "account_quota_unavailable" | "policy_unreadable";
export interface ClientLimitEvent { hostId: string; provider: PoolProvider; reason: ClientLimitReason }

/** Apply an operator's change. Unreadable limits are repaired only by a decision about each of them. */
export function changeClientLimits(current: ClientLimits | null, change: z.infer<typeof clientLimitsSchema>): ClientLimits {
  if (names.every(name => change[name] === undefined)) throw Error("Name at least one limit to change.");
  if (current === null && names.some(name => change[name] === undefined))
    throw Error("The saved limits are unreadable. Set every limit, using null for the ones not needed.");
  return Object.fromEntries(names.map(name => [name, change[name] === undefined ? current![name] : change[name]])) as ClientLimits;
}

export function isLimitedClient(policy: ClientPolicy | undefined): boolean {
  return policy !== undefined && (policy.limits === null || names.some(name => policy.limits![name] !== null));
}
