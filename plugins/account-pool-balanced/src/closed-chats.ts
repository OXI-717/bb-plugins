import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { LostTurn } from './lost-turns.js';

/** What may go on now: the chats of these accounts, or this one chat. */
export interface Reopened { accountIds?: readonly string[]; threadId?: string }

/** What the retry and dispatch code asks about the account of an Antigravity chat. */
export interface ChatHomes {
  /** The account that holds the memory of this chat is switched off or closed to it. */
  closed(scope: { threadId: string; projectId: string; hostId: string }): Promise<boolean>;
  /** The same for a chat known only by its ID. Null: it has no account, or does not use the pool. */
  find(threadId: string): Promise<{ accountId: string; closed: boolean } | null>;
  /** Hands over what looks after the refused turns, once it is ready. */
  attach(recovery: TurnRecovery): void;
}
/** What the owner's actions ask of the code that repeats turns. */
export interface TurnRecovery {
  /** To be told of every such change while the plugin runs. */
  reopened(what: Reopened): void;
  /** The last turn of this chat was refused, and Pooler repeats it when its account serves the chat. */
  repeats(thread: ChatState, signal?: AbortSignal): Promise<boolean>;
  /** Moves the chat and never repeats the turn that was refused before. A failed move leaves everything as it was. */
  withoutRepeat<T>(threadId: string, move: () => Promise<T>): Promise<T>;
}
export interface ChatState { id: string; providerId: string; status: string; archivedAt: number | null; updatedAt?: number; originPluginId?: string | null }
/** The only provider whose chats stay with one account. */
export const HOME_PROVIDER = 'acp-agy';

/** BB takes at most 200 characters. */
export const CLOSED_REASON = 'Аккаунт чата выключен или закрыт для проекта: перенесите чат или включите аккаунт / The account of this chat is off or closed to its project: move the chat or switch the account on';
export const UNSURE_REASON = 'Пул пока не знает, доступен ли аккаунт чата, и проверит ещё раз / The pool cannot tell yet whether the account of this chat is available and checks again';
export const REPEAT_REASON = 'Аккаунт чата снова доступен, ход повторён / The account of this chat is available again, the turn is repeated';
/** A held message goes out at once when the account opens. This is only for a change that nobody reported. */
export const CLOSED_RECHECK_MS = 5 * 60_000;
/** An older refusal is history: somebody may have done the work elsewhere by now. */
export const REPEAT_WITHIN_MS = 24 * 3_600_000;

const REFUSED = /\bchat-account-unavailable\b/;

export interface RefusedTurn extends LostTurn {
  /** When the account refused it. */
  at: number;
}

/** The last turn of the chat, if it failed only because the account of the chat was closed. */
export async function refusedTurn(bb: BbPluginApi, threadId: string, signal?: AbortSignal): Promise<RefusedTurn | null> {
  const { list } = bb.sdk.threads.events;
  const [request] = await list({ threadId, order: 'desc', limit: '1', types: ['client/turn/requested'], signal });
  if (request?.type !== 'client/turn/requested' || request.threadId !== threadId) return null;
  const ends = await list({ threadId, order: 'desc', limit: '4', types: ['provider/error', 'system/error', 'system/thread/interrupted'], signal });
  const after = ends.filter(row => row.seq > request.seq);
  // A person, or BB itself, has stopped it.
  if (after.some(row => row.type === 'system/thread/interrupted')) return null;
  const refused = after.find(row => (row.type === 'provider/error' || row.type === 'system/error') &&
    REFUSED.test(`${row.data.message} ${typeof row.data.detail === 'string' ? row.data.detail : ''}`));
  return refused ? { requestId: request.data.requestId, originalRequestId: request.data.retryOfRequestId ?? request.data.requestId,
    sender: (request.data as { originPluginId?: string | null }).originPluginId, at: refused.createdAt } : null;
}
