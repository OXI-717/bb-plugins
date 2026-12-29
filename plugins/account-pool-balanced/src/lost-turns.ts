import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

/**
 * While BB replaces this plugin, it starts turns without the settings of the pool and does not report it. It does
 * the same when the settings of one chat fail or come too late. The agent then has no sign-in.
 * Here both are remembered and such a turn is told apart from other failures.
 */
const KEY = 'pool-pauses-v1';
const stateSchema = z.object({
  /** The plugin was switched off, not replaced: what ran without the pool was meant to. */
  off: z.boolean().optional(),
  pauses: z.array(z.object({ from: z.number(), to: z.number().optional() })).max(16),
});
export interface Pause { from: number; to: number }

/** A longer absence is not an update. */
const LONGEST_PAUSE_MS = 10 * 60_000;
/** A turn of the pause may fail later than the pause ends. */
const REMEMBER_MS = 60 * 60_000;
/** Versions up to 0.4.177 and a crash leave no mark. Then only the last minute before the start counts. */
const UNMARKED_PAUSE_MS = 60_000;
/** BB forgets the plugin a moment before it tells the plugin to stop. */
const SLACK_MS = 5_000;

export const LOST_REASON = 'Ход начался без пула, пока обновлялся Account Pooler / The turn started without the pool while Account Pooler was being updated';
export const LATE_REASON = 'Ход начался без пула: настройки Account Pooler не успели к его началу / The turn started without the pool: the settings of Account Pooler came too late';
export const isLostReason = (reason: string) => reason === LOST_REASON || reason === LATE_REASON;

const MISSED_KEY = 'pool-missed-settings-v1';
const MOST_MISSED = 64;
/** BB records the turn only after it has given up on the settings: three to four seconds later on a busy server. */
const RECORDED_WITHIN_MS = 60_000;
const missedSchema = z.array(z.object({ threadId: z.string().min(1).max(200), from: z.number(), to: z.number() })).max(MOST_MISSED);

/** The chats whose settings BB did not get, each with the time in which their turn is recorded. */
export class MissedSettings {
  private known: z.infer<typeof missedSchema> = [];
  constructor(private readonly kv: BbPluginApi['storage']['kv'], private readonly now: () => number) {}

  /** Adds what the copy of the plugin before this one has left. */
  async open(): Promise<void> {
    const saved = missedSchema.safeParse(await this.kv.get(MISSED_KEY));
    if (saved.success) this.known = this.fresh([...saved.data, ...this.known]);
  }

  /** Holds from now on. The record is only for the next copy, so nobody waits for it. */
  add(threadId: string, from: number): void {
    this.known = this.fresh([...this.known, { threadId, from, to: this.now() + RECORDED_WITHIN_MS }]);
    void this.kv.set(MISSED_KEY, this.known).catch(() => undefined);
  }

  any(): boolean { return this.fresh(this.known).length > 0; }
  of(threadId: string): Pause[] { return this.fresh(this.known).filter(missed => missed.threadId === threadId); }
  private fresh(all: typeof this.known) { return all.filter(missed => this.now() - missed.to <= REMEMBER_MS).slice(-MOST_MISSED); }
}

export class PoolPauses {
  /** Empty until the plugin serves again. */
  current: Pause[] = [];
  private started = false;
  constructor(private readonly kv: BbPluginApi['storage']['kv'], private readonly now: () => number) {}

  /** The plugin gives BB its settings again. */
  async open(): Promise<void> {
    const raw = await this.kv.get(KEY), at = this.now(), parsed = stateSchema.safeParse(raw ?? { pauses: [] });
    const state = parsed.success ? parsed.data : { pauses: [] };
    const unmarked = !state.off && !state.pauses.some(pause => pause.to === undefined);
    this.current = [...state.pauses, ...(unmarked ? [{ from: at - UNMARKED_PAUSE_MS }] : [])]
      .map(pause => ({ from: pause.from, to: pause.to ?? at }))
      .filter(pause => pause.to >= pause.from && pause.to - pause.from <= LONGEST_PAUSE_MS && at - pause.to <= REMEMBER_MS)
      .slice(-15);
    this.started = true;
    await this.kv.set(KEY, { pauses: this.current });
  }

  /** A copy that never served leaves the mark of the one before it. */
  async close(from: number, off: () => Promise<boolean>): Promise<void> {
    if (!this.started) return;
    this.started = false;
    // First the mark: BB may not wait for the answer about the switch.
    await this.kv.set(KEY, { pauses: [...this.current, { from }] });
    if (await off()) await this.kv.set(KEY, { off: true, pauses: this.current });
  }

  recent(): Pause[] { return this.current.filter(pause => this.now() - pause.to <= REMEMBER_MS); }
  /** Failures before this moment belong to no known pause. */
  since(): number { return Math.min(...this.recent().map(pause => pause.from)) - SLACK_MS; }
}

/** Launchers that refuse to start an agent without the pool. BB then keeps no record of the settings. */
const REFUSED_LAUNCH = /without its Account Pooler context|Pool transport configuration refused\.|devin-pool\.mjs/;
/** The Cursor launcher says this also when its check failed through the pool. Alone it counts only for a chat that had no pool settings before. */
const CURSOR_CHECK = /\[CURSOR_USAGE_UNAVAILABLE\]/;

export interface LostTurn {
  requestId: string;
  originalRequestId: string;
  /** Undefined: this host does not name the plugin that sent a turn. */
  sender: string | null | undefined;
}

/** The last turn of the chat, if BB started it in a pause and without this plugin. BB records with every launch
 * which plugin gave which variable, so the text of the error decides only where the launch itself was refused. */
export async function lostTurn(bb: BbPluginApi, threadId: string, pauses: readonly Pause[], failedAt: number): Promise<LostTurn | null> {
  if (!pauses.length) return null;
  const { list } = bb.sdk.threads.events;
  const [request] = await list({ threadId, order: 'desc', limit: '1', types: ['client/turn/requested'] });
  if (request?.type !== 'client/turn/requested' || request.threadId !== threadId) return null;
  if (!pauses.some(pause => request.createdAt <= pause.to)) return null;
  const [launches, ends, starts] = await Promise.all([
    list({ threadId, order: 'desc', limit: '1', types: ['provider.env-resolved'] }),
    list({ threadId, order: 'desc', limit: '4', types: ['provider/error', 'system/error', 'system/thread/interrupted'] }),
    list({ threadId, order: 'desc', limit: '1', types: ['turn/started'] }),
  ]);
  const launch = launches[0]?.type === 'provider.env-resolved' ? launches[0] : null;
  const after = ends.filter(row => row.seq > request.seq);
  // A person, or BB itself, has stopped it.
  if (after.some(row => row.type === 'system/thread/interrupted')) return null;
  // Only names of plugins are looked at, never a value.
  const pooled = launch?.data.entries.some(entry => typeof entry.source === 'object' && 'plugin' in entry.source && entry.source.plugin === bb.pluginId);
  const launched = launch !== null && launch.seq > request.seq;
  const refused = !launched && after.some(row => {
    if (row.type !== 'provider/error' && row.type !== 'system/error') return false;
    const text = `${row.data.message} ${typeof row.data.detail === 'string' ? row.data.detail : ''}`;
    return REFUSED_LAUNCH.test(text) || (!pooled && CURSOR_CHECK.test(text));
  });
  // BB does not repeat the record when a turn gets the same settings as the one before it.
  if (!refused && (launch === null || pooled)) return null;
  // An agent that was already running took the turn at once: when it failed says nothing about the pause.
  const begun = starts[0] !== undefined && starts[0].seq > request.seq ? starts[0].createdAt : request.createdAt;
  const until = launched ? launch.createdAt : refused ? after[0]?.createdAt ?? failedAt : begun;
  if (!pauses.some(pause => request.createdAt <= pause.to && until >= pause.from - SLACK_MS)) return null;
  return { requestId: request.data.requestId, originalRequestId: request.data.retryOfRequestId ?? request.data.requestId,
    sender: (request.data as { originPluginId?: string | null }).originPluginId };
}
