import type { BbPluginApi, PluginTurnFailedEvent } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { HOME_PROVIDER, type ChatHomes, type ChatState } from './closed-chats.js';
import { isLiveRetry, REPEATS_ITSELF } from './quota-wake.js';
import { releasedService } from './released-service.js';

/**
 * The launcher of Antigravity ends a running turn when Pooler has not confirmed its session in time. The work so far
 * stays in the session of the agent. Here such a turn is told apart from every other failure and goes on, with a
 * message of its own, as soon as the machine is admitted again.
 */
const KEY = 'cut-turns-v1';
const MOST = 256;
const savedSchema = z.array(z.object({
  threadId: z.string().min(1).max(160),
  /** The turn that was cut. Whatever the chat got after it has priority. */
  requestId: z.string().min(1).max(160),
  at: z.number(),
  next: z.number(),
  /** The message was handed to BB at this moment, and BB has not reported the outcome. */
  sending: z.number().optional(),
  /** The message waits in the queue of BB. */
  queued: z.literal(true).optional(),
  /** The last continuation could not start, because the key of the machine was locked away. */
  locked: z.literal(true).optional(),
})).max(MOST);
type Cut = z.infer<typeof savedSchema>[number];

export const MOST_CONTINUATIONS = 3;
/** Before the first, the second and the third continuation. Pooler sees only its own side of the connection, so each takes longer. */
const CONTINUE_AFTER_MS = [10_000, 2 * 60_000, 10 * 60_000] as const;
const RECHECK_MS = 15_000, LATER_RECHECK_MS = 60_000, RECHECK_OFTEN_MS = 5 * 60_000;
/** While the screen of a Mac is locked. The machine is only asked; nothing is started and nothing appears in the chat. */
const LOCKED_RECHECK_MS = 60_000, LOCKED_LATER_RECHECK_MS = 5 * 60_000, LOCKED_RECHECK_OFTEN_MS = 30 * 60_000;
/** After the first, second … continuation in a row that the key has stopped. More than one means that the machine said the key
 * was ready and it was not, so each takes longer, and after the last one a person has to look. */
const LOCKED_AGAIN_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
/** An older turn is history: somebody may have done the work elsewhere by now. */
export const CONTINUE_WITHIN_MS = 6 * 3_600_000;
/** BB may still be working on a message that the copy of the plugin before this one has sent. */
const SENDING_MS = 60_000;
/** Turns that were cut while the plugin was away. */
const MISSED_WITHIN_MS = 10 * 60_000;
const DECIDE_WITHIN_MS = 6_000;
/** After its start the plugin looks for them again while BB does not answer. */
const LOOKS = 5, LOOK_AGAIN_MS = 5_000;
/** The cut ends a question that is open at that moment. */
const QUESTION_SLACK_MS = 10_000;

/** From the last line of the launcher until BB has recorded the failure. */
const REPORT_DELAY_MS = 1_000;

/** What the agent reads. BB does not show it in the chat, as it does with the text of its own retry. */
export const CONTINUATION = [`Предыдущий ход прерван обрывом связи. Это сообщение отправил Account Pooler, а не пользователь.
Команда или правка, которая шла в момент обрыва, могла выполниться целиком, частично или не выполниться совсем. Не запускай её повторно вслепую: сначала проверь состояние и результат. Затем продолжай с того места, где работа остановилась.`, `The previous turn was cut off by a lost connection. Account Pooler sent this message, not the user.
The command or edit that was running then may have finished, partly finished or not run at all. Do not run it again blindly: check the state and its result first. Then go on from where the work stopped.`].join('\n\n');

/** BB writes `unexpectedly` only when the agent had its session already. A launch that has not come that far ends without this word. */
const EXIT = /^ACP agent "[^"\n]{1,80}" exited( unexpectedly)? \(code 70(?:, signal null)?\): /;
const STOPPED = /^Native stop ms=(\d+) sigkill=(?:yes|no|unknown)$/;
const ATTEMPT = /^Pooler admission phase=([a-z]+) attempt=\d+ request=\S+ budgetMs=\d+ lastPollAgeMs=(\d+|none) class=(.+)$/;
/** The launcher reports only its last three failed requests. */
const REPORTED = 3;
/** No answer, or none that decides anything. A refusal has another class. */
const NO_ANSWER = /^(?:transport-timeout|transport-or-transient|http httpStatus=50[234])$/;
/** The launcher has fixed texts for the reason of its last poll. Only these say that nobody has answered it: its term, the connection,
 * a gateway, a Pooler that is being replaced, and a network check that has not come back in time. */
const NOT_ANSWERED = new RegExp('^Pooler active admission poll (?:ran out of time|failed: Pooler admission (?:response timed out|' +
  'transport failure \\((?:timeout|connection refused|connection lost)\\)|temporarily unavailable \\(HTTP (?:50[234]|' +
  '503: plugin is being replaced|503: native-guard-unavailable, Guard: timeout)\\)))$');
/** Without a name server or a route it ends the turn at the first failed poll and names only the failure. A launch reports the same. */
const NO_ROUTE = /^Pooler admission transport failure \((?:DNS failure|TLS failure|transport error)\)$/;
/** The launcher of a server gives no reason, only this name, also for a poll that was refused. */
const ON_SERVER = 'AGY session-refused reason=', POLL_FAILED = `${ON_SERVER}poll-failed`;
/** The term of a session ran out before the launcher could ask again, for example because it stood still itself. A launch, a queue
 * and a prompt that waits for its admission have a term too, and a server has one name for all of them. */
const TERM_OVER = 'Pooler admission deadline expired', TERM_OVER_ON_SERVER = `${ON_SERVER}admission-timeout`;
/** Behind HTTP 503 there may be a pause or a refused network check, and this text does not tell. */
const SILENCE = /^(?:transport-timeout|transport-or-transient|http httpStatus=50[24])$/;

interface LauncherReport { running: boolean; lines: string[]; attempts: { phase: string; age: number | null; result: string }[] }
function launcherReport(text: string): LauncherReport | null {
  const exit = EXIT.exec(text);
  if (!exit) return null;
  const lines = text.slice(exit[0].length).split('\n').map(line => line.trim()).filter(Boolean);
  return { running: exit[1] !== undefined, lines, attempts: lines.flatMap(line => {
    const found = ATTEMPT.exec(line);
    return found ? [{ phase: found[1]!, age: found[2] === 'none' ? null : Number(found[2]), result: found[3]! }] : [];
  }) };
}
/** The launcher itself has ended a running session, because its polls got no answer. */
export function isCut(text: string): boolean {
  const report = launcherReport(text);
  if (!report || !report.lines.some(line => STOPPED.test(line))) return false;
  const { lines, attempts } = report, results = (wanted: string) => attempts.filter(({ phase }) => phase === wanted).map(({ result }) => result);
  const polls = results('poll'), releases = results('release'), unanswered = polls.every(result => NO_ANSWER.test(result));
  // The slot is given back after the stop. How that went says nothing about the reason, but it may have pushed the polls out of the report.
  if (lines.some(line => NOT_ANSWERED.test(line))) return unanswered;
  const pushedOut = !polls.length && releases.length === REPORTED;
  if (lines.some(line => NO_ROUTE.test(line))) return pushedOut || polls.length > 0;
  const termOver = polls.at(-1) === 'deadline' && polls.slice(0, -1).every(result => SILENCE.test(result));
  // A launcher that is no server has no term between two messages, so here the text itself says that a turn was running.
  if (lines.includes(TERM_OVER)) return termOver || pushedOut;
  if (lines.includes(TERM_OVER_ON_SERVER)) return termOver;
  // A refused poll has an answer, so the connection works and the slot is given back at once: no three attempts.
  return lines.includes(POLL_FAILED) && (polls.length ? unanswered : pushedOut && releases.slice(0, -1).every(result => NO_ANSWER.test(result)));
}
/** Did the agent get the message of this turn? A launch that was cut had no session yet. The launcher of a server keeps its slot
 * between two messages and hands over the next one only after a new answer of Pooler: without one since then, it still had the message.
 * Elsewhere each message is admitted anew, and the first answer to a poll comes later. */
export function wasHandedOver(text: string, requestedAt: number, failedAt: number): boolean {
  const report = launcherReport(text);
  if (!report?.running) return false;
  const last = report.attempts.at(-1);
  if (!last || last.age === null) return !report.lines.some(line => line.startsWith(ON_SERVER));
  const stop = last.phase === 'poll' ? Number(report.lines.map(line => STOPPED.exec(line)?.[1]).find(Boolean) ?? 0) : 0;
  return failedAt - last.age - stop >= requestedAt + REPORT_DELAY_MS;
}
/** The launcher has not reached Pooler at all, so nothing has started. Counts only for a continuation: a message of a person is not repeated here. */
export function neverReached(text: string): boolean {
  const report = launcherReport(text);
  return report !== null && report.attempts.length > 0 && !report.lines.some(line => STOPPED.test(line)) &&
    report.attempts.every(({ phase, result }) => phase === 'acquire' && /^transport-(?:timeout|or-transient)$/.test(result));
}
/** The launcher on a Mac could not open its SSH connection, word for word. It starts the agent only afterwards.
 * «ключ не принят. macOS отдаёт пароль ключа только при разблокированном экране: разблокируйте экран Mac и выполните
 * /usr/bin/ssh-add --apple-use-keychain ~/.ssh/id_…, затем повторите» */
const KEY_LOCKED = /^Mac Pooler egress SSH unavailable: \u043a\u043b\u044e\u0447 \u043d\u0435 \u043f\u0440\u0438\u043d\u044f\u0442\. macOS \u043e\u0442\u0434\u0430\u0451\u0442 \u043f\u0430\u0440\u043e\u043b\u044c \u043a\u043b\u044e\u0447\u0430 \u0442\u043e\u043b\u044c\u043a\u043e \u043f\u0440\u0438 \u0440\u0430\u0437\u0431\u043b\u043e\u043a\u0438\u0440\u043e\u0432\u0430\u043d\u043d\u043e\u043c \u044d\u043a\u0440\u0430\u043d\u0435: \u0440\u0430\u0437\u0431\u043b\u043e\u043a\u0438\u0440\u0443\u0439\u0442\u0435 \u044d\u043a\u0440\u0430\u043d Mac \u0438 \u0432\u044b\u043f\u043e\u043b\u043d\u0438\u0442\u0435 \/usr\/bin\/ssh-add --apple-use-keychain ~\/\.ssh\/id_[a-z0-9_]+(?: ~\/\.ssh\/id_[a-z0-9_]+)*, \u0437\u0430\u0442\u0435\u043c \u043f\u043e\u0432\u0442\u043e\u0440\u0438\u0442\u0435$/;
/** The launch has ended because the key was locked away, before there was a session. Like the above it counts only for a continuation. */
export function keyWasLocked(text: string): boolean {
  const report = launcherReport(text);
  return report !== null && !report.running && report.lines.length === 1 && KEY_LOCKED.test(report.lines[0]!);
}

const isContinuation = (input: unknown) => Array.isArray(input) && input.length === 1 && (input[0] as { text?: unknown })?.text === CONTINUATION;

export interface CutTurn {
  requestId: string;
  /** When BB has recorded the message and the failure. */
  requestedAt: number;
  at: number;
  /** How often this work has been continued already, since the message that began it. */
  continued: number;
  /** How many continuations in a row the locked key has stopped since then. They have not reached the agent and do not count above. */
  locked: number;
}
/** The last turn of the chat, if it was cut and nobody has stopped it or was asked something in it. */
export async function cutTurn(bb: BbPluginApi, thread: ChatState, signal?: AbortSignal): Promise<CutTurn | null> {
  const threadId = thread.id, { list } = bb.sdk.threads.events, most = 20;
  const requests = (await list({ threadId, order: 'desc', limit: String(most), types: ['client/turn/requested'], signal }))
    .flatMap(row => row.type === 'client/turn/requested' && row.threadId === threadId ? [row] : []);
  const last = requests[0];
  if (!last) return null;
  const [ends, questions] = await Promise.all([
    list({ threadId, order: 'desc', limit: '40', types: ['provider/error', 'system/error', 'system/thread/interrupted'], signal }),
    list({ threadId, order: 'desc', limit: '10', types: ['system/interaction/lifecycle'], signal }),
  ]);
  const after = ends.filter(row => row.seq > last.seq), failure = after[0];
  // A person, or BB itself, has stopped it.
  if (!failure || after.some(row => row.type === 'system/thread/interrupted')) return null;
  if (failure.type !== 'provider/error' && failure.type !== 'system/error') return null;
  const textOf = ({ data }: { data: { detail?: string; message: string } }) => typeof data.detail === 'string' ? data.detail : data.message;
  /** The last failure of each of these turns. */
  const failures = requests.map((row, index) => ends.flatMap(end => (end.type === 'provider/error' || end.type === 'system/error') &&
    end.seq > row.seq && (index === 0 || end.seq < requests[index - 1]!.seq) ? [end] : [])[0]);
  const stoppedByKey = (index: number) => isContinuation(requests[index]!.data.input) && failures[index] !== undefined && keyWasLocked(textOf(failures[index]!));
  let locked = 0;
  while (locked < requests.length && stoppedByKey(locked)) locked++;
  // The turn whose work goes on: the agent knows nothing of what the key has stopped.
  const cut = requests[locked], cutFailure = failures[locked], text = textOf(failure);
  if (!cut || !cutFailure) return null;
  // Only what the agent has got can go on. The message of Pooler itself may be sent again.
  if (isContinuation(last.data.input) ? !isCut(text) && !neverReached(text) && !locked : !isCut(text) || !wasHandedOver(text, last.createdAt, failure.createdAt)) return null;
  const seen = new Set<string>();
  for (const row of questions) {
    if (row.type !== 'system/interaction/lifecycle' || row.seq < last.seq) continue;
    const { id, status } = row.data.interaction;
    // The newest record of each question counts.
    if (seen.has(id)) continue;
    seen.add(id);
    if (status === 'pending' || status === 'resolving' || (status !== 'resolved' && row.createdAt >= failure.createdAt - QUESTION_SLACK_MS)) return null;
  }
  // Back to the message that began this work: retries and continuations belong to it.
  let continued = 0, original: typeof last | undefined;
  for (const [index, row] of requests.entries()) {
    if (isContinuation(row.data.input)) continued += stoppedByKey(index) ? 0 : 1;
    else if (!row.data.retryOfRequestId) { original = row; break; }
  }
  // Too long a chain to see its beginning is one that has had its chances.
  if (!original && requests.length === most) continued = MOST_CONTINUATIONS;
  const sender = (original?.data as { originPluginId?: string | null } | undefined)?.originPluginId;
  // Automations and workflows repeat their failed work themselves.
  if (REPEATS_ITSELF.has((sender === undefined ? thread.originPluginId : sender) ?? '')) return null;
  return { requestId: last.data.requestId, requestedAt: cut.createdAt, at: cutFailure.createdAt, continued, locked };
}

type QueueEntry = Awaited<ReturnType<BbPluginApi['sdk']['threads']['queue']['list']>>[number];
const isOurs = (row: QueueEntry) => row.payload.kind === 'inline' && isContinuation(row.content);
/** Agents and BB itself may have written to the failed chat meanwhile. That waits behind the work that goes on. */
const isPersons = (row: QueueEntry) => row.payload.kind === 'inline' && !isOurs(row) && row.initiator === 'user';

type Hold = { action: 'wait'; reason: string; sendAt: number };
type Decision = Hold | { action: 'reject'; message: string } | { action: 'proceed' };
const STALE = 'Продолжение отменено: в чате уже есть новое сообщение или его остановили / Continuation cancelled: the chat has newer work or was stopped.';
const LATER = 'Продолжение отложено: аккаунт чата сейчас не принимает ход / Continuation postponed: the account of the chat does not take a turn now.';
const UNVERIFIED = 'Пул проверяет, можно ли продолжить ход / The pool checks whether the turn can go on';

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const end = () => { clearTimeout(timer); signal.removeEventListener('abort', end); resolve(); }, timer = setTimeout(end, ms);
  signal.addEventListener('abort', end);
});

export interface CutTurns {
  /** True when this failure is a cut turn: nothing else has to look after it. */
  failed(thread: ChatState, requestId: PluginTurnFailedEvent['requestId']): Promise<boolean>;
  /** Null: the dispatch does not carry a continuation. `hold`: must a message of this chat wait anyway? */
  dispatch(asked: { threadId: string; originPluginId: string | null; input: unknown; queued: readonly QueueEntry[] }, hold: () => Promise<Hold | null>): Promise<Decision | null>;
}

export async function registerCutTurns(bb: BbPluginApi, homes: Pick<ChatHomes, 'readmits' | 'heldUntil' | 'keyReady'>, now: () => number): Promise<CutTurns> {
  const loaded = savedSchema.safeParse((await bb.storage.kv.get(KEY)) ?? []);
  if (!loaded.success) bb.log.warn('Журнал прерванных ходов повреждён и начат заново / The journal of cut turns is malformed and was started anew.');
  const cuts = new Map((loaded.success ? loaded.data : []).map(cut => [cut.threadId, cut]));
  let disposed = false, tail: Promise<unknown> = Promise.resolve(), timer: ReturnType<typeof setTimeout> | undefined, started = false;
  const busy = new Set<string>();
  bb.onDispose(() => { disposed = true; clearTimeout(timer); });
  const save = () => {
    const saved = tail.then(async () => { if (!disposed) await bb.storage.kv.set(KEY, [...cuts.values()]); });
    tail = saved.catch(() => undefined);
    return saved;
  };
  const label = (threadId: string) => /^[a-zA-Z0-9_-]{1,160}$/.test(threadId) ? threadId : '?';
  const say = (threadId: string, [ru, en]: readonly [string, string], level: 'info' | 'warn' = 'info') => bb.log[level](`Чат ${label(threadId)}: ${ru} / Chat ${label(threadId)}: ${en}`);

  function watch() {
    clearTimeout(timer);
    const times = [...cuts.values()].filter(cut => !busy.has(cut.threadId)).map(cut => cut.next);
    if (disposed || !started || !times.length) return;
    timer = setTimeout(() => void run(), Math.min(Math.max(Math.min(...times) - now(), 100), 60_000));
  }
  async function run() {
    const due = [...cuts.values()].filter(cut => cut.next <= now() && !busy.has(cut.threadId));
    for (const cut of due) busy.add(cut.threadId);
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, due.length) }, async () => {
      while (!disposed && index < due.length) {
        const cut = due[index++]!;
        try { await goOn(cut); }
        catch { await later(cut).catch(() => undefined); }
        finally { busy.delete(cut.threadId); }
      }
    }));
    watch();
  }
  const mine = (cut: Cut) => !disposed && cuts.get(cut.threadId) === cut;
  async function drop(cut: Cut) {
    if (!mine(cut)) return;
    cuts.delete(cut.threadId);
    await save();
  }
  async function later(cut: Cut, wait = now() - cut.at < RECHECK_OFTEN_MS ? RECHECK_MS : LATER_RECHECK_MS) {
    if (!mine(cut)) return;
    delete cut.sending; delete cut.queued;
    cut.next = now() + wait;
    await save();
  }
  /** Is this turn still the last thing that happened in its chat? */
  async function stands(cut: Cut): Promise<CutTurn | null> {
    const thread = await bb.sdk.threads.get({ threadId: cut.threadId });
    if (thread.status !== 'error' || thread.archivedAt != null || thread.deletedAt != null) return null;
    const turn = await cutTurn(bb, thread);
    return turn?.requestId === cut.requestId ? turn : null;
  }
  const queueOf = (threadId: string) => bb.sdk.threads.queue.list({ threadId });

  async function goOn(cut: Cut) {
    const { threadId } = cut, turn = await stands(cut);
    const queue = await queueOf(threadId), waiting = queue.find(isOurs);
    if (!turn || queue.some(isPersons)) {
      if (waiting) await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: waiting.id });
      return drop(cut);
    }
    if (cut.at + CONTINUE_WITHIN_MS <= now()) {
      if (waiting) await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: waiting.id });
      say(threadId, cut.locked ? ['ключ SSH этого Mac не стал доступен за 6 часов, прерванный ход не продолжен', 'the SSH key of this Mac was not available within 6 hours, the cut turn was not continued'] :
        ['связь не вернулась за 6 часов, прерванный ход не продолжен', 'the connection was not back within 6 hours, the cut turn was not continued'], 'warn');
      return drop(cut);
    }
    // Somebody repeats the turn already.
    if (queue.some(isLiveRetry)) {
      if (waiting) await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: waiting.id });
      return later(cut);
    }
    // BB has it already. It asks the hook of this plugin before it sends it.
    if (waiting) { cut.queued = true; cut.sending ??= now(); cut.next = now() + LATER_RECHECK_MS; return save(); }
    if ((await bb.sdk.threads.interactions.list({ threadId })).length) return later(cut, LATER_RECHECK_MS);
    // Each launch that fails leaves an error in the chat, so the machine is asked first.
    if (cut.locked && !await homes.keyReady(threadId)) return later(cut, now() - cut.at < LOCKED_RECHECK_OFTEN_MS ? LOCKED_RECHECK_MS : LOCKED_LATER_RECHECK_MS);
    const admission = await homes.readmits(threadId);
    if (admission === 'never') return drop(cut);
    if (admission === 'later') return later(cut);
    // The check took a while.
    if (!await stands(cut) || !mine(cut)) return drop(cut);
    // First the record. While the outcome is unknown the message may still arrive, also for a new copy of the plugin: no second one until then.
    cut.sending = now(); cut.next = now() + SENDING_MS;
    await save();
    const count = `${turn.continued + 1}/${MOST_CONTINUATIONS}`;
    try {
      // `start`: a chat that has begun to work meanwhile refuses it.
      const result = await bb.sdk.threads.send({ threadId, mode: 'start', input: [{ type: 'text', text: CONTINUATION, mentions: [], visibility: 'agent-only' }] });
      say(threadId, [`ход прервала потеря связи с Pooler, он продолжен (${count})`, `its turn was cut by a lost connection to Pooler and goes on (${count})`]);
      if (result.delivery !== 'queued') return drop(cut);
      if (mine(cut)) { cut.queued = true; await save(); }
    } catch {
      // Refused, or the answer was lost: the next look tells which.
      if (await arrived(cut).catch(() => true)) return;
      await later(cut);
    }
  }
  /** True also while that cannot be told. */
  async function arrived(cut: Cut): Promise<boolean> {
    return (await queueOf(cut.threadId)).some(isOurs) || !await stands(cut);
  }

  async function failed(thread: ChatState, requestId: string): Promise<boolean> {
    if (disposed || thread.providerId !== HOME_PROVIDER || thread.status !== 'error' || thread.archivedAt != null) return false;
    const turn = await cutTurn(bb, thread);
    if (!turn || turn.requestId !== requestId) return false;
    const known = cuts.get(thread.id);
    if (known?.requestId === requestId) return true;
    // A computer that slept reports the cut when it wakes up. The hours count from the end of its last confirmed term.
    const held = homes.heldUntil(thread.id), at = held !== undefined && held >= turn.requestedAt ? Math.min(turn.at, held) : turn.at;
    if (at + CONTINUE_WITHIN_MS <= now()) {
      say(thread.id, ['ход прерван больше 6 часов назад и не продолжен', 'its turn was cut more than 6 hours ago and was not continued'], 'warn');
      return true;
    }
    if (turn.continued >= MOST_CONTINUATIONS) {
      say(thread.id, [`ход снова прерван после ${MOST_CONTINUATIONS} продолжений, дальше только вручную`, `its turn was cut again after ${MOST_CONTINUATIONS} continuations, a person has to go on`], 'warn');
      return true;
    }
    if (turn.locked > LOCKED_AGAIN_MS.length) {
      say(thread.id, ['Mac снова не принял ключ SSH, хотя экран открыт, дальше только вручную', 'the Mac has refused the SSH key again although its screen is unlocked, a person has to go on'], 'warn');
      return true;
    }
    if (turn.locked === 1) say(thread.id, ['продолжение не запустилось: экран Mac закрыт, и ключ SSH недоступен. Pooler повторит, когда ключ станет доступен, но не позже 6 часов после обрыва',
      'the continuation did not start: the screen of the Mac is locked and its SSH key is not available. Pooler tries again when it is, at most 6 hours after the cut'], 'warn');
    if (!known && cuts.size >= MOST) { bb.log.warn('Журнал прерванных ходов полон / The journal of cut turns is full.'); return true; }
    cuts.set(thread.id, { threadId: thread.id, requestId, at, ...(turn.locked ? { locked: true as const } : {}),
      next: Math.max(now(), turn.at) + (turn.locked ? LOCKED_AGAIN_MS[turn.locked - 1]! : CONTINUE_AFTER_MS[turn.continued]!) });
    await save();
    watch();
    return true;
  }

  // The chat goes on, or is gone: what still waits for it in the queue is out of date.
  for (const name of ['thread.active', 'thread.idle', 'thread.archived', 'thread.deleted'] as const) bb.events.on(name, async ({ thread }) => {
    const cut = cuts.get(thread.id);
    if (!cut || disposed) return;
    const { queued } = cut;
    try {
      await drop(cut);
      if (!queued || name === 'thread.deleted') return;
      const waiting = (await queueOf(thread.id)).find(isOurs);
      if (waiting) await bb.sdk.threads.queuedMessages.delete({ threadId: thread.id, queuedMessageId: waiting.id });
    } catch { if (!disposed) bb.log.warn('Не удалось убрать устаревшее продолжение хода / Could not remove an outdated continuation of a turn.'); }
  });
  releasedService(bb, 'cut-turn-recovery', {
    async start(signal) {
      started = true;
      watch();
      // BB does not report again what failed while the plugin was being replaced. It has much to do then and may not answer at once.
      const since = now() - MISSED_WITHIN_MS;
      for (let tries = 1; !disposed && !signal.aborted; tries++) {
        let missing = false;
        try {
          const threads = (await bb.sdk.threads.list({ archived: false, includeHidden: true, signal }))
            .filter(thread => thread.status === 'error' && thread.providerId === HOME_PROVIDER && thread.updatedAt >= since && !cuts.has(thread.id));
          for (const thread of threads) {
            if (disposed || signal.aborted) return;
            try {
              const turn = await cutTurn(bb, thread, signal);
              if (turn && !cuts.has(thread.id)) await failed(thread, turn.requestId);
            } catch { missing = true; }
          }
        } catch { missing = true; }
        if (!missing || disposed || signal.aborted) return;
        if (tries === LOOKS) return bb.log.warn('Не удалось найти ходы, прерванные во время обновления плагина / Could not look for turns that were cut while the plugin was being updated.');
        await pause(LOOK_AGAIN_MS, signal);
      }
    },
  });

  return {
    failed,
    async dispatch({ threadId, originPluginId, input, queued }, hold) {
      const ours = queued.length ? queued.some(isOurs) : originPluginId === bb.pluginId && isContinuation(input);
      if (!ours) return null;
      const inQueue = queued.length > 0, cut = cuts.get(threadId);
      const unsure: Decision = inQueue ? { action: 'wait', reason: UNVERIFIED, sendAt: now() + 10_000 } : { action: 'reject', message: LATER };
      const decide = async (): Promise<Decision> => {
        const valid = cut && cut.sending !== undefined && await stands(cut);
        const held = valid ? await hold() : null;
        // Last, because `hold` takes a while and this message may have waited for a slot before: a newer one of a person goes alone.
        const [queue, questions] = await Promise.all([queueOf(threadId), bb.sdk.threads.interactions.list({ threadId })]);
        if (!valid || !mine(cut) || cut.at + CONTINUE_WITHIN_MS <= now() || questions.length || [...queued, ...queue].some(row => isPersons(row) || isLiveRetry(row))) {
          if (!inQueue) return { action: 'reject', message: STALE };
          // BB repeats a refused message of the queue and then reports it as failed. What stands beside this one is asked again.
          await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: queued.find(isOurs)!.id });
          return { action: 'wait', reason: UNVERIFIED, sendAt: now() + 2_000 };
        }
        if (!held) return { action: 'proceed' };
        // Not into the queue for that: there a person would find a message that nobody has written.
        return inQueue ? held : { action: 'reject', message: LATER };
      };
      // BB itself waits 10 seconds for the answer of the hook, and takes none for a failure.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { return await Promise.race([decide(), new Promise<Decision>(resolve => { timer = setTimeout(() => resolve(unsure), DECIDE_WITHIN_MS); })]); }
      catch { return unsure; } finally { clearTimeout(timer); }
    },
  };
}
