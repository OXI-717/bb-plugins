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
  /** The first moment up to `until` when an account may serve the need. Null: no such moment is known. */
  availableAt(need: QuotaNeed, until: number): Promise<number | null>;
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

/** Chats that wait for the same reset must not start together. */
export function quotaWakeAt(availableAt: number, random: () => number): number {
  return availableAt + SETTLE_MS + Math.floor(Math.max(0, Math.min(1, random())) * SPREAD_MS);
}

const PREFIX = 'Квота пула / Pool quota: ';
export function quotaReason(at: number): string {
  const time = `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return `${PREFIX}чат продолжится сам после / the chat resumes by itself after ${time}.`;
}
export const isQuotaReason = (reason: string) => reason.startsWith(PREFIX);
/** Reasons under which BB's own provider-retry queues a turn. A person's retry carries another one. */
export const isProviderRetryReason = (reason: string) =>
  reason === 'Provider unavailable' || reason === 'Provider overloaded' || reason === 'Rate limited';

/** Automations and workflows repeat their failed work themselves. Hosts before 0.52 do not name the sender of a turn. */
export function repeatsItself(failure: PluginTurnFailedEvent, thread: { originPluginId?: string | null }, need: QuotaNeed): boolean {
  const sender = (failure as { originPluginId?: string | null }).originPluginId;
  const origin = sender === undefined ? thread.originPluginId : sender;
  return need.purpose === 'autopilot' || origin === 'automations' || origin === 'workflows';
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
