// Counts commits of a checkout that no remote has.
import { spawn } from "node:child_process";
import { devNull } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { WorktreeState } from "./live-work-contract.js";

const COMMAND_MS = 20_000;
/**
 * The only addresses a background check contacts. A checkout names its remote
 * itself, so any other address could point it at an internal service.
 */
const CODE_HOSTS: readonly string[] = [
  "https://github.com", "https://gitlab.com", "https://bitbucket.org", "https://codeberg.org",
];
const MAX_OUTPUT = 64 * 1024 * 1024;

class RemoteUnknown extends Error {}

function environment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"])
    delete env[name];
  return {
    ...env,
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    // Never wait for a person.
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "false",
    GCM_INTERACTIVE: "never",
    // If this worker is killed, a silent connection ends by itself.
    GIT_HTTP_LOW_SPEED_LIMIT: "1",
    GIT_HTTP_LOW_SPEED_TIME: "20",
    // Older versions of Git ignore GIT_NO_LAZY_FETCH and would let a partial
    // clone start a transport, with programs that its configuration names.
    GIT_ALLOW_PROTOCOL: "none",
  };
}

type Git = (args: string[], input?: string) => Promise<string>;
type Opener = ((cwd: string, extra?: NodeJS.ProcessEnv) => Git) & { platform: NodeJS.Platform; origins: readonly string[] };
/**
 * Git talks to a remote through child processes that outlive it. They work
 * inside the checkout and would look like live work, so a command that is
 * stopped takes its whole process group with it.
 */
const gitIn = (cwd: string, signal: AbortSignal, extra: NodeJS.ProcessEnv = {}): Git =>
  (args, input) => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("git stopped"));
    const child = spawn("git", ["-C", cwd, ...args],
      { detached: true, stdio: ["pipe", "pipe", "ignore"], env: { ...environment(), ...extra } });
    const output: Buffer[] = [];
    let size = 0;
    let stopped = false;
    const stop = () => {
      stopped = true;
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch { /* The group has ended. */ }
    };
    const timer = setTimeout(stop, COMMAND_MS);
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) stop();
      else output.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
    const finish = (code: number | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (code === 0 && !stopped) resolve(Buffer.concat(output).toString("utf8"));
      else reject(new Error("git failed"));
    };
    child.on("error", () => finish(null));
    // Not "exit": the output is complete, and every process that held it is gone.
    child.on("close", finish);
  });
const lines = (text: string) => text.split("\n").filter(Boolean);

/** Commits any branch or pull request of a remote points to and this repository knows. */
export type RemoteTips = Map<string, Promise<string[]>>;
async function listRemote(git: Git, open: Opener, checkout: string, remote: string): Promise<string> {
  const url = (await git(["remote", "get-url", remote])).trim();
  const local = /^file:\/\//i.test(url) ? fileURLToPath(url) : path.isAbsolute(url) ? url : undefined;
  // Reading its refs in place starts no transport. The ceiling keeps git from
  // answering for a repository further up when this one is gone.
  if (local !== undefined)
    return open(local, { GIT_CEILING_DIRECTORIES: path.dirname(local) })(["for-each-ref", "--format=%(objectname)"]);
  // SSH can open a prompt of a key agent. On macOS any request can: credential
  // helpers read the keychain, and a refused one deletes the saved password.
  if (open.platform === "darwin" || !URL.canParse(url)) throw new RemoteUnknown();
  const address = new URL(url);
  if (!open.origins.includes(address.origin)) throw new RemoteUnknown();
  // Every user of the machine can read the arguments of a process.
  address.username = "";
  address.password = "";
  // By address and without a repository, so nothing that the checkout configures
  // is used: its credential helper would be a program run by a background check.
  // The settings of the user, including their helper, stay in effect.
  // Git gets the parsed address, because it reads some spellings differently.
  return open(checkout, { GIT_DIR: devNull, GIT_ALLOW_PROTOCOL: address.protocol.slice(0, -1) })(
    ["-c", "http.followRedirects=false", "ls-remote", "--quiet", "--", address.href]);
}
async function readTips(git: Git, open: Opener, checkout: string, remote: string): Promise<string[]> {
  const listed = await listRemote(git, open, checkout, remote).catch(() => { throw new RemoteUnknown(); });
  const hashes = new Set(lines(listed).map((line) => line.split("\t", 1)[0]).filter((hash) => /^[0-9a-f]{40,64}$/.test(hash)));
  const known = await git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], [...hashes].join("\n") + "\n");
  return lines(known).filter((line) => line.endsWith(" commit")).map((line) => line.split(" ", 1)[0]);
}

async function countUnsent(checkout: string, open: Opener, tips: RemoteTips): Promise<number> {
  const git = open(checkout);
  // Usually one command settles it: every commit is on a branch fetched before.
  if ((await git(["rev-list", "--count", "HEAD", "--not", "--remotes"]).catch(() => "")).trim() === "0") return 0;
  const refs = lines(await git(["for-each-ref", "--format=%(refname)", "--count=1", "refs/heads", "refs/remotes"]));
  const head = (await git(["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "")).trim();
  // A new repository has no commit yet; any other unreadable HEAD is an error.
  if (!head) {
    if (refs.length) throw new Error("no HEAD");
    await git(["symbolic-ref", "--quiet", "HEAD"]);
    return 0;
  }
  const count = async (excluded: string[]) => Number(await git(
    ["rev-list", "--count", "--stdin"], [head, ...excluded.map((hash) => `^${hash}`)].join("\n") + "\n"));
  const tracked = lines(await git(["for-each-ref", "--format=%(objectname)", "refs/remotes"]));
  const remotes = lines(await git(["remote"]));
  if (!remotes.length) {
    // Nothing can be sent. Commits that another branch has are not lost here.
    const branch = (await git(["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim();
    const others = lines(await git(["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"]))
      .filter((line) => line.slice(line.indexOf(" ") + 1) !== branch).map((line) => line.split(" ", 1)[0]);
    return count([...tracked, ...others]);
  }
  let unsent = 0;
  // A single-branch clone never records its pushed branches, and a merged branch
  // disappears after a fetch. The remote knows better: code hosts keep the
  // commits of a pull request even after a squash merge.
  const common = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  const excluded = [...tracked];
  let unknown = false;
  for (const remote of remotes.sort((a, b) => Number(b === "origin") - Number(a === "origin")).slice(0, 5)) {
    const key = `${common}\0${remote}`;
    let answer = tips.get(key);
    if (!answer) tips.set(key, answer = readTips(git, open, checkout, remote));
    try {
      excluded.push(...await answer);
    } catch {
      unknown = true;
      continue;
    }
    unsent = await count(excluded);
    if (!unsent) return 0;
  }
  if (unknown || remotes.length > 5) throw new RemoteUnknown();
  return unsent;
}

export async function unsentCommits(
  paths: readonly string[], tips: RemoteTips, signal: AbortSignal,
  platform: NodeJS.Platform = process.platform, origins = CODE_HOSTS,
): Promise<Pick<WorktreeState, "commits" | "reason">> {
  const open: Opener = Object.assign(
    (cwd: string, extra?: NodeJS.ProcessEnv) => gitIn(cwd, signal, extra), { platform, origins });
  try {
    let commits = 0;
    for (const checkout of paths) {
      signal.throwIfAborted();
      commits += await countUnsent(checkout, open, tips);
    }
    return { commits };
  } catch (error) {
    return { commits: null, reason: signal.aborted ? "timeout" : error instanceof RemoteUnknown ? "remote" : "git" };
  }
}
