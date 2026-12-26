import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import entry from "./host.js";
import { checkLiveWork } from "./live-work-host.js";
import { detachedProcesses, parseMacProcesses, readLinuxProcesses, threadIdIn, type OwnProcess } from "./processes.js";

vi.setConfig({ testTimeout: 30_000 });
const signal = new AbortController().signal;
const poll = { timeout: 10_000 };
let root: string;
beforeAll(() => { root = realpathSync(mkdtempSync(path.join(tmpdir(), "live-work-"))); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const own = (pid: number, fields: Partial<OwnProcess> = {}): OwnProcess =>
  ({ pid, threadId: "thr_a", cwd: null, command: ["bash", "job.sh"], ...fields });

describe("detached processes", () => {
  it("leaves out everything below the daemon, whatever the reason for its thread ID", () => {
    // 10 daemon > 20 bridge > 30 agent > 40 MCP server; 50 left the session.
    const parents = new Map([[1, 0], [5, 1], [10, 5], [20, 10], [30, 20], [40, 30], [50, 5], [60, 50]]);
    expect(detachedProcesses({ parents, own: [30, 40, 50, 60].map((p) => own(p)) }, 10).map((p) => p.pid)).toEqual([50, 60]);
  });
  it("survives a parent loop and a parent that is gone", () => {
    const parents = new Map([[7, 8], [8, 7], [9, 999]]);
    expect(detachedProcesses({ parents, own: [own(7), own(9)] }, 10)).toHaveLength(2);
  });
  it("ignores leftover OpenCode servers but not what they started", () => {
    const parents = new Map([[2, 1], [3, 2], [4, 3], [5, 1]]);
    const processes = [
      own(2, { command: ["/opt/bin/opencode", "serve"] }),
      own(3, { command: ["opencode-pty", "daemon"] }),
      own(4),
      own(5, { command: ["opencode", "run"] }),
    ];
    expect(detachedProcesses({ parents, own: processes }, 10).map((p) => p.pid)).toEqual([4, 5]);
  });
  it("takes nothing but the exact variable out of an environment", () => {
    const read = (text: string) => threadIdIn(Buffer.from(text, "latin1"));
    expect(read("A=1\0BB_THREAD_ID=thr_x1\0TOKEN=secret\0")).toBe("thr_x1");
    expect(read("BB_THREAD_ID=thr_x1")).toBe("thr_x1");
    expect(read("MY_BB_THREAD_ID=thr_no\0BB_THREAD_ID=thr_yes\0")).toBe("thr_yes");
    expect(read("BB_THREAD_ID=secret value\0")).toBeNull();
    expect(read("A=1\0")).toBeNull();
  });
  it("reads macOS listings, including hidden environments and line breaks", () => {
    const table = parseMacProcesses(
      "    1     0 Ss\n  200     1 S\n  201   200 S+\n  202     1 S\n  203     1 Z\n  204     1 S\n",
      [
        "  200 node job.js --x A=1 BB_THREAD_ID=thr_one TOKEN=synthetic",
        "  201 python3 wait.py NOTE=first",
        "second BB_THREAD_ID=thr_two",
        "  203 (gone) BB_THREAD_ID=thr_one",
        "  204 /opt/bin/opencode serve BB_THREAD_ID=thr_one",
      ].join("\n"),
      "p200\nfcwd\nn/work/one\np202\nfcwd\nn/work/two\n",
    );
    expect(table.parents.get(201)).toBe(200);
    expect(table.own.map(({ pid, threadId, cwd }) => ({ pid, threadId, cwd }))).toEqual([
      { pid: 200, threadId: "thr_one", cwd: "/work/one" },
      { pid: 201, threadId: "thr_two", cwd: null },
      { pid: 204, threadId: "thr_one", cwd: null },
      { pid: 202, threadId: null, cwd: "/work/two" },
    ]);
    expect(detachedProcesses(table, 10).map((p) => p.pid)).toEqual([200, 201, 202]);
  });
});

describe.runIf(process.platform === "linux")("processes of this machine", () => {
  const threadId = `thr_test${process.pid}`;
  const started: number[] = [];
  afterAll(() => { for (const pid of started) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } });
  const env = { PATH: process.env.PATH, BB_THREAD_ID: threadId, TOKEN: "synthetic-secret" };

  it("finds a job that left the session, by thread and by directory", async () => {
    const work = path.join(root, "work");
    mkdirSync(work);
    const check = () => checkLiveWork(
      { threads: [threadId, "thr_other"], worktrees: [{ id: "env_work", paths: [work] }], budgetMs: 20_000 },
      { signal, daemonPid: process.pid },
    );
    // A command of the session itself is BB's business.
    const child = spawn("sleep", ["60"], { env, cwd: work, stdio: "ignore" });
    started.push(child.pid!);
    expect((await check())).toMatchObject({ threads: {}, worktrees: { env_work: { processes: 0 } } });

    // The shell exits, its job runs on without a parent in the session.
    const detach = (dir: string, vars: NodeJS.ProcessEnv) => {
      const pid = Number(execFileSync("sh", ["-c", "setsid sleep 60 >/dev/null 2>&1 </dev/null & echo $!"], { env: vars, cwd: dir }));
      started.push(pid);
      return pid;
    };
    const first = detach(root, env);
    await expect.poll(async () => (await check()).threads, poll).toEqual({ [threadId]: 1 });
    detach(work, { PATH: process.env.PATH });
    await expect.poll(async () => (await check()).worktrees.env_work.processes, poll).toBe(1);
    const answer = await check();
    expect(answer.threads).toEqual({ [threadId]: 1 });
    expect(JSON.stringify(answer)).not.toMatch(/synthetic-secret|sleep/);
    process.kill(first, "SIGKILL");
    await expect.poll(async () => (await check()).threads, poll).toEqual({});
  });

  it("does not look into processes of another user", async () => {
    expect((await readLinuxProcesses(signal, "/proc", 4_294_000_000)).own).toEqual([]);
  });

  it("reports an unreadable process list instead of an empty one", async () => {
    const empty = path.join(root, "proc");
    mkdirSync(empty);
    await expect(readLinuxProcesses(signal, empty)).rejects.toThrow();
    await expect(readLinuxProcesses(signal, path.join(root, "absent"))).rejects.toThrow();
    const input = { threads: [threadId], worktrees: [], budgetMs: 5000 };
    expect((await checkLiveWork(input, { signal, daemonPid: 1 })).threads).toBeNull();
    expect((await checkLiveWork(input, { signal, daemonPid: 2, processes: async () => { throw new Error(); } })).threads).toBeNull();
  });
});

it("is the host entry of the plugin and answers through BB's validation", async () => {
  const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  expect(manifest.bb.host).toBe("./host.ts");
  const harness = experimental_createHostEntryHarness(entry);
  const answer = await harness.experimental_call("check", { threads: ["thr_absent"], worktrees: [], budgetMs: 20_000 });
  expect(answer.worktrees).toEqual({});
  await harness.experimental_dispose();
});
