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
  /** Chats that ended but were not finished, or that BB could not tell about. */
  const pending = new Set<string>();
  /** Chats that came back from the archive since BB was last asked about them. */
  const back = new Set<string>();
  const running = new Set<Promise<unknown>>();
  let removal: Promise<unknown> = Promise.resolve();

  const stateOf = async (threadId: string): Promise<"ended" | "wait" | "live" | "unknown"> => {
    let archived = true;
    back.delete(threadId);
    try {
      const thread = await bb.sdk.threads.get({ threadId, signal: AbortSignal.timeout(ANSWER_MS) });
      if (thread.archivedAt === null) return "live";
      if (typeof thread.archivedAt !== "number") return "unknown";
      if (thread.status !== "idle" && thread.status !== "error") return "wait";
    } catch (error) {
      // BB gives this answer for a deleted chat and for one it does not know.
      if (!missing.safeParse(error).success) return "unknown";
      archived = false;
    }
    return busy(threadId) || (archived && tokens.threadKeyAwaitsUse(threadId)) ? "wait" : "ended";
  };

  /** Asks about some chats and returns those whose keys can go. */
  const ask = async (threadIds: readonly string[]) => {
    const states = await Promise.all(threadIds.map(async id => [id, await stateOf(id)] as const));
    const ended: string[] = [];
    for (const [id, state] of states) {
      if (state === "ended") ended.push(id);
      if (state === "live") pending.delete(id);
    }
    return { ended, waiting: states.filter(([, state]) => state === "wait").map(([id]) => id),
      complete: states.every(([, state]) => state !== "unknown") };
  };
  const remove = async (threadIds: readonly string[], mark: number) => {
    const gone = threadIds.filter(id => !back.has(id));
    if (closing.signal.aborted || !gone.length) return;
    // What was given out after the mark belongs to a chat that has come back.
    const run = tokens.removeThreads(gone, mark);
    removal = Promise.allSettled([removal, run]);
    await run;
    for (const id of gone) pending.delete(id);
  };
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(() => undefined, () => undefined).finally(() => { running.delete(settled); });
    running.add(settled);
    return work;
  };
  const failed = () => bb.log.warn("Account Pooler: the pool keys of ended chats could not be removed. It is tried again.");

  const settle = (threadIds: readonly string[]) => tracked((async () => {
    const mark = tokens.threadKeyMark();
    const { ended } = await ask(threadIds);
    await remove(ended, mark);
  })()).catch(failed);

  const end = (threadId: string) => {
    if (closing.signal.aborted) return;
    pending.add(threadId);
    return settle([threadId]);
  };
  bb.events.on("thread.archived", ({ thread }) => end(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => end(thread.id));
  bb.events.on("thread.unarchived", async ({ thread }) => {
    pending.delete(thread.id);
    back.add(thread.id);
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
    let mark = tokens.threadKeyMark(), ended: string[] = [], complete = true;
    for (let start = 0; start < all.length && !signal.aborted; start += GROUP) {
      const answer = await ask(all.slice(start, start + GROUP));
      ended.push(...answer.ended);
      complete &&= answer.complete;
      for (const id of answer.waiting) pending.add(id);
      if (ended.length >= REMOVE_AT_ONCE) {
        await remove(ended, mark);
        mark = tokens.threadKeyMark();
        ended = [];
      }
      await pause(PAUSE_MS, signal);
    }
    // Also after an interruption: BB has confirmed these.
    await remove(ended, mark);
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
      const waiting = [...pending];
      for (let start = 0; start < waiting.length && !signal.aborted; start += GROUP) await settle(waiting.slice(start, start + GROUP));
    }
  } });
  // BB copies the directory of the keys right after the plugin has stopped.
  bb.onDispose(async () => { closing.abort(); await Promise.all(running); });
}
