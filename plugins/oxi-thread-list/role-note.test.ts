import { readdirSync, readFileSync } from "node:fs";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  ROLE_NOTE_MAX_CHARS,
  ROLE_NOTE_PROVIDER_ID,
  ROLE_NOTE_SETTING_MAX_CHARS,
  roleNote,
} from "./role-note.js";
import { roleAddressSchema } from "./role-addresses.js";
import plugin, { PLUGIN_SKILLS } from "./server.js";
import { defaultPreferences } from "./shared/preferences.js";
import { ASSIGNED_THREAD_ROLES } from "./shared/thread-roles.js";

const RECOVERY = "Rules: `demo-role card`. Track: `demo-track show`. Run them on the BB server.";
const THREAD = "thr_demo1";

function setup(settings: Record<string, string> = {}) {
  const host = createFakePluginHost({
    pluginId: "thread-list",
    agentSkillIds: PLUGIN_SKILLS,
    settings,
    sdk: {
      plugins: { callRpc: async () => ({ preferences: defaultPreferences() }) },
      system: { uiPreferences: { list: async () => ({ preferences: {} }) } },
      threads: {
        get: async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          status: "idle",
          archivedAt: null,
          deletedAt: null,
          providerId: ROLE_NOTE_PROVIDER_ID,
        }),
      },
    } as never,
  });
  onTestFinished(() => host.harness.lifecycle.dispose());
  return host;
}

type Host = ReturnType<typeof setup>;
const resolve = (host: Host, threadId = THREAD, providerId = ROLE_NOTE_PROVIDER_ID) =>
  host.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: threadId },
      provider: { id: providerId },
    }),
  );
const setRole = (host: Host, threadId: string, role: string) =>
  host.harness.behavior.callRpc("setRole", { threadId, role });
const cli = (host: Host, ...argv: string[]) => host.harness.behavior.runCli(argv);

describe("role reminder", () => {
  it("reaches a role thread on the server provider and follows its role", async () => {
    const host = setup({ roleRecoveryNote: RECOVERY });
    await plugin(host.bb);
    expect((await resolve(host)).instructions).toBeNull();

    await setRole(host, THREAD, "orchestrator");
    expect((await resolve(host)).instructions).toBe(
      roleNote("orchestrator", undefined, RECOVERY),
    );
    expect((await resolve(host, "thr_other")).instructions).toBeNull();

    await setRole(host, THREAD, "conductor");
    expect((await resolve(host)).instructions).toContain("Conductor");

    await setRole(host, THREAD, "none");
    expect((await resolve(host)).instructions).toBeNull();
  });

  it("gives every other provider what it gets without the reminder", async () => {
    const host = setup({ roleRecoveryNote: RECOVERY });
    await plugin(host.bb);
    await setRole(host, THREAD, "orchestrator");
    await cli(host, "role", "address", "set", "demo:memory", THREAD);

    const plain = createFakePluginHost({
      pluginId: "thread-list",
      agentSkillIds: PLUGIN_SKILLS,
    });
    onTestFinished(() => plain.harness.lifecycle.dispose());
    for (const provider of ["codex", "claude-code", "pi", "acp-demo", "bb-harness-2"]) {
      expect(await resolve(host, THREAD, provider)).toEqual(
        await plain.harness.behavior.resolveAgentConfiguration(
          makePluginAgentConfigurationContext({
            thread: { id: THREAD },
            provider: { id: provider },
          }),
        ),
      );
    }
  });

  it("names the address while the thread holds it", async () => {
    const host = setup();
    await plugin(host.bb);
    await setRole(host, THREAD, "orchestrator");
    await setRole(host, "thr_demo2", "orchestrator");
    await cli(host, "role", "address", "set", "demo:memory", THREAD);
    expect((await resolve(host)).instructions).toContain("(demo:memory)");

    await cli(host, "role", "address", "set", "demo:memory", "thr_demo2", "--expected-revision", "1");
    expect((await resolve(host)).instructions).not.toContain("demo:memory");
    expect((await resolve(host, "thr_demo2")).instructions).toContain("(demo:memory)");

    await cli(host, "role", "address", "unset", "demo:memory");
    expect((await resolve(host, "thr_demo2")).instructions).not.toContain("demo:memory");
  });

  it("knows stored roles and addresses after a restart and repeats the same text", async () => {
    const host = setup({ roleRecoveryNote: RECOVERY });
    await plugin(host.bb);
    await setRole(host, THREAD, "orchestrator");
    await cli(host, "role", "address", "set", "demo:memory", THREAD);
    const before = await resolve(host);
    await setRole(host, "thr_other", "conductor");
    expect(await resolve(host)).toEqual(before);

    const next = await host.harness.lifecycle.reload(plugin);
    expect(await resolve(next as Host)).toEqual(before);
    expect(before.instructions).toBe(roleNote("orchestrator", "demo:memory", RECOVERY));
  });

  it("uses a changed recovery text without a reload", async () => {
    const host = setup();
    await plugin(host.bb);
    await setRole(host, THREAD, "orchestrator");
    expect((await resolve(host)).instructions).toBe(roleNote("orchestrator", undefined, ""));
    await host.harness.behavior.setSettings({ roleRecoveryNote: RECOVERY });
    expect((await resolve(host)).instructions).toContain(RECOVERY);
  });

  it("starts with damaged addresses and still names the role", async () => {
    const host = setup();
    await host.bb.storage.kv.set("orchestrators:v1", [THREAD]);
    await host.bb.storage.kv.set("role-addresses:v1", "damaged");
    await plugin(host.bb);
    expect((await resolve(host)).instructions).toBe(roleNote("orchestrator", undefined, ""));
  });

  it("stays within its size with the longest address and recovery text", () => {
    const address = `${"a".repeat(64)}:${"b".repeat(64)}`;
    expect(roleAddressSchema.safeParse(address).success).toBe(true);
    expect(roleAddressSchema.safeParse(`${address}b`).success).toBe(false);
    for (const role of ASSIGNED_THREAD_ROLES) {
      expect(
        roleNote(role, address, "x".repeat(ROLE_NOTE_SETTING_MAX_CHARS)).length,
      ).toBeLessThanOrEqual(ROLE_NOTE_MAX_CHARS);
    }
  });

  it("keeps every skill the plugin ships", async () => {
    const root = new URL("./skills/", import.meta.url);
    const shipped = readdirSync(root).map(
      (dir) => /^name: (.+)$/m.exec(readFileSync(new URL(`${dir}/SKILL.md`, root), "utf8"))![1],
    );
    expect([...PLUGIN_SKILLS].sort()).toEqual(shipped.sort());
    const host = setup();
    await plugin(host.bb);
    await setRole(host, THREAD, "orchestrator");
    expect((await resolve(host)).skills).toEqual(PLUGIN_SKILLS);
  });
});
