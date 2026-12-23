import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { INVENTORY_PAGE, readInventory, readWithRetry } from "./inventory.js";
import { loadThreadProtectionMeta } from "./permanent.js";

interface Row {
  id: string;
  archivedAt: number | null;
  title: string;
}
const row = (id: string, extra: Partial<Row> = {}): Row => ({
  id, archivedAt: null, title: id, ...extra,
});

/** Serves `rows` like the BB server; `beforeRequest` changes them between pages. */
function server(count: number, beforeRequest?: (rows: Row[], request: number) => void) {
  const rows = Array.from({ length: count }, (_, i) =>
    row("t" + i, { archivedAt: i % 3 ? i : null }));
  let requests = 0;
  const list = vi.fn(
    async ({ archived, limit, offset }: { archived?: boolean; limit: number; offset: number }) => {
      beforeRequest?.(rows, ++requests);
      return rows
        .filter((r) => archived === undefined || archived === (r.archivedAt !== null))
        .slice(offset, offset + limit)
        .map((r) => ({ ...r }));
    },
  );
  const bb = { sdk: { threads: { list } } } as unknown as BbPluginApi;
  return { bb, rows, list };
}

describe("readInventory", () => {
  it.each([0, 1, INVENTORY_PAGE - 1, INVENTORY_PAGE, INVENTORY_PAGE + 1, 2 * INVENTORY_PAGE - 1, 1234])(
    "lists each of %i live and archived threads once",
    async (count) => {
      const h = server(count);
      const { rows, changed } = await readInventory(h.bb);
      expect([...rows.keys()].sort()).toEqual(h.rows.map((r) => r.id).sort());
      expect(changed.size).toBe(0);
      for (const [args] of h.list.mock.calls) expect(args).toMatchObject({ includeHidden: true });
    },
  );

  it("lists only live threads on request", async () => {
    const h = server(1800);
    const { rows } = await readInventory(h.bb, { archived: false });
    expect([...rows.keys()].sort()).toEqual(
      h.rows.filter((r) => r.archivedAt === null).map((r) => r.id).sort(),
    );
  });

  it.each<[string, number, (rows: Row[]) => void]>([
    ["created", 2, (rows) => rows.unshift(row("new"))],
    ["removed", 2, (rows) => rows.splice(0, 1)],
    ["pinned and moves up", 2, (rows) => rows.unshift(...rows.splice(1200, 1))],
    ["exchanged with an unread one", 2, (rows) => ([rows[0], rows[1200]] = [rows[1200], rows[0]])],
    ["archived, which moves nothing", 1, (rows) => (rows[0].archivedAt = 1)],
  ])("misses no thread when one is %s between two pages", async (_change, reads, change) => {
    const h = server(1800, (rows, request) => {
      if (request === 2) change(rows);
    });
    const { rows } = await readInventory(h.bb);
    expect([...rows.keys()].sort()).toEqual(h.rows.map((r) => r.id).sort());
    expect(h.list.mock.calls.filter(([args]) => args.offset === 0)).toHaveLength(reads);
  });

  it("gives up when the list keeps moving, instead of returning a gap", async () => {
    const h = server(1800, (rows) => void rows.splice(0, 1));
    await expect(readInventory(h.bb)).rejects.toThrow("kept changing");
    expect(h.list.mock.calls.filter(([args]) => args.offset === 0)).toHaveLength(3);
  });

  it("reports a thread that changed between two reads and keeps its latest state", async () => {
    const h = server(600, (rows, request) => {
      if (request === 2) rows[INVENTORY_PAGE - 1].title = "renamed";
    });
    const { rows, changed } = await readInventory(h.bb);
    const id = "t" + (INVENTORY_PAGE - 1);
    expect([...changed]).toEqual([id]);
    expect(rows.get(id)?.title).toBe("renamed");
  });

  it("stops between pages when the operation is aborted", async () => {
    const controller = new AbortController();
    const h = server(1800, (_rows, request) => {
      if (request === 2) controller.abort(new Error("stopped"));
    });
    await expect(readInventory(h.bb, {}, controller.signal)).rejects.toThrow("stopped");
    expect(h.list).toHaveBeenCalledTimes(2);
  });

  it("refuses a list beyond the safety limit", async () => {
    let next = 0;
    const list = vi.fn(async ({ offset }: { offset: number }) => {
      next = offset;
      return Array.from({ length: INVENTORY_PAGE }, (_, i) => row("t" + (offset + i)));
    });
    const bb = { sdk: { threads: { list } } } as unknown as BbPluginApi;
    await expect(readInventory(bb)).rejects.toThrow("safety limit");
    expect(next).toBeGreaterThanOrEqual(100_000);
  });
});

describe("dropped connections", () => {
  // What Node's fetch throws when the server closes an idle connection.
  const dropped = () =>
    new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });

  it("repeats a page of threads or metadata once", async () => {
    const h = server(3);
    h.list.mockRejectedValueOnce(dropped());
    expect((await readInventory(h.bb)).rows.size).toBe(3);

    const metadata = vi.fn(async () => ({ threads: [{ threadId: "t0", metadata: { permanent: true } }] }));
    metadata.mockRejectedValueOnce(dropped());
    const bb = { sdk: { threads: { experimental_listPluginMetadata: metadata } } } as unknown as BbPluginApi;
    expect((await loadThreadProtectionMeta(bb, ["t0"])).get("t0")?.permanent).toBe(true);
    expect(metadata).toHaveBeenCalledTimes(2);
  });

  it("reports a second failure in a row, an HTTP error and an aborted read as they are", async () => {
    const twice = vi.fn().mockRejectedValue(dropped());
    await expect(readWithRetry(twice)).rejects.toThrow("fetch failed");
    expect(twice).toHaveBeenCalledTimes(2);

    const http = vi.fn().mockRejectedValue(new Error("Request failed with status 500"));
    await expect(readWithRetry(http)).rejects.toThrow("status 500");
    expect(http).toHaveBeenCalledTimes(1);

    const aborted = vi.fn().mockRejectedValue(dropped());
    await expect(readWithRetry(aborted, AbortSignal.abort())).rejects.toThrow("fetch failed");
    expect(aborted).toHaveBeenCalledTimes(1);
  });
});
