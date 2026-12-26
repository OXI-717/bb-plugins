// Tells a removed working directory from one on a disk that is briefly offline.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HOUR } from "./policy.js";

const KEY = "missing-workspaces";
/** How long a directory must stay missing before its absence counts. */
export const MIN_ABSENCE_MS = HOUR;
/** Nobody looked for longer than this: the directory may have been back meanwhile. */
export const MAX_OBSERVATION_GAP_MS = 3 * HOUR;
/** Keeps the record far below the 256 KB limit of a stored value. */
const MAX_RECORDS = 1_000;

interface Absence {
  /** Hash of the machine and path. */
  location: string;
  /** First and latest pass of an unbroken series that found the directory missing. */
  since: number;
  seenAt: number;
}

function isAbsence(value: unknown): value is Absence {
  if (!value || typeof value !== "object") return false;
  const { location, since, seenAt } = value as Record<string, unknown>;
  return typeof location === "string" && Number.isFinite(since) && Number.isFinite(seenAt);
}

/**
 * Absence seen by earlier passes and by this one. Every check of one operation
 * is judged against the earlier passes at the same `now`, so a preview, a pass
 * and its rechecks agree. Only `save` changes the stored record.
 */
export class MissingWorkspaces {
  private readonly earlier: Map<string, Absence>;
  private readonly current: Map<string, Absence>;
  private readonly observed = new Set<string>();
  /** Not missing at some point of this operation, so earlier passes no longer count. */
  private readonly reset = new Set<string>();

  private constructor(private stored: unknown, private readonly now: number) {
    const entries = stored && typeof stored === "object" ? Object.entries(stored) : [];
    this.earlier = new Map(
      entries.filter(
        (entry): entry is [string, Absence] =>
          isAbsence(entry[1]) &&
          entry[1].since <= entry[1].seenAt &&
          entry[1].seenAt <= now &&
          now - entry[1].seenAt <= MAX_OBSERVATION_GAP_MS,
      ),
    );
    this.current = new Map(this.earlier);
  }

  static async load(bb: BbPluginApi, now: number): Promise<MissingWorkspaces> {
    return new MissingWorkspaces(await bb.storage.kv.get(KEY), now);
  }

  /** Records a missing directory; true once it has been missing long enough. */
  missing(environmentId: string, hostId: string | null, path: string): boolean {
    this.observed.add(environmentId);
    const location = createHash("sha256").update(JSON.stringify([hostId, path])).digest("hex");
    const before = this.reset.has(environmentId) ? undefined : this.earlier.get(environmentId);
    const since = before?.location === location ? before.since : this.now;
    this.current.set(environmentId, { location, since, seenAt: this.now });
    return this.now - since >= MIN_ABSENCE_MS;
  }

  /** The directory is there or its state is unknown: the count starts again. */
  notMissing(environmentId: string): void {
    this.observed.add(environmentId);
    this.reset.add(environmentId);
    this.current.delete(environmentId);
  }

  /** After a complete inventory: drops environments without live threads. */
  forgetUnobserved(): void {
    for (const id of this.current.keys()) if (!this.observed.has(id)) this.current.delete(id);
  }

  async save(bb: BbPluginApi): Promise<void> {
    const next = Object.fromEntries(
      [...this.current].sort(([, a], [, b]) => a.since - b.since).slice(0, MAX_RECORDS),
    );
    if (isDeepStrictEqual(next, this.stored ?? {})) return;
    await bb.storage.kv.set(KEY, next);
    this.stored = next;
  }
}
