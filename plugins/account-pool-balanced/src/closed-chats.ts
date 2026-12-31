import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { LostTurn } from './lost-turns.js';
import type { NativeAutoMove } from './native-accounts.js';

/** What may go on now: the chats of these accounts, or this one chat. */
export interface Reopened { accountIds?: readonly string[]; threadId?: string }

export interface ChatScope { threadId: string; projectId: string; hostId: string;
  /** The model of the message that waits; without it the one of the last turn counts. */
  model?: string | null }
export interface ChatPlace {
  accountId: string;
  /** The account is switched off or closed to the chat. */
  closed: boolean;
  /** Its next message does not start there; see `nativeAutoMoveSchema`. Only while Pooler may move chats itself. */
  autoMove?: NativeAutoMove;
}
/** What the retry and dispatch code asks about the account of an Antigravity chat. */
export interface ChatHomes {
  /** Does the account that holds the memory of this chat take its next message? Null: it has no account, or does not use the pool. */
  place(scope: ChatScope): Promise<ChatPlace | null>;
  /** The same for a chat known only by its ID. */
  find(threadId: string): Promise<(ChatPlace & { scope: ChatScope }) | null>;
  /** Pooler may move a chat that has begun itself. */
  moves(): boolean;
  /** Moves the chat if its account still does not take it. False: it has stayed where it was. */
  move(scope: ChatScope): Promise<boolean>;
  /** Must this message wait for the end of a pause of its machine, or for a free slot after one? Null: no pause concerns it. */
  pause(scope: ChatScope, sentAt: number): Promise<{ until: number } | { room: true } | null>;
  /** When a pause refused the last start of this chat; undefined if none did. */
  refusedByPause(threadId: string): number | undefined;
  /** Would a turn that was cut go on now, with the memory of the agent? `never`: the chat has moved, or no longer uses the pool. */
  readmits(threadId: string): Promise<'now' | 'later' | 'never'>;
  /** The end of the last term that Pooler has confirmed for a session of this chat, by the clock of Pooler. Undefined: not known. */
  heldUntil(threadId: string): number | undefined;
  /** Can the launcher on the machine of this chat use its SSH key now? Asks the machine; false also while it does not answer. */
  keyReady(threadId: string): Promise<boolean>;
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
export const MOVED_REASON = 'Чат перешёл на другой аккаунт, ход повторён / The chat has moved to another account, the turn is repeated';
export const PAUSED_REASON = 'Ход пришёлся на паузу Antigravity и повторится сам / This turn met a pause of Antigravity and is repeated by itself';
export const isRepeatReason = (reason: string) => reason === REPEAT_REASON || reason === MOVED_REASON || reason === PAUSED_REASON;
/** Why the message waits, for the queue of BB. */
export function pauseReason(until: number): string {
  const time = `${new Date(until).toISOString().slice(11, 16)} UTC`;
  return `Пауза Antigravity на этой машине до ${time}, потом чат продолжит сам / Antigravity is paused on this machine until ${time}, then the chat goes on by itself`;
}
export const ROOM_REASON = 'Чат ждёт свободного места на аккаунте: после паузы чаты идут по очереди / The chat waits for a free slot of the account: after the pause chats go one after another';
/** How soon a message that waits for a slot is looked at again. */
export const ROOM_RECHECK_MS = 5_000;
export const MOVING_REASON = 'Чат переходит на другой аккаунт / The chat is moving to another account';
export const MOVE_FAILED_REASON = 'Чат перейдёт на другой аккаунт, когда проверка сети ответит / The chat moves to another account as soon as the network check answers';
const CAUSE = {
  closed: ['Аккаунт чата закрыт', 'The account of this chat is closed'],
  quota: ['Лимит аккаунта исчерпан', 'The account has reached its limit'],
  schedule: ['Аккаунт сейчас вне расписания', 'The account is outside its hours'],
} as const;
const STAYS = {
  'no-target': ['других свободных нет', 'no other one is free'],
  launcher: ['старый процесс чата ещё открыт', 'an old process of the chat is still open'],
  unconfirmed: ['остановка процесса не подтверждена', 'the stop of its process is not confirmed'],
  cooldown: ['чат уже переходил недавно', 'the chat was moved recently'],
} as const;
const GROUP = { gemini: ['Gemini', 'Gemini'], claude: ['Claude и GPT', 'Claude and GPT'] } as const;
/** Why the message waits, for the queue of BB. */
export function moveReason({ because, at, blocked, until, group, otherFree }: NativeAutoMove): string {
  const [ru, en] = because === 'quota' && group ? [`Лимит ${GROUP[group][0]} исчерпан`, `The ${GROUP[group][1]} limit is reached`] : CAUSE[because];
  if (!blocked) return at === undefined ? MOVING_REASON : `${ru}, через несколько секунд чат перейдёт на другой / ${en}, the chat moves to another one in a few seconds`;
  const [why, reason] = STAYS[blocked], time = until ? `${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC` : null;
  // Pooler leaves the model alone. BB takes only 200 characters, so this stands in place of the reason why the chat stays.
  if (group && otherFree) {
    const other = group === 'gemini' ? 'Claude' : 'Gemini';
    return `${ru}${time ? `, ждём до ${time}` : ''}. Можно выбрать модель ${other} / ${en}${time ? `, waits until ${time}` : ''}. A ${other} model can go on`;
  }
  return `${ru}, ${why}${time ? `; ждёт до ${time}` : ''} / ${en}, ${reason}${time ? `; waits until ${time}` : ''}`;
}
/** A held message is looked at again this soon: a slot can become free without notice, a process can end. */
const MOVE_RECHECK_MS = 60_000, PROCESS_RECHECK_MS = 30_000;
export function moveRecheckAt({ at, blocked, until }: NativeAutoMove, now: number): number {
  if (!blocked) return Math.max(at ?? 0, now + 1_000);
  if (blocked === 'launcher' || blocked === 'unconfirmed') return now + PROCESS_RECHECK_MS;
  return Math.max(now + 5_000, Math.min(until ?? Infinity, now + MOVE_RECHECK_MS));
}
/** A held message goes out at once when the account opens. This is only for a change that nobody reported. */
export const CLOSED_RECHECK_MS = 5 * 60_000;
/** An older refusal is history: somebody may have done the work elsewhere by now. */
export const REPEAT_WITHIN_MS = 24 * 3_600_000;

const REFUSED = /\bchat-account-unavailable\b/;
/** The launcher had no quota for a start. A limit that Google reports during a turn never looks like this. */
const REFUSED_FOR_QUOTA = /\breason=(?:quota-exhausted|quota-reserved|account-schedule)\b/;

export interface RefusedTurn extends LostTurn {
  /** When the account refused it. */
  at: number;
  /** Not the account but a pause of its machine did. */
  paused?: true;
}

/** The last turn of the chat, if it failed only because the account of the chat was closed. `quota`: or because it had no quota for a start.
 * `pausedAt`: when a pause refused the last start of this chat. The launcher has no text of its own for that, so Pooler goes by its own note. */
export async function refusedTurn(bb: BbPluginApi, threadId: string, quota: boolean, signal?: AbortSignal, pausedAt?: number): Promise<RefusedTurn | null> {
  const { list } = bb.sdk.threads.events;
  const [request] = await list({ threadId, order: 'desc', limit: '1', types: ['client/turn/requested'], signal });
  if (request?.type !== 'client/turn/requested' || request.threadId !== threadId) return null;
  const ends = await list({ threadId, order: 'desc', limit: '4', types: ['provider/error', 'system/error', 'system/thread/interrupted'], signal });
  const after = ends.filter(row => row.seq > request.seq);
  // A person, or BB itself, has stopped it.
  if (after.some(row => row.type === 'system/thread/interrupted')) return null;
  // The failure that a refusal has caused comes after it. An older one is another matter, and its turn may have done work.
  const byPause = (row: { createdAt: number }) => pausedAt !== undefined && request.createdAt <= pausedAt && pausedAt <= row.createdAt;
  const refused = after.find(row => {
    if (row.type !== 'provider/error' && row.type !== 'system/error') return false;
    if (byPause(row)) return true;
    const text = `${row.data.message} ${typeof row.data.detail === 'string' ? row.data.detail : ''}`;
    return REFUSED.test(text) || (quota && REFUSED_FOR_QUOTA.test(text));
  });
  return refused ? { requestId: request.data.requestId, originalRequestId: request.data.retryOfRequestId ?? request.data.requestId,
    sender: (request.data as { originPluginId?: string | null }).originPluginId, at: refused.createdAt, ...(byPause(refused) ? { paused: true as const } : {}) } : null;
}
