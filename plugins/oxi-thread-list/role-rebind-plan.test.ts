import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import plugin from "./server.js";
import { defaultPreferences } from "./shared/preferences.js";

const OLD = "thr_old";
const NEW = "thr_new";
const SECRET = "do-not-print-this";
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rebind-plan-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const file = (path: string, text: string) => {
  const full = join(dir, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, text);
  return full;
};

function script(id: string, options: { text?: string; env?: Record<string, string>; enabled?: boolean } = {}) {
  return {
    automation: {
      id, name: `Job ${id}`, enabled: options.enabled ?? true,
      execution: {
        mode: "script", env: options.env ?? {},
        storedScriptPath: file(`plugins/automations/scripts/${id}/run.sh`, options.text ?? "true\n"),
        workingDirectory: { type: "project" },
      },
    },
    project: { id: "proj_demo", name: "Demo" },
  };
}

async function setup(options: {
  automations?: unknown[] | Error;
  permanent?: string[];
  keep?: unknown;
  threads?: Record<string, object | Error>;
  metadataError?: Error;
} = {}) {
  const threads: Record<string, object | Error> = {
    [OLD]: { providerId: "claude-code" }, [NEW]: { providerId: "codex" }, thr_none: {}, ...options.threads,
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "oxi-thread-list",
    dataDir: dir,
    sdk: {
      plugins: {
        callRpc: async ({ pluginId }: { pluginId: string }) => {
          if (pluginId !== "automations") return { preferences: defaultPreferences() };
          if (options.automations instanceof Error) throw options.automations;
          return { automations: options.automations ?? [] };
        },
        getSettings: async () => {
          if (options.keep instanceof Error) throw options.keep;
          return { ok: true, schema: {}, values: { keepThreadIds: options.keep ?? "[]" } };
        },
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const thread = threads[threadId];
          if (thread instanceof Error) throw thread;
          return makeThreadResponse({ id: threadId, status: "idle", archivedAt: null, deletedAt: null, ...thread });
        },
        getPluginMetadata: async ({ threadId }: { threadId: string }) => {
          if (options.metadataError) throw options.metadataError;
          return (options.permanent ?? []).includes(threadId) ? { permanent: true } : {};
        },
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  await bb.storage.kv.set("orchestrators:v1", [NEW, OLD]);
  await bb.storage.kv.set("role-addresses:v1", {
    "demo:memory": { threadId: OLD, role: "orchestrator", revision: 4, updatedAt: 1, history: [] },
  });
  await plugin(bb);
  const stored = () => bb.storage.kv.get("role-addresses:v1");
  const run = async (...argv: string[]) => {
    const result = await harness.behavior.runCli(["role", "rebind", ...argv, "--json"]);
    return { exitCode: result.exitCode, stdout: result.stdout, body: JSON.parse(result.stdout) };
  };
  return { harness, run, stored, plan: () => run("demo:memory", NEW, "--dry-run") };
}

describe("role rebind", () => {
  it("refuses without --dry-run and changes nothing", async () => {
    const { run, stored } = await setup();
    const before = await stored();
    expect(await run("demo:memory", NEW)).toMatchObject({
      exitCode: 24, body: { ok: false, error: { code: "dry_run_required" } },
    });
    expect(await stored()).toEqual(before);
  });

  it("shows both threads and the next revision, and writes nothing", async () => {
    const { plan, stored, harness } = await setup();
    const before = await stored();
    const { exitCode, body } = await plan();
    expect(exitCode).toBe(0);
    expect(body).toMatchObject({
      address: "demo:memory", dryRun: true, changed: true, revision: 4, nextRevision: 5,
      from: { threadId: OLD, role: "orchestrator", status: "idle", providerId: "claude-code" },
      to: { threadId: NEW, role: "orchestrator", status: "idle", providerId: "codex" },
    });
    expect(await stored()).toEqual(before);
    expect(harness.sdk.calls.map((call) => call.path).filter((path) => /update|set[A-Z]|archive|send/.test(path))).toEqual([]);
  });

  it("lists every copy in automations without printing prompts, scripts or values", async () => {
    const { plan } = await setup({
      automations: [
        {
          automation: {
            id: "auto_agent", name: "Agent", enabled: true,
            execution: { mode: "agent", targetThreadId: OLD, prompt: `${SECRET} ask ${OLD} and ${OLD}, not ${OLD}er` },
          },
          project: { id: "proj_demo" },
        },
        script("auto_script", {
          text: `echo ${SECRET}; send ${OLD}\n`,
          env: {
            NOTIFY_THREAD: OLD, BB_THREAD_ID: OLD, COMMAND_JSON: `["${SECRET}","${OLD}"]`,
            DATA_PATH: `/srv/${SECRET}/${OLD}/data`, OTHER: SECRET,
          },
          enabled: false,
        }),
        script("auto_unrelated", { env: { NOTIFY_THREAD: "thr_older" } }),
      ],
    });
    const { body, stdout } = await plan();
    const rows = body.copies.map((copy: any) => [copy.automation.id, copy.kind, copy.field, copy.current, copy.next, copy.occurrences]);
    expect(rows).toEqual([
      ["auto_agent", "automation-target", "targetThreadId", OLD, NEW, undefined],
      ["auto_agent", "automation-prompt", "prompt", `…${OLD}…`, `…${NEW}…`, 2],
      ["auto_script", "automation-variable", "env.NOTIFY_THREAD", OLD, NEW, undefined],
      ["auto_script", "automation-variable", "env.BB_THREAD_ID", OLD, NEW, undefined],
      ["auto_script", "automation-variable", "env.COMMAND_JSON", `…${OLD}…`, `…${NEW}…`, undefined],
      ["auto_script", "automation-state-path", "env.DATA_PATH", `…${OLD}…`, `…${NEW}…`, undefined],
      ["auto_script", "automation-script", "script", `…${OLD}…`, `…${NEW}…`, undefined],
    ]);
    expect(body.copies[2].automation).toEqual({
      id: "auto_script", name: "Job auto_script", projectId: "proj_demo", enabled: false,
    });
    // No declared state: the check is openly missing, not passed.
    expect(new Set(body.copies.map((copy: any) => copy.stateCheck))).toEqual(new Set(["not-checked"]));
    expect(stdout).not.toContain(SECRET);
  });

  it("shows monitors that keep the recipient, and one that also keeps the provider", async () => {
    const monitor = (id: string, state: unknown) => {
      file(`state/${id}/state.json`, JSON.stringify(state));
      return script(id, { env: { MONITOR_THREAD: OLD, MONITOR_STATE_DIR: join(dir, "state", id) } });
    };
    const { plan } = await setup({
      automations: [
        monitor("auto_triage", { identity: [1, OLD] }),
        monitor("auto_digest", { identity: ["demo", OLD], pending: null }),
        monitor("auto_pool", { identity: [OLD, "claude-code"] }),
        monitor("auto_clean", { cursor: 5, note: `${OLD}er` }),
      ],
    });
    const { body } = await plan();
    const checks = Object.fromEntries(body.copies.map((copy: any) => [copy.automation.id, copy.stateCheck]));
    expect(checks).toEqual({
      auto_triage: "stores-recipient-id", auto_digest: "stores-recipient-id",
      auto_pool: "stores-recipient-id", auto_clean: "no-recipient-id-found",
    });
    expect(body.copies.filter((copy: any) => copy.kind === "automation-state-content")).toHaveLength(3);
    expect(body.warnings.map((warning: any) => [warning.automationId, warning.code])).toEqual([
      ["auto_triage", "recipient-id-in-state"],
      ["auto_digest", "recipient-id-in-state"],
      ["auto_pool", "recipient-id-in-state"],
      ["auto_pool", "provider-in-state"],
    ]);
  });

  it("finds a recipient that only the saved state names", async () => {
    file("state/a/state.json", JSON.stringify({ pending: { to: OLD } }));
    file("state/b/state.json", "{}");
    const { body } = await (await setup({
      automations: [
        script("auto_resolver", { text: "role resolve demo:memory\n", env: { STATE_DIR: join(dir, "state/a") } }),
        script("auto_other", { env: { STATE_DIR: join(dir, "state/b") } }),
        script("auto_undeclared"),
      ],
    })).plan();
    expect(body.copies).toMatchObject([
      { kind: "automation-state-content", automation: { id: "auto_resolver" }, stateCheck: "stores-recipient-id" },
    ]);
    expect(body.warnings).toMatchObject([{ code: "recipient-id-in-state", automationId: "auto_resolver" }]);
    expect(body.notChecked).toContainEqual(expect.objectContaining({
      what: "scripts without a declared state path", automationIds: ["auto_undeclared"],
    }));
    expect(JSON.stringify(body.notChecked)).not.toContain("auto_other");
  });

  it("reports the unread part of a state even when a recipient was found", async () => {
    file("state/state.json", JSON.stringify([OLD]));
    file("state/large.json", "x".repeat(2 * 1024 * 1024 + 1));
    const { body } = await (await setup({
      automations: [script("auto_partial", { env: { THREAD: OLD, STATE_DIR: join(dir, "state") } })],
    })).plan();
    expect(body.copies[0].stateCheck).toBe("stores-recipient-id");
    expect(body.notChecked).toContainEqual(expect.objectContaining({
      what: "part of the saved state", automationIds: ["auto_partial"],
    }));
  });

  it("says that a saved provider was not checked when the old thread is gone", async () => {
    file("state/state.json", JSON.stringify({ identity: [OLD, "claude-code"] }));
    const { body } = await (await setup({
      threads: { [OLD]: Object.assign(new Error("HTTP 404"), { status: 404, code: "thread_not_found" }) },
      automations: [script("auto_pool", { env: { MONITOR_STATE_DIR: join(dir, "state"), THREAD: OLD } })],
    })).plan();
    expect(body.warnings.map((warning: any) => warning.code)).toEqual(["recipient-id-in-state"]);
    expect(body.notChecked).toContainEqual(expect.objectContaining({
      what: "provider in saved state", automationIds: ["auto_pool"],
    }));
  });

  it("does not follow links, open pipes or read secrets, and then says the state is not checked", async () => {
    const outside = file("outside.json", OLD);
    const cases: Record<string, (folder: string) => void> = {
      link: (folder) => symlinkSync(outside, join(folder, "state.json")),
      pipe: (folder) => { execFileSync("mkfifo", [join(folder, "state.json")]); },
      secret: (folder) => writeFileSync(join(folder, "api-token.json"), OLD),
      secret_folder: (folder) => {
        mkdirSync(join(folder, ".secrets"));
        writeFileSync(join(folder, ".secrets", "state.json"), OLD);
      },
      crowded: (folder) => {
        // The id is past the entry limit, behind folders that hold no files.
        for (let n = 0; n < 250; n++) mkdirSync(join(folder, `d${n}`));
        writeFileSync(join(folder, "state.json"), OLD);
      },
      large: (folder) => writeFileSync(join(folder, "state.json"), OLD + "x".repeat(2 * 1024 * 1024)),
    };
    const automations = Object.entries(cases).map(([name, prepare]) => {
      const folder = join(dir, "state", name);
      mkdirSync(folder, { recursive: true });
      prepare(folder);
      return script(`auto_${name}`, { env: { THREAD: OLD, STATE_DIR: folder } });
    });
    automations.push(script("auto_missing", { env: { THREAD: OLD, STATE_DIR: join(dir, "absent") } }));
    automations.push(script("auto_secret_name", { env: { THREAD: OLD, STATE_TOKEN_FILE: outside } }));
    const { body } = await (await setup({ automations })).plan();
    expect(body.copies).toHaveLength(8);
    for (const copy of body.copies) expect(copy.stateCheck).toBe("not-checked");
    expect(body.warnings).toEqual([]);
  });

  it("reads scripts only from BB's own script folder", async () => {
    const row = script("auto_outside", { env: { THREAD: OLD } });
    row.automation.execution.storedScriptPath = file("elsewhere/run.sh", OLD);
    const { body } = await (await setup({ automations: [row] })).plan();
    expect(body.copies.map((copy: any) => copy.kind)).toEqual(["automation-variable"]);
    expect(body.notChecked).toContainEqual(expect.objectContaining({
      what: "automation scripts", automationIds: ["auto_outside"],
    }));
  });

  it("lists Auto Archive marks and always names Pooler and other places as not checked", async () => {
    const { body } = await (await setup({ permanent: [OLD], keep: JSON.stringify([OLD, "thr_x"]) })).plan();
    expect(body.copies).toEqual([
      { kind: "auto-archive-permanent", field: "permanent", current: OLD, next: NEW, stateCheck: "not-applicable" },
      { kind: "auto-archive-keep-list", field: "keepThreadIds", current: OLD, next: NEW, stateCheck: "not-applicable" },
    ]);
    expect(body.notChecked.map((item: any) => item.what)).toEqual(["Account Pooler priorityThreadIds", "other places"]);
  });

  it("names every source it could not read instead of showing an empty plan", async () => {
    const failure = new TypeError("fetch failed");
    const { body } = await (await setup({ automations: failure, keep: failure, metadataError: failure })).plan();
    expect(body.copies).toEqual([]);
    expect(body.notChecked.map((item: any) => item.what)).toEqual([
      "BB automations", "auto-archive permanent threads", "auto-archive keepThreadIds setting",
      "Account Pooler priorityThreadIds", "other places",
    ]);
    const partial = await (await setup({ automations: [{ automation: { id: 5 } }] })).plan();
    expect(partial.body.notChecked[0]).toMatchObject({ what: "BB automations", reason: expect.stringContaining("1 automation") });
  });

  it("plans away from an archived or deleted thread but only to a live one with a role", async () => {
    const gone = Object.assign(new Error("HTTP 404"), { status: 404, code: "thread_not_found" });
    expect((await (await setup({ threads: { [OLD]: { archivedAt: 1 } } })).plan()).body.from.status).toBe("archived");
    expect((await (await setup({ threads: { [OLD]: gone } })).plan()).body.from).toMatchObject({
      status: "deleted", providerId: null,
    });
    expect(await (await setup({ threads: { [NEW]: { archivedAt: 1 } } })).plan()).toMatchObject({ exitCode: 11 });
    expect(await (await setup({ threads: { [NEW]: gone } })).plan()).toMatchObject({ exitCode: 12 });
    expect(await (await setup({ threads: { [OLD]: new TypeError("fetch failed") } })).plan()).toMatchObject({ exitCode: 14 });
    const { run } = await setup();
    expect(await run("demo:memory", "thr_none", "--dry-run")).toMatchObject({ exitCode: 13 });
    expect(await run("demo:nobody", NEW, "--dry-run")).toMatchObject({ exitCode: 10 });
    expect(await run("demo:memory", OLD, "--dry-run")).toMatchObject({
      exitCode: 0, body: { changed: false, revision: 4, nextRevision: 4, copies: [] },
    });
  });
});
