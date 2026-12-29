import { afterEach, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { MAX_FAILURES } from "./failures.js";
import plugin from "./server.js";

const DAY = 86_400_000;
type Host = ReturnType<typeof createFakePluginHost>;
let host: Host;
afterEach(() => host.harness.lifecycle.dispose());

const row = (id: string, status: "idle" | "error", parentThreadId: string | null = null) => ({
  ...makeThreadResponse({
    id, title: `title of ${id}`, projectId: "proj_example", status, parentThreadId,
    latestAttentionAt: Date.now() - 20 * DAY,
  }),
  queuedWork: "none", hasPendingInteraction: false, activity: {}, environmentHostId: null,
});
type Thread = ReturnType<typeof row>;

const failure = {
  type: "provider/error", createdAt: 1, data: { message: "private text", errorInfo: { category: "rate-limit" } },
};
const archivedEvent = (thread: Thread, archivedAt: number) =>
  host.harness.behavior.emitThreadEvent("thread.archived", { thread: { ...thread, archivedAt } });

/** The plugin with its own SQLite file. Like BB, it reports each thread of a branch after the call has returned. */
async function start(rows: Thread[] = [], settings: Record<string, string | boolean> = {}) {
  const reported: Promise<unknown>[] = [];
  const metadata = new Map<string, Record<string, unknown>>([["thr_permanent", { permanent: true }]]);
  host = createFakePluginHost({
    pluginId: "auto-archive",
    settings: { dryRun: false, ...settings },
    sdk: {
      threads: {
        list: async ({ archived }: { archived?: boolean } = {}) =>
          rows.filter((t) => archived === undefined || archived === (t.archivedAt !== null)),
        getPluginMetadata: async ({ threadId }: { threadId: string }) => metadata.get(threadId) ?? {},
        experimental_listPluginMetadata: async () => ({ threads: [] }),
        events: {
          list: async ({ types }: { types?: readonly string[] }) => types?.includes("provider/error") ? [failure] : [],
        },
        archive: async () => {
          for (const thread of rows) {
            thread.archivedAt = Date.now();
            setImmediate(() => { reported.push(archivedEvent(thread, thread.archivedAt!)); });
          }
        },
      },
      plugins: { callRpc: async () => ({ automations: [] }) },
    },
  });
  await host.bb.storage.kv.set("installed-at", 1);
  await plugin(host.bb);
  return async () => {
    await new Promise((resolve) => { setImmediate(resolve); });
    await Promise.all(reported);
  };
}
async function cli(...args: string[]) {
  const result = await host.harness.behavior.runCli(args, { signal: new AbortController().signal });
  expect(result).toMatchObject({ exitCode: 0 });
  return result.stdout ?? "";
}
const journal = async () => JSON.parse(await cli("failures", "--json"));

it("records failed threads of an archived branch with cause and kind, once, across a reload", async () => {
  const rows = [row("thr_root", "error"), row("thr_child", "error", "thr_root"), row("thr_quiet", "idle", "thr_root")];
  const settled = await start(rows);
  expect(JSON.parse(await cli("run"))).toMatchObject({ archivedRoots: 1 });
  await settled();
  const reason = { by: "auto-archive", pass: "root", thresholdHours: 14 * 24 };
  const { total, failures } = await journal();
  expect(total).toBe(2);
  expect(failures).toEqual(expect.arrayContaining(["thr_root", "thr_child"].map((threadId) => ({
    threadId, title: `title of ${threadId}`, projectId: "proj_example",
    archivedAt: expect.any(String), reason, errorKind: "rate-limit",
  }))));

  // The same event again adds nothing. A later archive by someone else is a new entry.
  await archivedEvent(rows[0], rows[0].archivedAt!);
  await archivedEvent(rows[0], Date.now() + DAY);
  host = await host.harness.lifecycle.reload(plugin);
  const after = await journal();
  expect(after.total).toBe(3);
  expect(after.failures[0]).toMatchObject({ threadId: "thr_root", reason: { by: "other" } });
  expect(await cli("failures", "--limit", "1")).toMatch(/thr_root.*not archived by this plugin.*rate-limit/);
  expect(JSON.parse(await cli("status")).archivedFailures).toBe(3);
});

it("records no idle, hidden or permanent thread", async () => {
  await start();
  await archivedEvent(row("thr_idle", "idle"), 1);
  await archivedEvent({ ...row("thr_hidden", "error"), visibility: "hidden" }, 2);
  await archivedEvent(row("thr_permanent", "error"), 3);
  await archivedEvent(row("thr_failed", "error"), 4);
  expect((await journal()).failures.map((f: { threadId: string }) => f.threadId)).toEqual(["thr_failed"]);
});

it("drops the oldest entries beyond the limit", async () => {
  await start();
  // A thousand small writes: waiting for the disk each time says nothing about the limit.
  host.bb.storage.database().pragma("synchronous = OFF");
  for (let at = 1; at <= MAX_FAILURES + 2; at++) await archivedEvent(row(`thr_${at}`, "error"), at);
  const { total, failures } = JSON.parse(await cli("failures", "--json", "--limit", String(MAX_FAILURES)));
  expect(total).toBe(MAX_FAILURES);
  expect([failures[0].threadId, failures.at(-1).threadId]).toEqual([`thr_${MAX_FAILURES + 2}`, "thr_3"]);
}, 20_000);

it("leaves the journal alone in a preview", async () => {
  const settled = await start([row("thr_root", "error")], { dryRun: true });
  expect(JSON.parse(await cli("run"))).toMatchObject({ dryRun: true, candidateCount: 1, archivedRoots: 0 });
  await settled();
  expect(await journal()).toEqual({ total: 0, failures: [] });
});

it("archives and logs the error when the journal cannot be written", async () => {
  const settled = await start([row("thr_root", "error")]);
  await journal();
  host.bb.storage.database().exec("DROP TABLE archived_failures");
  expect(JSON.parse(await cli("run"))).toMatchObject({ archivedRoots: 1 });
  await settled();
  expect(host.harness.inspection.logEntries).toContainEqual({
    level: "error", message: expect.stringMatching(/^archived failure thr_root not recorded: .*no such table/),
  });
  expect(JSON.parse(await cli("status")).archivedFailures).toBeNull();
});
