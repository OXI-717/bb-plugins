import type { BbPluginApi, PluginTurnFailedEvent } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { modelFamilySchema, providerSchema } from './contracts.js';

/** What a chat refused for quota needs. Kept with its retry, so that the retry can be judged after a restart. */
export const quotaNeedSchema = z.object({
  provider: providerSchema,
  projectId: z.string().max(160).nullable(),
  family: modelFamilySchema,
  purpose: z.literal('autopilot').optional(),
  exempt: z.boolean(),
  /** The accounts the refused request was allowed to use. */
  accountIds: z.array(z.string().max(160)).max(256),
});
export type QuotaNeed = z.infer<typeof quotaNeedSchema>;

export interface QuotaWake {
  /** The last refusal for quota in this chat, if it is recent. */
  refusal(threadId: string, providerId: string): QuotaNeed | null;
  /** The first moment from `from` (now) up to `until` when an account may serve the need. Null: no such moment is known. */
  availableAt(need: QuotaNeed, until: number, from?: number): Promise<number | null>;
}

export const quotaClaimSchema = z.object({
  need: quotaNeedSchema,
  /** The chat is not woken after this moment. */
  until: z.number(),
  /** False: no moment within the limit was known when the turn failed. */
  planned: z.boolean(),
  /** BB's provider-retry owns the queued row, or the caller repeats its own work. */
  foreign: z.boolean(),
});

/** The same limit as the default of BB's provider-retry. */
export const QUOTA_WAIT_LIMIT_MS = 6 * 3_600_000;
export const QUOTA_ATTEMPTS = 4;
/** An account may stop being readable for a while. Look again instead of dropping the retry. */
export const QUOTA_RECHECK_MS = 5 * 60_000;
const SETTLE_MS = 15_000, SPREAD_MS = 120_000;

/** An account may be allowed for a few minutes only. Takes the first of the times at which the pool still serves. */
async function admitted(quota: QuotaWake, need: QuotaNeed, times: readonly number[]): Promise<number> {
  for (const at of times) if (await quota.availableAt(need, at, at) === at) return at;
  return times.at(-1)!;
}

/** Chats that wait for the same reset must not start together. */
export function quotaWakeAt(quota: QuotaWake, need: QuotaNeed, availableAt: number, random: () => number): Promise<number> {
  const settled = availableAt + SETTLE_MS;
  return admitted(quota, need, [settled + Math.floor(Math.max(0, Math.min(1, random())) * SPREAD_MS), settled, availableAt]);
}

/** Held messages come after the retry of their chat, which starts within SETTLE_MS + SPREAD_MS. */
const HOLD_AFTER_MS = 180_000;
/** When a held message is looked at again. BB takes due rows by time, so their order comes from their age.
 * The delay is chosen once for the whole chat: a newer message must not fit into an interval that an older one misses. */
export async function heldUntil(quota: QuotaWake, availableAt: number, claim: { until: number; need: QuotaNeed }, createdAt: number): Promise<number> {
  const since = claim.until - QUOTA_WAIT_LIMIT_MS, age = Math.max(0, createdAt - since);
  const behindRetry = availableAt + HOLD_AFTER_MS + since % SPREAD_MS, last = behindRetry + QUOTA_WAIT_LIMIT_MS / 100;
  return await quota.availableAt(claim.need, last, last) === last ? behindRetry + Math.floor(age / 100) : availableAt + Math.floor(age / 1_000);
}

/** What agents, child threads, automations and workflows send. A message of a person is never held.
 * Hosts before 0.52 do not name the initiator, so there only the two plugins are known. */
export function sentByMachine(context: { originPluginId: string | null }): boolean {
  const initiator = (context as { initiator?: string }).initiator;
  return initiator === 'agent' || initiator === 'system' || REPEATS_ITSELF.has(context.originPluginId ?? '');
}

type QueueEntry = Awaited<ReturnType<BbPluginApi['sdk']['threads']['queue']['list']>>[number];
/** BB keeps a retry that newer work has overtaken, or that it gave up, in the queue, but never sends it. */
export const isOvertaken = (row: QueueEntry) => (row.waitingOn as { kind: string } | null)?.kind === 'superseded';
export const isLiveRetry = (row: QueueEntry) =>
  row.payload.kind === 'retry' && !isOvertaken(row) && (row as { state?: string }).state !== 'failed_exhausted';
export const isHeldForQuota = (row: QueueEntry) => row.waitingOn?.kind === 'plugin' && row.waitingOn.reason.includes(PREFIX);

const PREFIX = 'Квота пула / Pool quota: ';
export function quotaReason(at: number): string {
  const time = `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return `${PREFIX}чат продолжится сам после / the chat resumes by itself after ${time}.`;
}
export const isQuotaReason = (reason: string) => reason.startsWith(PREFIX);
/** Reasons under which BB's own provider-retry queues a turn. A person's retry carries another one. */
export const isProviderRetryReason = (reason: string) =>
  reason === 'Provider unavailable' || reason === 'Provider overloaded' || reason === 'Rate limited';

export const REPEATS_ITSELF: ReadonlySet<string> = new Set(['automations', 'workflows']);
/** Automations and workflows repeat their failed work themselves. Hosts before 0.52 do not name the sender of a turn. */
export function repeatsItself(failure: PluginTurnFailedEvent, thread: { originPluginId?: string | null }, need: QuotaNeed): boolean {
  const sender = (failure as { originPluginId?: string | null }).originPluginId;
  const origin = sender === undefined ? thread.originPluginId : sender;
  return need.purpose === 'autopilot' || REPEATS_ITSELF.has(origin ?? '');
}

const REFUSED = /\bPOOL_(?:QUOTA_THRESHOLD|QUOTA_EXHAUSTED|ACCOUNT_HELD|ACCOUNT_POLICY|MODEL_PINNED_UNAVAILABLE)\b/;
/** Providers report the refusal differently: as a sign-in failure, a lost connection or bare text. Only the
 * stable code of the last provider error of this turn tells it apart. The time never comes from that text. */
export async function refusedForQuota(bb: BbPluginApi, failure: PluginTurnFailedEvent): Promise<boolean> {
  const status = failure.errorInfo?.httpStatusCode ?? null;
  if (status !== null && status !== 400 && status !== 403 && status !== 429) return false;
  const [last] = await bb.sdk.threads.events.list({ threadId: failure.threadId, order: 'desc', limit: '1',
    types: ['provider/error', 'client/turn/requested'] });
  if (last?.type !== 'provider/error' || last.threadId !== failure.threadId) return false;
  return REFUSED.test(`${typeof last.data.detail === 'string' ? last.data.detail : ''} ${last.data.message}`);
}
