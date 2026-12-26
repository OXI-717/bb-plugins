// Finds processes that a thread left running outside its agent session.
import { execFile } from "node:child_process";
import { readFile, readdir, readlink, stat } from "node:fs/promises";
import path from "node:path";

export interface OwnProcess {
  pid: number;
  /** BB_THREAD_ID, the only variable that is ever taken from an environment. */
  threadId: string | null;
  cwd: string | null;
  /** The first two words of the command line. */
  command: readonly [string, string];
}
export interface ProcessTable {
  parents: Map<number, number>;
  /** Live processes of this user. */
  own: OwnProcess[];
}

const THREAD_ID = /^thr_[A-Za-z0-9_-]{1,120}$/;

/**
 * OpenCode leaves its own servers running for days after BB closed the session.
 * They do no work of the thread. What they started is still counted.
 */
function isLeftoverAgentServer([program, argument]: OwnProcess["command"]): boolean {
  const name = path.basename(program);
  return (name === "opencode" && argument === "serve") || (name === "opencode-pty" && argument === "daemon");
}

/**
 * Everything below the BB daemon belongs to an agent session: BB counts its
 * background commands as activity and ends the rest with the session. A process
 * that left that tree (`nohup`, `setsid`, a new session) runs on unnoticed.
 */
export function detachedProcesses({ parents, own }: ProcessTable, daemonPid: number): OwnProcess[] {
  const managed = (pid: number) => {
    const seen = new Set<number>();
    for (let at: number | undefined = pid; at !== undefined && at > 1 && !seen.has(at); at = parents.get(at)) {
      if (at === daemonPid) return true;
      seen.add(at);
    }
    return false;
  };
  return own.filter((p) => !isLeftoverAgentServer(p.command) && !managed(p.pid));
}

const gone = (error: unknown) =>
  ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException)?.code ?? "");

/** BB_THREAD_ID out of a NUL-separated environment; the rest is never decoded. */
export function threadIdIn(environment: Buffer): string | null {
  const key = Buffer.from("BB_THREAD_ID=");
  for (let at = environment.indexOf(key); at >= 0; at = environment.indexOf(key, at + 1)) {
    if (at > 0 && environment[at - 1] !== 0) continue;
    const end = environment.indexOf(0, at);
    const value = environment.toString("latin1", at + key.length, end < 0 ? undefined : end);
    return THREAD_ID.test(value) ? value : null;
  }
  return null;
}

export async function readLinuxProcesses(signal: AbortSignal, root = "/proc", uid = process.getuid!()): Promise<ProcessTable> {
  const table: ProcessTable = { parents: new Map(), own: [] };
  const pids = (await readdir(root)).filter((name) => /^\d+$/.test(name)).map(Number);
  const read = async (pid: number) => {
    const at = (name: string) => path.join(root, String(pid), name);
    try {
      const line = await readFile(at("stat"), "latin1");
      const [state, parent] = line.slice(line.lastIndexOf(")") + 2).split(" ");
      table.parents.set(pid, Number(parent));
      if (state === "Z" || state === "X" || (await stat(path.join(root, String(pid)))).uid !== uid) return;
      // A process may forbid even its own user to look inside, e.g. ssh-agent.
      const environment = await readFile(at("environ")).catch(() => null);
      const cwd = await readlink(at("cwd")).catch(() => null);
      const words = (await readFile(at("cmdline"), "utf8").catch(() => "")).split("\0", 2);
      table.own.push({ pid, threadId: environment && threadIdIn(environment), cwd, command: [words[0] ?? "", words[1] ?? ""] });
    } catch (error) {
      if (!gone(error)) throw error;
    }
  };
  for (let i = 0; i < pids.length; i += 32) {
    signal.throwIfAborted();
    await Promise.all(pids.slice(i, i + 32).map(read));
  }
  if (!table.parents.size) throw new Error("no processes listed");
  return table;
}

/** `ps -xEww` prints the environment after the arguments, separated by spaces. */
export function parseMacProcesses(tree: string, commands: string, directories: string): ProcessTable {
  const table: ProcessTable = { parents: new Map(), own: [] };
  const zombies = new Set<number>();
  for (const line of tree.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S)/.exec(line);
    if (!match) continue;
    table.parents.set(Number(match[1]), Number(match[2]));
    if (match[3] === "Z") zombies.add(Number(match[1]));
  }
  const cwds = new Map<number, string>();
  let current = 0;
  for (const line of directories.split("\n")) {
    if (line.startsWith("p")) current = Number(line.slice(1));
    else if (line.startsWith("n")) cwds.set(current, line.slice(1));
  }
  const own = new Map<number, OwnProcess>();
  let last: OwnProcess | undefined;
  for (const line of commands.split("\n")) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    const pid = match ? Number(match[1]) : 0;
    // A value with a line break continues the previous process.
    const text = match && table.parents.has(pid) ? match[2] : line;
    if (match && text === match[2]) {
      const words = text.trimStart().split(" ", 2);
      last = { pid, threadId: null, cwd: cwds.get(pid) ?? null, command: [words[0] ?? "", words[1] ?? ""] };
      if (!zombies.has(pid)) own.set(pid, last);
    }
    const id = /(?:^|\s)BB_THREAD_ID=(\S+)/.exec(text)?.[1];
    if (last && id && THREAD_ID.test(id)) last.threadId = id;
  }
  // The environment of Apple's own programs is hidden; their directory is not.
  for (const [pid, cwd] of cwds)
    if (table.parents.has(pid) && !own.has(pid) && !zombies.has(pid)) own.set(pid, { pid, threadId: null, cwd, command: ["", ""] });
  table.own = [...own.values()];
  return table;
}

const output = (file: string, args: string[], signal: AbortSignal, partial = false) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, args, { signal, timeout: 15_000, maxBuffer: 128 * 1024 * 1024, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" } },
      (error, stdout) => {
        // lsof exits with 1 when any single process could not be read.
        if (error && !(partial && error.code === 1 && stdout)) reject(new Error(`${path.basename(file)} failed`));
        else resolve(stdout);
      });
  });

export async function readMacProcesses(signal: AbortSignal): Promise<ProcessTable> {
  const [tree, commands, directories] = await Promise.all([
    output("/bin/ps", ["-axo", "pid=,ppid=,state="], signal),
    output("/bin/ps", ["-xEwwo", "pid=,command="], signal),
    output("/usr/sbin/lsof", ["-w", "-a", "-u", String(process.getuid!()), "-d", "cwd", "-Fpn"], signal, true),
  ]);
  const table = parseMacProcesses(tree, commands, directories);
  if (!table.own.length) throw new Error("no processes listed");
  return table;
}

export function readProcesses(signal: AbortSignal): Promise<ProcessTable> {
  if (process.platform === "linux") return readLinuxProcesses(signal);
  if (process.platform === "darwin") return readMacProcesses(signal);
  return Promise.reject(new Error("unsupported platform"));
}
