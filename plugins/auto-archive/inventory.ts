// Reads the complete thread list, which the public API only offers in pages by offset.
import { isDeepStrictEqual } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export type ThreadRow = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["list"]>
>[number];

export interface Inventory {
  rows: Map<string, ThreadRow>;
  /** Threads whose row changed between two reads, so they are in use right now. */
  changed: Set<string>;
}

export const INVENTORY_PAGE = 500;
const MAX_INVENTORY = 100_000;
const MAX_ATTEMPTS = 3;

/**
 * Repeats a read once if it got no answer at all. The BB server drops idle
 * connections, so a request sent after a long pause can fail with
 * "fetch failed" although the server is fine. Only use it for reads: whether
 * the lost request was carried out is unknown.
 */
export async function readWithRetry<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (signal?.aborted || !(error instanceof TypeError)) throw error;
    return read();
  }
}

async function readOnce(
  bb: BbPluginApi,
  filter: { archived?: boolean },
  signal?: AbortSignal,
): Promise<Inventory | null> {
  const rows: Inventory["rows"] = new Map();
  const changed: Inventory["changed"] = new Set();
  let lastId: string | undefined;
  for (let offset = 0; ; offset += INVENTORY_PAGE - 1) {
    signal?.throwIfAborted();
    const page = await readWithRetry(
      () =>
        bb.sdk.threads.list({
          ...filter,
          includeHidden: true,
          limit: INVENTORY_PAGE,
          offset,
          signal,
        }),
      signal,
    );
    // Consecutive pages share exactly one row, the first of the next page. If
    // it is not there or another row repeats, the list has moved: an unread
    // thread may now be above, where it was already read. Only a thread that
    // moves up while another leaves the list goes unnoticed, so every action
    // checks its threads again.
    if (lastId !== undefined && page[0]?.id !== lastId) return null;
    for (const [index, row] of page.entries()) {
      const seen = rows.get(row.id);
      if (seen && index > 0) return null;
      if (seen && !isDeepStrictEqual(seen, row)) changed.add(row.id);
      rows.set(row.id, row);
    }
    if (page.length < INVENTORY_PAGE) return { rows, changed };
    if (offset >= MAX_INVENTORY)
      throw new Error("Thread inventory exceeds safety limit; no actions performed");
    lastId = page[page.length - 1].id;
  }
}

/**
 * Lists every thread, or only live ones with `archived: false`. Live and
 * archived threads are read as one list: its order does not depend on the
 * archive state, so a thread archived meanwhile is neither missed nor moved.
 */
export async function readInventory(
  bb: BbPluginApi,
  filter: { archived?: false } = {},
  signal?: AbortSignal,
): Promise<Inventory> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const inventory = await readOnce(bb, filter, signal);
    if (inventory) return inventory;
  }
  throw new Error("Thread inventory kept changing while it was read; retry preview");
}
