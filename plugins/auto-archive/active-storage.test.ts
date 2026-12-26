import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkActiveStorage,
  snapshotActiveStorage,
  type ExecFileRunner,
} from "./active-storage.js";

/** Counts concurrent readlink calls and readdir calls without changing their behaviour. */
const links = vi.hoisted(() => ({ active: 0, peak: 0, procReaddirs: 0, watchedProc: null as string | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: (async (target: Parameters<typeof actual.readdir>[0], ...rest: unknown[]) => {
      if (links.watchedProc && String(target) === links.watchedProc) links.procReaddirs++;
      return actual.readdir(target, ...(rest as []));
    }) as typeof actual.readdir,
    readlink: async (target: string) => {
      links.peak = Math.max(links.peak, ++links.active);
      try {
        return await actual.readlink(target);
      } finally {
        links.active--;
      }
    },
  };
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Synthetic procfs: `cwd` and `fds` are raw link targets, as the kernel prints them. */
async function makeProc(
  processes: Record<string, { cwd?: string; fds?: string[] }>,
): Promise<string> {
  const root = await makeTempDir("aa-proc-");
  for (const [pid, entry] of Object.entries(processes)) {
    await mkdir(path.join(root, pid, "fd"), { recursive: true });
    if (entry.cwd) await symlink(entry.cwd, path.join(root, pid, "cwd"));
    for (const [index, target] of (entry.fds ?? []).entries())
      await symlink(target, path.join(root, pid, "fd", String(index)));
  }
  await writeFile(path.join(root, "version"), "synthetic");
  return root;
}

const TARGET = "/srv/data/thread-storage/thr_a";

describe("checkActiveStorage on linux", () => {
  const check = (procRoot: string, signal?: AbortSignal) =>
    checkActiveStorage(TARGET, { platform: "linux", procRoot, signal });

  it.each<[string, { cwd?: string; fds?: string[] }]>([
    ["cwd at the directory", { cwd: TARGET }],
    ["cwd below the directory", { cwd: `${TARGET}/state` }],
    ["cwd already unlinked", { cwd: `${TARGET} (deleted)` }],
    ["open file", { cwd: "/", fds: ["/dev/null", `${TARGET}/state/job.lock`] }],
    ["open unlinked file", { cwd: "/", fds: [`${TARGET}/job.lock (deleted)`] }],
  ])("reports use for %s", async (_name, entry) => {
    const proc = await makeProc({ "10": { cwd: "/" }, "11": entry });
    expect(await check(proc)).toBe("in-use-by-process");
  });

  it("ignores unrelated paths, sibling prefixes and processes without links", async () => {
    const proc = await makeProc({
      "10": {
        cwd: `${TARGET}b`,
        fds: [`${TARGET}b/file`, "socket:[42]", path.dirname(TARGET)],
      },
      "11": {},
    });
    // A process that exited between listing and inspection.
    await mkdir(path.join(proc, "12"));
    expect(await check(proc)).toBe("unused");
  });

  it("fails closed when procfs is missing, empty or unexpectedly broken", async () => {
    const empty = await makeTempDir("aa-proc-empty-");
    expect(await check(path.join(empty, "missing"))).toBe("active-use-check-failed");
    expect(await check(empty)).toBe("active-use-check-failed");
    const broken = await makeProc({ "10": { cwd: "/" } });
    await writeFile(path.join(broken, "10", "fd", "3"), "not a symlink");
    expect(await check(broken)).toBe("active-use-check-failed");
  });

  it("reads the descriptors of one process in small batches", async () => {
    const fds = Array.from({ length: 300 }, () => "/dev/null");
    const idle = await makeProc({ "10": { cwd: "/", fds } });
    links.peak = 0;
    expect(await check(idle)).toBe("unused");
    expect(links.peak).toBeGreaterThan(1);
    expect(links.peak).toBeLessThanOrEqual(64);
    // Every descriptor is still inspected, wherever it is listed.
    for (const index of [0, 150, 299]) {
      const mixed = [...fds];
      mixed[index] = `${TARGET}/job.lock`;
      const busy = await makeProc({ "10": { cwd: "/", fds: mixed } });
      expect(await check(busy)).toBe("in-use-by-process");
    }
  });

  it("fails closed when the scan exceeds its time budget", async () => {
    const proc = await makeProc({ "10": { cwd: "/", fds: ["/dev/null"] } });
    const options = { platform: "linux", procRoot: proc } as const;
    expect(await checkActiveStorage(TARGET, { ...options, procTimeoutMs: 0 })).toBe(
      "active-use-check-failed",
    );
    expect(await checkActiveStorage(TARGET, options)).toBe("unused");
  });

  it("propagates abort instead of reporting a status", async () => {
    const proc = await makeProc({ "10": { cwd: "/" } });
    await expect(check(proc, AbortSignal.abort())).rejects.toThrow();
  });
});

describe("snapshotActiveStorage on linux", () => {
  it("matches cwd, open files, deleted links and ignores sibling prefixes in one /proc pass", async () => {
    const scopeRoot = "/srv/data/thread-storage";
    const candidates = Array.from({ length: 200 }, (_, i) => `${scopeRoot}/thr_${i}`);
    const proc = await makeProc({
      "10": { cwd: `${scopeRoot}/thr_10/state`, fds: ["/dev/null", "socket:[1]"] },
      "11": { cwd: "/", fds: [`${scopeRoot}/thr_100/job.lock (deleted)`] },
      "12": { cwd: `${scopeRoot}/thr_10b`, fds: [`${scopeRoot}/thr_10b/file`, scopeRoot] },
    });

    links.watchedProc = proc;
    try {
      links.procReaddirs = 0;
      for (const candidate of candidates) {
        await checkActiveStorage(candidate, { platform: "linux", procRoot: proc });
      }
      expect(links.procReaddirs).toBe(200);

      links.procReaddirs = 0;
      const snapshot = await snapshotActiveStorage({
        platform: "linux",
        procRoot: proc,
        scopeRoot,
      });
      expect(links.procReaddirs).toBe(1);
      expect(snapshot.check(`${scopeRoot}/thr_10`)).toBe("in-use-by-process");
      expect(snapshot.check(`${scopeRoot}/thr_100`)).toBe("in-use-by-process");
      expect(snapshot.check(`${scopeRoot}/thr_1`)).toBe("unused");
      expect(snapshot.check(`${scopeRoot}/thr_0`)).toBe("unused");
      expect(links.procReaddirs).toBe(1);
      // Out-of-scope lookup fails closed because the snapshot only indexed scopeRoot.
      expect(snapshot.check("/srv/other/thr_1")).toBe("active-use-check-failed");
    } finally {
      links.watchedProc = null;
    }
  });

  it("fails closed on empty, missing, broken, timed-out procfs or non-linux platform, and propagates abort", async () => {
    const empty = await makeTempDir("aa-snap-empty-");
    expect((await snapshotActiveStorage({ platform: "linux", procRoot: path.join(empty, "missing") })).check(TARGET)).toBe("active-use-check-failed");
    expect((await snapshotActiveStorage({ platform: "linux", procRoot: empty })).check(TARGET)).toBe("active-use-check-failed");
    const broken = await makeProc({ "10": { cwd: "/" } });
    await writeFile(path.join(broken, "10", "fd", "3"), "not a symlink");
    expect((await snapshotActiveStorage({ platform: "linux", procRoot: broken })).check(TARGET)).toBe("active-use-check-failed");
    const valid = await makeProc({ "10": { cwd: "/", fds: ["/dev/null"] } });
    expect((await snapshotActiveStorage({ platform: "linux", procRoot: valid, procTimeoutMs: 0 })).check(TARGET)).toBe("active-use-check-failed");
    expect((await snapshotActiveStorage({ platform: "darwin" })).check(TARGET)).toBe("active-use-check-failed");
    await expect(
      snapshotActiveStorage({ platform: "linux", procRoot: valid, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
  });
});

describe("checkActiveStorage on macOS", () => {
  const check = (result: Awaited<ReturnType<ExecFileRunner>>) => {
    const runner = vi.fn<ExecFileRunner>(async () => result);
    return {
      runner,
      status: checkActiveStorage(TARGET, { platform: "darwin", execFile: runner }),
    };
  };

  it("asks lsof for the directory tree and maps its results", async () => {
    const used = check({ code: 0, stdout: "p42\nn/x\n", stderr: "" });
    expect(await used.status).toBe("in-use-by-process");
    expect(used.runner).toHaveBeenCalledWith(
      "lsof",
      ["-F", "pn", "+D", TARGET],
      expect.objectContaining({ timeout: 5000 }),
    );
    // lsof also exits 1 when only some of the files below +D are open.
    expect(await check({ code: 1, stdout: "p42\nn/x\n", stderr: "" }).status).toBe(
      "in-use-by-process",
    );
    expect(await check({ code: 1, stdout: "", stderr: "" }).status).toBe("unused");
  });

  it.each<[string, Awaited<ReturnType<ExecFileRunner>>]>([
    ["empty success", { code: 0, stdout: "", stderr: "" }],
    ["diagnostics", { code: 1, stdout: "", stderr: "permission denied" }],
    ["other exit code", { code: 2, stdout: "", stderr: "" }],
    ["timeout", { code: null, stdout: "", stderr: "" }],
    ["missing binary", { code: "ENOENT", stdout: "", stderr: "" }],
  ])("fails closed on %s", async (_name, result) => {
    expect(await check(result).status).toBe("active-use-check-failed");
  });

  it("fails closed when lsof cannot be started and propagates abort", async () => {
    const execFile: ExecFileRunner = async () => {
      throw new Error("spawn failed");
    };
    expect(await checkActiveStorage(TARGET, { platform: "darwin", execFile })).toBe(
      "active-use-check-failed",
    );
    await expect(
      checkActiveStorage(TARGET, {
        platform: "darwin",
        execFile,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();
  });
});

it("fails closed on platforms without a supported check", async () => {
  expect(await checkActiveStorage(TARGET, { platform: "win32" })).toBe(
    "active-use-check-failed",
  );
});

describe.runIf(["linux", "darwin"].includes(process.platform))(
  "checkActiveStorage against real processes",
  () => {
    async function start(code: string, cwd: string): Promise<ChildProcess> {
      const child = spawn(process.execPath, ["-e", code], {
        cwd,
        stdio: ["ignore", "pipe", "inherit"],
      });
      cleanups.push(() => stop(child));
      await once(child.stdout!, "data");
      return child;
    }
    async function stop(child: ChildProcess): Promise<void> {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }

    it("sees an open descriptor and a working directory until the process exits", async () => {
      const root = await makeTempDir("aa-real-");
      const target = path.join(root, "thr_real");
      await mkdir(path.join(target, "state"), { recursive: true });
      const lock = path.join(target, "state", "job.lock");
      await writeFile(lock, "");
      expect(await checkActiveStorage(target)).toBe("unused");

      const holder = await start(
        `require("fs").openSync(${JSON.stringify(lock)}, "r"); console.log("ready"); setInterval(() => {}, 1000);`,
        root,
      );
      expect(await checkActiveStorage(target)).toBe("in-use-by-process");
      await stop(holder);
      expect(await checkActiveStorage(target)).toBe("unused");

      const worker = await start(
        `console.log("ready"); setInterval(() => {}, 1000);`,
        path.join(target, "state"),
      );
      expect(await checkActiveStorage(target)).toBe("in-use-by-process");
      await stop(worker);
      expect(await checkActiveStorage(target)).toBe("unused");
    }, 30_000);
  },
);
