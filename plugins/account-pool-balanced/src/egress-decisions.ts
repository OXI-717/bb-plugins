import type Database from 'better-sqlite3';
import { z } from 'zod';
import { isExternalClient } from './client-scope.js';
import { isPluginPrincipal } from './plugin-principal.js';

/** A conversation's home account and exit, or the accounts that served it without an exit. */
export interface RouteDecision {
  pin?: { accountId: string; ref: { id: string; version: number } };
  unassigned?: string[];
}
export interface ArchivedDecision { key: string; decision: RouteDecision; lastUsedAt: number }
export interface Observation { key: string; accountId: string; lastUsedAt: number }

// Rows are never evicted: a full table refuses new decisions instead of forgetting old ones.
export const MAX_ARCHIVED_DECISIONS = 65_536;
// An issued client and a plugin name their own conversations, so one of them alone must not be able to fill the table for everyone.
const CLIENT_SHARE = 1 / 4;
const MAX_KEY_LENGTH = 8_192;
const TOUCH_INTERVAL_MS = 86_400_000;

export const egressDecisionsMigration = `CREATE TABLE pool_egress_decision (
  session_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  profile_id TEXT,
  profile_version INTEGER,
  thread_id TEXT,
  client_id TEXT,
  last_used_at INTEGER NOT NULL,
  ended_at INTEGER,
  PRIMARY KEY (session_key, account_id)
) WITHOUT ROWID;
CREATE INDEX pool_egress_decision_thread ON pool_egress_decision(thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX pool_egress_decision_client ON pool_egress_decision(client_id) WHERE client_id IS NOT NULL;
CREATE INDEX pool_egress_decision_ended ON pool_egress_decision(ended_at) WHERE ended_at IS NOT NULL;`;

const decisionRows = z.array(z.object({
  account_id: z.string().uuid(),
  profile_id: z.string().min(1).nullable(),
  profile_version: z.number().int().positive().nullable(),
}).refine(row => (row.profile_id === null) === (row.profile_version === null)));
interface DecisionRow { account_id: string; profile_id: string | null; profile_version: number | null }
/** The rows of one conversation: its home with the exit, then the other accounts that served it. */
const rowsOf = ({ pin, unassigned = [] }: RouteDecision): DecisionRow[] => [
  ...(pin ? [{ account_id: pin.accountId, profile_id: pin.ref.id, profile_version: pin.ref.version }] : []),
  ...[...new Set(unassigned)].filter(id => id !== pin?.accountId).map(id => ({ account_id: id, profile_id: null, profile_version: null })),
];
const observationRows = z.array(z.object({ affinity_key: z.string(), account_id: z.string(), last_used_at: z.number() }));
const jsonArray = (value: unknown): unknown[] | null => {
  try {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : null;
    return Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
};

/** What a conversation key says about its owner: [host, project, thread, provider] or [provider, client scope, session]. */
export function conversationScope(key: string): { clientId: string | null; projectId: string | null; threadId: string | null } | null {
  const parts = jsonArray(key);
  if (parts?.length === 4 && typeof parts[2] === 'string')
    return { clientId: null, projectId: typeof parts[1] === 'string' ? parts[1] : null, threadId: parts[2] };
  if (parts?.length !== 3) return null;
  // A client purpose and an account scope each wrap the host and project of a session.
  let owner = parts[1], host = jsonArray(owner);
  while (host?.length === 3) host = jsonArray(owner = host[0]);
  const [hostId, projectId] = host?.length === 2 ? host : [owner];
  return { clientId: typeof hostId === 'string' && (isExternalClient(hostId) || isPluginPrincipal(hostId)) ? hostId : null,
    projectId: typeof projectId === 'string' ? projectId : null, threadId: null };
}

/** Observations name threads in a different order from route decisions. */
function decisionKey(observationKey: string): string {
  const parts = jsonArray(observationKey);
  return parts?.length === 5 && parts[0] === 'thread' ? JSON.stringify([parts[2], parts[3], parts[4], parts[1]]) : observationKey;
}
function observationKey(key: string): string {
  const parts = jsonArray(key);
  return parts?.length === 4 ? JSON.stringify(['thread', parts[3], parts[0], parts[1], parts[2]]) : key;
}

/** Route decisions that no longer fit the single KV record, one row per conversation and account. */
export class EgressDecisions {
  private readonly select: Database.Statement<[string]>;
  constructor(private readonly db: Database.Database, readonly capacity = MAX_ARCHIVED_DECISIONS) {
    this.select = db.prepare('SELECT account_id, profile_id, profile_version FROM pool_egress_decision WHERE session_key = ? ORDER BY account_id');
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM pool_egress_decision').get() as { n: number }).n;
  }

  /** Refuse another decision to an issued client or a plugin that has used up its share of the table. */
  requireShare(key: string): void {
    const clientId = conversationScope(key)?.clientId;
    if (!clientId) return;
    const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM pool_egress_decision WHERE client_id = ?').get(clientId) as { n: number };
    if (n >= this.capacity * CLIENT_SHARE)
      throw Object.assign(new Error('The client has used up its share of route decisions.'), { code: 'CLIENT_STORAGE_FULL', clientId });
  }

  get(key: string): RouteDecision | null {
    const rows = decisionRows.parse(this.select.all(key));
    if (!rows.length) return null;
    const pins = rows.filter(row => row.profile_id !== null);
    if (pins.length > 1) throw new Error('Conflicting route decisions.');
    const pin = pins[0], unassigned = rows.filter(row => row.profile_id === null).map(row => row.account_id);
    return {
      ...(pin ? { pin: { accountId: pin.account_id, ref: { id: pin.profile_id!, version: pin.profile_version! } } } : {}),
      ...(unassigned.length ? { unassigned } : {}),
    };
  }

  /** Whether anything is saved for the conversation, readable or not. */
  has(key: string): boolean { return this.select.get(key) !== undefined; }

  /** How many rows saving this decision would add, or null when the table holds another exit for the conversation. */
  growth(key: string, decision: RouteDecision): number | null {
    const rows = this.select.all(key) as DecisionRow[], { pin } = decision;
    const differs = rows.some(row => row.profile_id !== null &&
      (row.account_id !== pin?.accountId || row.profile_id !== pin.ref.id || row.profile_version !== pin.ref.version));
    return differs ? null : rowsOf(decision).length - rows.length;
  }

  /** Replace whole conversations, all or none. Added rows may exceed the capacity by `extra`. */
  save(decisions: readonly ArchivedDecision[], extra = 0): void {
    if (!decisions.length) return;
    const saved = this.db.prepare('SELECT COUNT(*) AS n, MAX(ended_at) AS at FROM pool_egress_decision WHERE session_key = ?');
    const clear = this.db.prepare('DELETE FROM pool_egress_decision WHERE session_key = ?');
    const insert = this.db.prepare(`INSERT INTO pool_egress_decision
      (session_key, account_id, profile_id, profile_version, thread_id, client_id, last_used_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    this.db.transaction(() => {
      let added = 0;
      const items = decisions.map(({ key, decision, lastUsedAt }) => {
        if (key.length > MAX_KEY_LENGTH) throw new Error('Route decision key is too long.');
        const { n, at } = saved.get(key) as { n: number; at: number | null }, rows = rowsOf(decision);
        added += rows.length - n;
        return { key, rows, lastUsedAt, at };
      });
      // Checked before the first write, so a refusal costs none. A copy can be replaced in a full table.
      if (added > 0 && this.count() + added > this.capacity + extra)
        throw Object.assign(new Error('Route decision storage is full.'), { code: 'STORAGE_FULL' });
      for (const { key, rows, lastUsedAt, at } of items) {
        const { threadId = null, clientId = null } = conversationScope(key) ?? {};
        clear.run(key);
        for (const row of rows) insert.run(key, row.account_id, row.profile_id, row.profile_version, threadId, clientId, lastUsedAt, at);
      }
    })();
  }

  /** Daily precision is enough for a retention of weeks. */
  touch(key: string, now: number): void {
    this.db.prepare('UPDATE pool_egress_decision SET last_used_at = ? WHERE session_key = ? AND last_used_at < ?')
      .run(now, key, now - TOUCH_INTERVAL_MS);
  }

  end(threadId: string, at: number): void {
    this.db.prepare('UPDATE pool_egress_decision SET ended_at = ? WHERE thread_id = ?').run(at, threadId);
  }

  /** Conversations of threads deleted before this time and unused since, in key order. */
  ended(before: number, after: string, limit: number): string[] {
    return (this.db.prepare(`SELECT session_key FROM pool_egress_decision WHERE ended_at <= ? AND session_key > ?
      GROUP BY session_key HAVING MAX(last_used_at) <= ? ORDER BY session_key LIMIT ?`)
      .all(before, after, before, limit) as Array<{ session_key: string }>).map(row => row.session_key);
  }

  /** The thread exists after all, for example because it was imported again. */
  revive(key: string): void {
    this.db.prepare('UPDATE pool_egress_decision SET ended_at = NULL WHERE session_key = ?').run(key);
  }

  /** Forget one ended conversation. The dates are checked again: it may have been used since it was listed. */
  forget(key: string, before: number): void {
    this.db.transaction(() => {
      const { changes } = this.db.prepare(`DELETE FROM pool_egress_decision WHERE session_key = ? AND NOT EXISTS (
        SELECT 1 FROM pool_egress_decision WHERE session_key = ? AND (ended_at IS NULL OR ended_at > ? OR last_used_at > ?))`)
        .run(key, key, before, before);
      // Without its observation the conversation cannot be mistaken for one that was never recorded.
      if (changes) this.db.prepare('DELETE FROM pool_observation WHERE affinity_key = ?').run(observationKey(key));
    })();
  }

  accounts(): string[] {
    return (this.db.prepare('SELECT DISTINCT account_id FROM pool_egress_decision').all() as Array<{ account_id: string }>)
      .map(row => row.account_id);
  }

  removeAccount(accountId: string): void {
    this.db.prepare('DELETE FROM pool_egress_decision WHERE account_id = ?').run(accountId);
  }

  /** Its observations go too, or the end of a block would save its conversations again. */
  removeClient(clientId: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM pool_egress_decision WHERE client_id = ?').run(clientId);
      const forget = this.db.prepare('DELETE FROM pool_observation WHERE affinity_key = ?');
      for (const { key } of this.observations()) if (conversationScope(key)?.clientId === clientId) forget.run(key);
    })();
  }

  /** How many saved conversations still use each profile version. */
  profiles(): Record<string, number> {
    return Object.fromEntries((this.db.prepare(`SELECT profile_id || ':' || profile_version AS ref, COUNT(*) AS n
      FROM pool_egress_decision WHERE profile_id IS NOT NULL GROUP BY profile_id, profile_version ORDER BY 1`)
      .all() as Array<{ ref: string; n: number }>).map(row => [row.ref, row.n]));
  }

  /** Conversations the pool answered lately, each with the account that answered last. */
  observations(accountId?: string): Observation[] {
    const rows = accountId === undefined ? this.db.prepare('SELECT * FROM pool_observation').all()
      : this.db.prepare('SELECT * FROM pool_observation WHERE account_id = ?').all(accountId);
    return observationRows.parse(rows).map(row => ({
      key: decisionKey(row.affinity_key), accountId: row.account_id, lastUsedAt: row.last_used_at }));
  }
}
