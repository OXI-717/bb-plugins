// Counts commits of a checkout that no remote has.
import { execFile } from "node:child_process";
import type { WorktreeState } from "./live-work-contract.js";

const COMMAND_MS = 20_000;
/** A remote is asked only over these; SSH could open a prompt of a key agent. */
const QUIET_REMOTE = /^(https?:\/\/|file:\/\/|\/)/i;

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
  };
}

type Git = (args: string[], input?: string) => Promise<string>;
const gitIn = (cwd: string, signal: AbortSignal): Git => (args, input) =>
  new Promise((resolve, reject) => {
    const child = execFile("git", ["-C", cwd, ...args],
      { signal, timeout: COMMAND_MS, maxBuffer: 64 * 1024 * 1024, env: environment() },
      (error, stdout) => (error ? reject(new Error("git failed")) : resolve(stdout)));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
const lines = (text: string) => text.split("\n").filter(Boolean);

/** Commits any branch or pull request of a remote points to and this repository knows. */
export type RemoteTips = Map<string, Promise<string[]>>;
async function readTips(git: Git, remote: string): Promise<string[]> {
  const url = (await git(["remote", "get-url", remote])).trim();
  if (!QUIET_REMOTE.test(url)) throw new RemoteUnknown();
  const listed = await git(["ls-remote", "--quiet", remote]).catch(() => { throw new RemoteUnknown(); });
  const hashes = new Set(lines(listed).map((line) => line.split("\t", 1)[0]).filter((hash) => /^[0-9a-f]{40,64}$/.test(hash)));
  const known = await git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], [...hashes].join("\n") + "\n");
  return lines(known).filter((line) => line.endsWith(" commit")).map((line) => line.split(" ", 1)[0]);
}

async function countUnsent(git: Git, tips: RemoteTips): Promise<number> {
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
    if (!answer) tips.set(key, answer = readTips(git, remote));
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
): Promise<Pick<WorktreeState, "commits" | "reason">> {
  try {
    let commits = 0;
    for (const path of paths) {
      signal.throwIfAborted();
      commits += await countUnsent(gitIn(path, signal), tips);
    }
    return { commits };
  } catch (error) {
    return { commits: null, reason: signal.aborted ? "timeout" : error instanceof RemoteUnknown ? "remote" : "git" };
  }
}
