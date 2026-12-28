import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { releasedService } from "./released-service.js";
import type { HubTokenStore } from "./store.js";

/** BB can return to the previous version shortly after the start, so nothing old is removed before that. */
const FIRST_LOOK_MS = 60_000;
const NEXT_LOOK_MS = 24 * 60 * 60_000;
/** When BB did not answer for every chat. */
const UNFINISHED_LOOK_MS = 10 * 60_000;
/** How often a chat is asked again that is archived but not finished. */
const RETRY_MS = 15_000;
/** One group of questions to BB, and the pause after it: BB answers everybody else in between. */
const GROUP = 20;
const PAUSE_MS = 250;
/** Every removal writes up to 16 files, so the long look collects this many first. */
const REMOVE_AT_ONCE = 200;
const ANSWER_MS = 5_000;
/** Background agents of an archived chat get this long. A count that never ends must not keep the key. */
const BACKGROUND_MS = 24 * 60 * 60_000;

const missing = z.object({ status: z.literal(404), code: z.literal("thread_not_found") });

export interface ThreadKeyRetentionOptions {
  tokens: Pick<HubTokenStore, "threadIds" | "hasThreadKey" | "threadKeyMark" | "threadKeyAwaitsUse" | "removeThreads">;
  /** An answer or a process of the chat still needs its key. */
  busy: (threadId: string) => boolean;
  /** A chat has come back from the archive without a key: a process it still has carries the removed one. */
  returned?: (thread: { id: string; providerId: string }) => void;
}

/** Resolves after the time, or at once on the signal. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref();
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * The key of a chat ends with the chat: at once when it is archived or deleted and nothing of it
 * runs, otherwise right after that. BB asks for the key again before every turn, so a chat that
 * comes back from the archive gets a new one. A key is removed only when BB itself says that its
 * chat is archived or gone; no answer, or one that cannot be read, changes nothing.
 */
export function registerThreadKeyRetention(bb: BbPluginApi, { tokens, busy, returned }: ThreadKeyRetentionOptions) {
  const closing = new AbortController();
  /** The number of events so far. It tells an answer of BB from what happened after the question. */
  let events = 0;
  /** Chats that ended but were not finished, or that BB could not tell about, with the event that said so. */
  const pending = new Map<string, number>();
  /** The event with which a chat last came back from the archive. */
  const returnedAt = new Map<string, number>();
  const running = new Set<Promise<unknown>>();
  /** Settles after every removal so far. It carries no value, or it would keep the results of all of them. */
  let removal: Promise<void> = Promise.resolve();

  const stateOf = async (threadId: string): Promise<"ended" | "wait" | "live" | "unknown"> => {
    let archived = true;
    try {
      const thread = await bb.sdk.threads.get({ threadId, signal: AbortSignal.timeout(ANSWER_MS) });
      if (thread.archivedAt === null) return "live";
      if (typeof thread.archivedAt !== "number") return "unknown";
      if (thread.status !== "idle" && thread.status !== "error") return "wait";
      // Agents that a finished turn left in the background still ask with this key.
      if (thread.activeBackgroundAgentCount > 0 && Date.now() - thread.archivedAt < BACKGROUND_MS) return "wait";
    } catch (error) {
      // BB gives this answer for a deleted chat and for one it does not know.
      if (!missing.safeParse(error).success) return "unknown";
      archived = false;
    }
    return busy(threadId) || (archived && tokens.threadKeyAwaitsUse(threadId)) ? "wait" : "ended";
  };

  /** Taken before BB is asked: the answer is older than every event and every key that comes after it. */
  const moment = () => ({ keys: tokens.threadKeyMark(), events });
  const done = (threadId: string, asked: ReturnType<typeof moment>) => {
    if ((pending.get(threadId) ?? 0) <= asked.events) pending.delete(threadId);
  };
  /** Asks about some chats and returns those whose keys can go. */
  const ask = async (threadIds: readonly string[]) => {
    const asked = moment();
    const states = await Promise.all(threadIds.map(async id => [id, await stateOf(id)] as const));
    const ended: string[] = [];
    for (const [id, state] of states) {
      if (state === "ended") ended.push(id);
      if (state === "live") done(id, asked);
    }
    return { ended, waiting: states.filter(([, state]) => state === "wait").map(([id]) => id),
      complete: states.every(([, state]) => state !== "unknown") };
  };
  const remove = async (threadIds: readonly string[], asked: ReturnType<typeof moment>) => {
    const gone = threadIds.filter(id => (returnedAt.get(id) ?? 0) <= asked.events);
    if (closing.signal.aborted || !gone.length) return;
    const run = tokens.removeThreads(gone, asked.keys);
    removal = Promise.allSettled([removal, run]).then(() => undefined);
    await run;
    for (const id of gone) {
      if (!tokens.hasThreadKey(id)) done(id, asked);
      // It was given out after the question, so BB is asked about this chat again.
      else if (!pending.has(id)) pending.set(id, asked.events);
    }
  };
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(() => undefined, () => undefined).finally(() => { running.delete(settled); });
    running.add(settled);
    return work;
  };
  const failed = () => bb.log.warn("Account Pooler: the pool keys of ended chats could not be removed. It is tried again.");

  const settle = (threadIds: readonly string[]) => tracked((async () => {
    const asked = moment();
    const { ended } = await ask(threadIds);
    await remove(ended, asked);
  })()).catch(failed);

  const end = (threadId: string) => {
    if (closing.signal.aborted) return;
    pending.set(threadId, ++events);
    return settle([threadId]);
  };
  bb.events.on("thread.archived", ({ thread }) => end(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => { returnedAt.delete(thread.id); return end(thread.id); });
  bb.events.on("thread.unarchived", async ({ thread }) => {
    pending.delete(thread.id);
    returnedAt.set(thread.id, ++events);
    // Its key may be going away at this moment.
    await removal;
    if (!tokens.hasThreadKey(thread.id)) returned?.(thread);
  });
  for (const name of ["thread.idle", "thread.failed"] as const)
    bb.events.on(name, ({ thread }) => pending.has(thread.id) ? end(thread.id) : undefined);

  /** Chats that ended while nobody listened: before this version, or while the plugin was off. False when it has to be repeated. */
  const look = async (signal: AbortSignal): Promise<boolean> => {
    // A BB that knows no chat at all is not asked about single ones.
    const known = await bb.sdk.threads.list({ includeHidden: true, limit: 1, signal: AbortSignal.timeout(ANSWER_MS) });
    if (!Array.isArray(known) || !known.length) return false;
    const all = tokens.threadIds();
    let asked = moment(), ended: string[] = [], complete = true;
    for (let start = 0; start < all.length && !signal.aborted; start += GROUP) {
      const answer = await ask(all.slice(start, start + GROUP));
      ended.push(...answer.ended);
      complete &&= answer.complete;
      for (const id of answer.waiting) if (!pending.has(id)) pending.set(id, events);
      if (ended.length >= REMOVE_AT_ONCE) {
        await remove(ended, asked);
        asked = moment();
        ended = [];
      }
      await pause(PAUSE_MS, signal);
    }
    // Also after an interruption: BB has confirmed these.
    await remove(ended, asked);
    return complete;
  };

  releasedService(bb, "thread-key-retention", { async start(signal) {
    let nextLook = performance.now() + FIRST_LOOK_MS;
    while (!signal.aborted) {
      await pause(RETRY_MS, signal);
      if (signal.aborted) return;
      if (performance.now() >= nextLook) {
        const complete = await tracked(look(signal)).catch(() => { failed(); return false; });
        nextLook = performance.now() + (complete ? NEXT_LOOK_MS : UNFINISHED_LOOK_MS);
      }
      const waiting = [...pending.keys()];
      for (let start = 0; start < waiting.length && !signal.aborted; start += GROUP) await settle(waiting.slice(start, start + GROUP));
    }
  } });
  // BB copies the directory of the keys right after the plugin has stopped.
  bb.onDispose(async () => { closing.abort(); await Promise.all(running); });
}
