// Journal of threads that were in error when they were archived. It is only ever read.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readWithRetry } from "./inventory.js";

/** The oldest entries make room for new ones. */
export const MAX_FAILURES = 1000;

/** What this plugin is about to archive: `thresholds` holds hours of quiet per thread. */
export interface Branch {
  pass: "root" | "child" | "prune";
  thresholds: ReadonlyMap<string, number>;
}
export interface ArchivedFailure {
  threadId: string;
  title: string;
  projectId: string;
  archivedAt: string;
  reason:
    | { by: "auto-archive"; pass: Branch["pass"]; thresholdHours: number }
    | { by: "other" };
  /** Category or code that BB gives the last error, never its text. */
  errorKind: string | null;
}
type ArchivedThread = Pick<
  Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>,
  "id" | "projectId" | "title" | "titleFallback" | "status" | "visibility" | "archivedAt"
>;
interface Row {
  thread_id: string;
  archived_at: number;
  title: string;
  project_id: string;
  pass: Branch["pass"] | null;
  threshold_hours: number | null;
  error_kind: string | null;
}

export class FailureJournal {
  #migrated = false;
  /** Threads this plugin archives, until BB reports them as archived. */
  readonly #own = new Map<string, {
    pass: Branch["pass"]; thresholdHours: number; call: { from: number; until: number };
  }>();

  constructor(private readonly bb: BbPluginApi) {}

  /** Call right before a branch is archived, and the returned function right after. */
  announce({ pass, thresholds }: Branch): () => void {
    const call = { from: Date.now(), until: Infinity };
    for (const [id, thresholdHours] of thresholds) this.#own.set(id, { pass, thresholdHours, call });
    return () => { call.until = Date.now(); };
  }

  /** BB reports every thread of an archived branch separately, possibly after the call has returned. */
  async archived(thread: ArchivedThread): Promise<void> {
    const { archivedAt } = thread;
    const announced = this.#own.get(thread.id);
    this.#own.delete(thread.id);
    if (thread.status !== "error" || thread.visibility === "hidden" || archivedAt === null) return;
    // An announced thread that BB failed to archive can be archived by someone else later.
    const own = announced && archivedAt >= announced.call.from && archivedAt <= announced.call.until
      ? announced : undefined;
    // This plugin never archives a permanent thread.
    if (!own) {
      const metadata = await readWithRetry(() => this.bb.sdk.threads.getPluginMetadata({ threadId: thread.id }));
      if (metadata.permanent === true) return;
    }
    const errorKind = await this.#errorKind(thread.id);
    const db = this.#database();
    db.transaction(() => {
      db.prepare(`INSERT OR IGNORE INTO archived_failures
        (thread_id, archived_at, title, project_id, pass, threshold_hours, error_kind) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(
          thread.id, archivedAt, (thread.title ?? thread.titleFallback ?? "untitled").slice(0, 200),
          thread.projectId, own?.pass ?? null, own?.thresholdHours ?? null, errorKind,
        );
      db.prepare(`DELETE FROM archived_failures WHERE rowid IN (
        SELECT rowid FROM archived_failures ORDER BY archived_at DESC, thread_id DESC LIMIT -1 OFFSET ?)`)
        .run(MAX_FAILURES);
    })();
  }

  count(): number {
    return this.#database().prepare("SELECT count(*) FROM archived_failures").pluck().get() as number;
  }

  /** Newest first. */
  list(limit: number): ArchivedFailure[] {
    const rows = this.#database()
      .prepare("SELECT * FROM archived_failures ORDER BY archived_at DESC, thread_id DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map((row) => ({
      threadId: row.thread_id,
      title: row.title,
      projectId: row.project_id,
      archivedAt: new Date(row.archived_at).toISOString(),
      reason: row.pass !== null && row.threshold_hours !== null
        ? { by: "auto-archive", pass: row.pass, thresholdHours: row.threshold_hours }
        : { by: "other" },
      errorKind: row.error_kind,
    }));
  }

  /** Opened on use, so that a damaged database stops neither the plugin nor its archiving. */
  #database() {
    const db = this.bb.storage.database();
    if (!this.#migrated) {
      this.bb.storage.migrate(db, [
        `CREATE TABLE archived_failures (
          thread_id TEXT NOT NULL,
          archived_at INTEGER NOT NULL,
          title TEXT NOT NULL,
          project_id TEXT NOT NULL,
          pass TEXT,
          threshold_hours REAL,
          error_kind TEXT,
          PRIMARY KEY (thread_id, archived_at)
        )`,
      ]);
      this.#migrated = true;
    }
    return db;
  }

  /** Null when BB classified no error since the last request, or when that cannot be read. */
  async #errorKind(threadId: string): Promise<string | null> {
    try {
      const [event] = await readWithRetry(() => this.bb.sdk.threads.events.list({
        threadId, order: "desc", limit: "1",
        types: ["system/error", "provider/error", "client/turn/requested"],
      }));
      if (event?.type === "provider/error") return event.data.errorInfo?.category ?? null;
      if (event?.type === "system/error") return event.data.code ?? null;
    } catch (error) {
      this.bb.log.warn(`archived failure ${threadId}: error kind not read: ${error}`);
    }
    return null;
  }
}

export function parseFailureLimit(raw: string | undefined): number {
  if (raw === undefined) return 50;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_FAILURES)
    throw new Error(`limit must be an integer between 1 and ${MAX_FAILURES}`);
  return value;
}

const PASS = { root: "root pass", child: "child branch pass", prune: "manual prune" };
export const describeFailure = (f: ArchivedFailure) => [
  f.archivedAt, f.threadId, f.projectId,
  f.reason.by === "other"
    ? "not archived by this plugin"
    : `${PASS[f.reason.pass]} after ${f.reason.thresholdHours} quiet hours`,
  f.errorKind ?? "unclassified error",
  // Quoted, because a title may hold line breaks or control characters.
  JSON.stringify(f.title),
].join("  ");
