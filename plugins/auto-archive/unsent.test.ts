import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { checkLiveWork } from "./live-work-host.js";
import { readLinuxProcesses } from "./processes.js";
import { unsentCommits } from "./unsent.js";

// Each git command is a process of its own; a busy machine needs time for them.
vi.setConfig({ testTimeout: 30_000 });
const signal = new AbortController().signal;
let root: string;
beforeAll(() => { root = realpathSync(mkdtempSync(path.join(tmpdir(), "unsent-"))); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("unsent commits", () => {
  // Plumbing only: no hook, signature or identity of this machine is involved.
  const git = (cwd: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=Example", "-c", "user.email=example@example.com", ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (cwd: string, name: string, parents = [git(cwd, "rev-parse", "HEAD")]) => {
    writeFileSync(path.join(cwd, name), name);
    git(cwd, "add", name);
    const hash = git(cwd, "commit-tree", "-m", name, ...parents.flatMap((p) => ["-p", p]), git(cwd, "write-tree"));
    git(cwd, "update-ref", "HEAD", hash);
  };
  /** The effect of a push that leaves no trace in the local repository. */
  const publish = (remote: string, from: string, branch: string) =>
    git(remote, "fetch", "-q", from, `refs/heads/${branch}:refs/heads/${branch}`);
  let template: string;
  beforeAll(() => {
    template = path.join(root, "template");
    const remote = path.join(template, "remote.git");
    const main = path.join(template, "main");
    mkdirSync(template);
    git(template, "init", "-q", "--bare", "-b", "main", remote);
    git(template, "init", "-q", "-b", "main", main);
    commit(main, "base", []);
    git(main, "branch", "work");
    git(main, "symbolic-ref", "HEAD", "refs/heads/work");
    git(main, "remote", "add", "origin", "REMOTE");
    git(main, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    git(main, "update-ref", "refs/remotes/origin/main", "refs/heads/main");
    publish(remote, main, "main");
  }, 60_000);
  let serial = 0;
  /** A clone that only tracks `main`, on its own branch `work`. */
  const setup = () => {
    const base = path.join(root, `repo${serial++}`);
    cpSync(template, base, { recursive: true });
    const remote = path.join(base, "remote.git");
    const tree = path.join(base, "main");
    const config = path.join(tree, ".git", "config");
    writeFileSync(config, readFileSync(config, "utf8").replace("REMOTE", remote));
    return { remote, tree };
  };
  const ask = async (tree: string, budgetMs = 20_000, platform?: NodeJS.Platform, origins?: string[]) => (await checkLiveWork(
    { threads: [], worktrees: [{ id: "env", paths: [tree] }], budgetMs },
    { signal, daemonPid: 2, platform, origins, processes: async () => ({ parents: new Map(), own: [] }) },
  )).worktrees.env;
  const sent = { processes: 0, commits: 0 };

  it("counts commits until the branch is on the remote, even in a single-branch clone", async () => {
    const { remote, tree } = setup();
    expect(await ask(tree)).toEqual(sent);
    commit(tree, "one");
    commit(tree, "two");
    expect(await ask(tree)).toEqual({ processes: 0, commits: 2 });
    publish(remote, tree, "work");
    expect(git(tree, "rev-list", "--count", "HEAD", "--not", "--remotes")).toBe("2");
    expect(await ask(tree)).toEqual(sent);
    commit(tree, "three");
    expect(await ask(tree)).toEqual({ processes: 0, commits: 1 });
  });

  it("releases a squash-merged pull request whose branch is gone", async () => {
    const { remote, tree } = setup();
    commit(tree, "one");
    publish(remote, tree, "work");
    git(remote, "update-ref", "refs/pull/1/head", "refs/heads/work");
    git(remote, "update-ref", "-d", "refs/heads/work");
    expect(git(tree, "rev-list", "--count", "HEAD", "--not", "--remotes")).toBe("1");
    expect(await ask(tree)).toEqual(sent);
  });

  it("works in a linked worktree", async () => {
    const { tree } = setup();
    const linked = path.join(root, "linked");
    git(tree, "worktree", "add", "-q", "-b", "linked", linked);
    commit(linked, "one");
    expect(await ask(linked)).toEqual({ processes: 0, commits: 1 });
    expect(await ask(tree)).toEqual(sent);
  });

  it("checks a detached HEAD like a branch", async () => {
    const { tree } = setup();
    git(tree, "checkout", "-q", "--detach");
    expect(await ask(tree)).toEqual(sent);
    commit(tree, "one");
    expect(await ask(tree)).toEqual({ processes: 0, commits: 1 });
  });

  it("asks a remote once for all checkouts of a repository", async () => {
    const tips = new Map();
    const { tree } = setup();
    commit(tree, "one");
    await unsentCommits([tree, tree, tree], tips, signal);
    expect(tips.size).toBe(1);
  });

  it("without a remote counts commits that no other branch has", async () => {
    const { tree } = setup();
    git(tree, "remote", "remove", "origin");
    expect(await ask(tree)).toEqual(sent);
    commit(tree, "one");
    expect(await ask(tree)).toEqual({ processes: 0, commits: 1 });
    git(tree, "update-ref", "refs/heads/main", "refs/heads/work");
    expect(await ask(tree)).toEqual(sent);
  });

  it("does not guess when a remote cannot be asked", async () => {
    const { tree } = setup();
    git(tree, "remote", "set-url", "origin", path.join(root, "absent.git"));
    // Everything is known to be on the remote, so it need not be asked.
    expect(await ask(tree)).toEqual(sent);
    commit(tree, "one");
    expect(await ask(tree)).toEqual({ processes: 0, commits: null, reason: "remote" });
    git(tree, "remote", "set-url", "origin", "git@example.invalid:example/example.git");
    expect(await ask(tree)).toEqual({ processes: 0, commits: null, reason: "remote" });
  });

  it("accepts a commit that a second remote has", async () => {
    const { tree } = setup();
    const fork = path.join(root, `fork${serial++}.git`);
    git(root, "init", "-q", "--bare", fork);
    git(tree, "remote", "add", "fork", fork);
    commit(tree, "one");
    publish(fork, tree, "work");
    expect(await ask(tree)).toEqual(sent);
  });

  describe("a remote on the network", () => {
    let server: Server | undefined;
    afterEach(() => { server?.closeAllConnections(); server?.close(); });
    /** Answers with 401, or accepts the request and stays silent. */
    const listen = async (silent: boolean) => {
      let requests = 0;
      server = createServer((_request, response) => {
        requests++;
        if (!silent) response.writeHead(401, { "WWW-Authenticate": 'Basic realm="synthetic"' }).end();
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      const origin = `http://127.0.0.1:${port}`;
      return { origin, port, url: `${origin}/example.git`, requests: () => requests };
    };

    it("is never asked on macOS, nor is a credential helper", async () => {
      const { origin, url, requests } = await listen(false);
      const { tree } = setup();
      const called = path.join(root, `helper${serial++}`);
      git(tree, "remote", "set-url", "origin", url);
      git(tree, "config", "credential.helper", `!touch '${called}'; true`);
      expect(await ask(tree, 20_000, "darwin", [origin])).toEqual(sent);
      commit(tree, "one");
      expect(await ask(tree, 20_000, "darwin", [origin])).toEqual({ processes: 0, commits: null, reason: "remote" });
      expect(requests()).toBe(0);
      expect(existsSync(called)).toBe(false);
      // Elsewhere the same remote is asked.
      expect(await ask(tree, 20_000, "linux", [origin])).toEqual({ processes: 0, commits: null, reason: "remote" });
      expect(requests()).toBeGreaterThan(0);
    });

    it("runs a credential helper of the user, but none from the checkout", async () => {
      const { origin, url, requests } = await listen(false);
      const { tree } = setup();
      const [local, global] = ["local", "global"].map((name) => path.join(root, `${name}${serial++}`));
      const config = path.join(root, `gitconfig${serial++}`);
      writeFileSync(config, `[credential]\n\thelper = "!touch '${global}'; true"\n`);
      git(tree, "remote", "set-url", "origin", url);
      git(tree, "config", "credential.helper", `!touch '${local}'; true`);
      commit(tree, "one");
      vi.stubEnv("GIT_CONFIG_GLOBAL", config);
      try {
        expect(await ask(tree, 20_000, "linux", [origin])).toEqual({ processes: 0, commits: null, reason: "remote" });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(requests()).toBeGreaterThan(0);
      expect(existsSync(global)).toBe(true);
      expect(existsSync(local)).toBe(false);
    });

    it("runs no program that the checkout configures", async () => {
      const { origin, url, requests } = await listen(false);
      const { remote, tree } = setup();
      const called = path.join(root, `program${serial++}`);
      const program = path.join(root, `program${serial++}.sh`);
      writeFileSync(program, `#!/bin/sh\ntouch '${called}'\n`, { mode: 0o755 });
      const hooks = path.join(root, `hooks${serial++}`);
      mkdirSync(hooks);
      for (const hook of ["reference-transaction", "post-index-change"]) cpSync(program, path.join(hooks, hook));
      commit(tree, "one");
      // The remote has a commit that this partial clone lacks and could fetch.
      git(remote, "update-ref", "refs/heads/other", git(remote, "commit-tree", "-m", "other", "main^{tree}"));
      git(tree, "remote", "add", "lazy", url);
      for (const [name, value] of Object.entries({
        "core.repositoryFormatVersion": "1", "extensions.partialClone": "lazy", "remote.lazy.promisor": "true",
        "core.fsmonitor": program, "core.pager": program, "core.sshCommand": program, "core.askPass": program,
        "core.alternateRefsCommand": program, "core.hooksPath": hooks, "credential.helper": program,
        "remote.origin.uploadpack": program, "remote.lazy.uploadpack": program, "gpg.program": program,
      })) git(tree, "config", name, value);
      await ask(tree, 20_000, "darwin", [origin]);
      expect(requests()).toBe(0);
      expect(existsSync(called)).toBe(false);
      await ask(tree, 20_000, "linux", [origin]);
      expect(existsSync(called)).toBe(false);
    });

    it("goes only to the listed code hosts, whatever address a checkout names", async () => {
      // As a proxy, this server sees every request, wherever it is meant to go.
      const reached: string[] = [];
      const { port } = await listen(false);
      server!.on("request", (request) => reached.push(String(request.url)));
      server!.on("connect", (request, socket) => { reached.push(String(request.url)); socket.destroy(); });
      const { tree } = setup();
      commit(tree, "one");
      const visit = async (address: string) => {
        git(tree, "remote", "set-url", "origin", address);
        reached.length = 0;
        expect(await ask(tree, 20_000, "linux")).toEqual({ processes: 0, commits: null, reason: "remote" });
        return [...new Set(reached)];
      };
      for (const name of ["http_proxy", "https_proxy"]) vi.stubEnv(name, `http://127.0.0.1:${port}`);
      for (const name of ["no_proxy", "NO_PROXY"]) vi.stubEnv(name, "");
      try {
        for (const address of [
          `http://127.0.0.1:${port}/a.git`, `https://127.0.0.1:${port}/a.git`, `http://localhost:${port}/a.git`,
          "https://github.com.example.org/a.git", `https://github.com@127.0.0.1:${port}/a.git`,
          "https://github.com:8443/a.git", "http://github.com/a.git", "https://github.com./a.git",
        ]) expect(await visit(address), address).toEqual([]);
        expect(await visit("https://github.com/a.git")).toEqual(["github.com:443"]);
        // Git and URL parsers read this one differently; it must not reach 127.0.0.1.
        expect(await visit("https://github.com\\@127.0.0.1/a.git")).toEqual(["github.com:443"]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("keeps a login in the address out of every command line and request", async () => {
      const { origin, requests } = await listen(false);
      const sentLogins: unknown[] = [];
      server!.on("request", (request) => sentLogins.push(request.headers.authorization));
      const { tree } = setup();
      git(tree, "remote", "set-url", "origin", `${origin.replace("//", "//example-user:example-password@")}/example.git`);
      commit(tree, "one");
      // Git writes down its own arguments and those of the programs it starts.
      const trace = path.join(root, `trace${serial++}`);
      vi.stubEnv("GIT_TRACE", trace);
      try {
        expect(await ask(tree, 20_000, "linux", [origin])).toEqual({ processes: 0, commits: null, reason: "remote" });
      } finally {
        vi.unstubAllEnvs();
      }
      const commands = readFileSync(trace, "utf8");
      expect(commands).toContain(`${origin}/example.git`);
      expect(commands).not.toMatch(/example-user|example-password/);
      expect(requests()).toBeGreaterThan(0);
      expect(new Set(sentLogins)).toEqual(new Set([undefined]));
    });

    it("does not follow a redirect", async () => {
      const inner = await listen(false);
      const outer = createServer((_request, response) => response.writeHead(302, { Location: `${inner.url}/info/refs?service=git-upload-pack` }).end());
      await new Promise<void>((resolve) => outer.listen(0, "127.0.0.1", resolve));
      try {
        const origin = `http://127.0.0.1:${(outer.address() as { port: number }).port}`;
        const { tree } = setup();
        git(tree, "remote", "set-url", "origin", `${origin}/example.git`);
        commit(tree, "one");
        expect(await ask(tree, 20_000, "linux", [origin])).toEqual({ processes: 0, commits: null, reason: "remote" });
        expect(inner.requests()).toBe(0);
      } finally {
        outer.close();
      }
    });

    it("still counts a local remote on macOS", async () => {
      const { remote, tree } = setup();
      commit(tree, "one");
      expect(await ask(tree, 20_000, "darwin")).toEqual({ processes: 0, commits: 1 });
      publish(remote, tree, "work");
      expect(await ask(tree, 20_000, "darwin")).toEqual(sent);
      git(tree, "remote", "set-url", "origin", `file://${remote}`);
      expect(await ask(tree, 20_000, "darwin")).toEqual(sent);
    });

    it.runIf(process.platform === "linux")("leaves no git process behind when it does not answer", async () => {
      const { origin, url, requests } = await listen(true);
      const { tree } = setup();
      git(tree, "remote", "set-url", "origin", url);
      commit(tree, "one");
      expect(await ask(tree, 3000, "linux", [origin])).toEqual({ processes: 0, commits: null, reason: "timeout" });
      expect(requests()).toBeGreaterThan(0);
      const inside = (await readLinuxProcesses(signal)).own.filter((p) => p.cwd === tree);
      expect(inside.map((p) => p.command[0])).toEqual([]);
    });
  });

  it("touches neither git nor a path on an unsupported system", async () => {
    const { tree } = setup();
    const trace = path.join(root, `trace${serial++}`);
    const processes = vi.fn(async () => ({ parents: new Map(), own: [] }));
    vi.stubEnv("GIT_TRACE", trace);
    try {
      expect(await checkLiveWork(
        { threads: ["thr_a"], worktrees: [{ id: "env_a", paths: [tree] }, { id: "env_b", paths: [tree] }], budgetMs: 20_000 },
        { signal, daemonPid: 2, platform: "win32", processes },
      )).toEqual({
        threads: null,
        worktrees: {
          env_a: { processes: null, commits: null, reason: "git" },
          env_b: { processes: null, commits: null, reason: "git" },
        },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(processes).not.toHaveBeenCalled();
    expect(existsSync(trace)).toBe(false);
  });

  it("does not open a file address on another machine", async () => {
    const { tree } = setup();
    git(tree, "remote", "set-url", "origin", "file://files.example.org/share/a.git");
    commit(tree, "one");
    const trace = path.join(root, `trace${serial++}`);
    vi.stubEnv("GIT_TRACE", trace);
    try {
      for (const platform of ["linux", "darwin"] as const)
        expect(await ask(tree, 20_000, platform)).toEqual({ processes: 0, commits: null, reason: "remote" });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readFileSync(trace, "utf8")).not.toMatch(/share|files\.example/);
  });

  it("reports a broken checkout, an empty repository and a spent budget", async () => {
    expect(await ask(path.join(root, "nowhere"))).toEqual({ processes: 0, commits: null, reason: "git" });
    const empty = path.join(root, "empty");
    git(root, "init", "-q", empty);
    expect(await ask(empty)).toEqual(sent);
    const { tree } = setup();
    const expired = await checkLiveWork({ threads: [], worktrees: [{ id: "env", paths: [tree] }], budgetMs: 1 },
      { signal, daemonPid: 2, processes: () => new Promise((resolve) => setTimeout(() => resolve({ parents: new Map(), own: [] }), 30)) });
    expect(expired.worktrees.env).toMatchObject({ commits: null, reason: "timeout" });
  });
});
