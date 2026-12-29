import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { MissedSettings } from './lost-turns.js';

/** BB waits this long for the settings of a turn, then it starts the agent without them. */
export const BB_WAITS_MS = 5_000;
/** An answer that took longer is written to the log with its steps. */
const SLOW_MS = 2_000;
/** By then an answer that still is not there is written to the log as well. */
const HANGS_MS = 30_000;

type Contribute = BbPluginApi['providers']['experimental_contributeEnv'];
type Resolver = Parameters<Contribute>[1];
/** Measures one step. Steps may run side by side. */
export type Timed = <T>(step: string, work: Promise<T>) => Promise<T>;
export const untimed: Timed = (_step, work) => work;

/**
 * Gives BB the settings of a provider, notes the chats that did not get theirs in time,
 * and says in one line what a slow answer waited for: names of steps and times, never a value.
 */
export function envContributor(bb: BbPluginApi, missed: Pick<MissedSettings, 'add'>, now: () => number) {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  bb.onDispose(() => { for (const timer of timers) clearTimeout(timer); });
  const after = (ms: number, action: () => void) => {
    const timer = setTimeout(() => { timers.delete(timer); action(); }, ms);
    timer.unref();
    timers.add(timer);
    return () => { clearTimeout(timer); timers.delete(timer); };
  };
  return (providerId: Parameters<Contribute>[0], resolve: (context: Parameters<Resolver>[0], timed: Timed) => ReturnType<Resolver>) =>
    bb.providers.experimental_contributeEnv(providerId, async context => {
      const from = now(), steps = new Map<string, number | null>();
      const timed: Timed = async (step, work) => {
        const since = now();
        steps.set(step, null);
        try { return await work; } finally { steps.set(step, now() - since); }
      };
      let noted = false, told = false;
      const miss = () => {
        if (noted || context.threadId === null) return;
        noted = true;
        missed.add(context.threadId, from);
      };
      const tell = (ending: string) => {
        const total = now() - from;
        if (told || total < SLOW_MS) return;
        told = true;
        const chat = context.threadId !== null && /^[a-zA-Z0-9_-]{1,160}$/.test(context.threadId) ? ` chat ${context.threadId},` : '';
        bb.log.warn(`Account Pooler settings for ${providerId}:${chat} ${ending} after ${total} ms ` +
          `(${[...steps].map(([step, ms]) => `${step} ${ms === null ? 'not finished' : `${ms} ms`}`).join(', ') || 'no step finished'}).`);
      };
      const done = [after(BB_WAITS_MS, miss), after(HANGS_MS, () => tell('still not given'))];
      try {
        const entries = await resolve(context, timed);
        tell('given');
        return entries;
      } catch (error) {
        // BB starts the agent without the settings then, too.
        miss();
        tell('failed');
        throw error;
      } finally { for (const stop of done) stop(); }
    });
}
