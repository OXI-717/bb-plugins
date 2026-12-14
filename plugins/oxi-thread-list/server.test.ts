import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin, { migrateFromUiPreferences } from "./server.js";
import { defaultPreferences } from "./shared/preferences.js";

const PLUGIN_ID = "thread-list";

function setup(
  options: {
    uiPreferences?: Record<string, { revision: number; value: unknown }>;
    uiPreferencesFail?: boolean;
  } = {},
) {
  return createFakePluginHost({
    pluginId: PLUGIN_ID,
    sdk: {
      plugins: { callRpc: async () => ({ preferences: defaultPreferences() }) },
      system: {
        uiPreferences: {
          list: async () => {
            if (options.uiPreferencesFail) throw new Error("offline");
            return { preferences: options.uiPreferences ?? {} };
          },
        },
      },
    },
  });
}

describe("thread-list preferences rpc", () => {
  it("lists defaults on a fresh install and round-trips a valid write", async () => {
    const { bb, harness } = setup();
    await plugin(bb);
    await expect(
      harness.behavior.callRpc("listPreferences", null),
    ).resolves.toEqual({
      preferences: defaultPreferences(),
    });
    await expect(
      harness.behavior.callRpc("listPreferences", null),
    ).resolves.toMatchObject({
      preferences: { showProviderIcons: true },
    });
    await harness.behavior.callRpc("setPreference", {
      key: "showProviderIcons",
      value: false,
    });
    await migrateFromUiPreferences(bb);
    await expect(
      harness.behavior.callRpc("listPreferences", null),
    ).resolves.toMatchObject({
      preferences: { showProviderIcons: false },
    });

    await expect(
      harness.behavior.callRpc("setPreference", {
        key: "organizationMode",
        value: "machine",
        origin: "window-a",
      }),
    ).resolves.toEqual({ key: "organizationMode", value: "machine" });
    await expect(
      bb.storage.kv.get("preference:organizationMode"),
    ).resolves.toBe("machine");
    const listed = (await harness.behavior.callRpc(
      "listPreferences",
      null,
    )) as {
      preferences: { organizationMode: string };
    };
    expect(listed.preferences.organizationMode).toBe("machine");
    expect(harness.realtimeSignals).toEqual([
      {
        channel: "preferences",
        payload: { key: "showProviderIcons", value: false, origin: null },
      },
      {
        channel: "preferences",
        payload: {
          key: "organizationMode",
          value: "machine",
          origin: "window-a",
        },
      },
    ]);
  });

  it("rejects a value that fails the preference's schema and leaves storage alone", async () => {
    const { bb, harness } = setup();
    await plugin(bb);
    await expect(
      harness.behavior.callRpc("setPreference", {
        key: "organizationMode",
        value: "sideways",
      }),
    ).rejects.toThrow(/Invalid value for organizationMode/);
    await expect(
      bb.storage.kv.get("preference:organizationMode"),
    ).resolves.toBeUndefined();
    await expect(
      harness.behavior.callRpc("setPreference", {
        key: "hiddenGroups",
        value: ["project:a", "bogus"],
      }),
    ).rejects.toThrow(/Invalid value for hiddenGroups/);
    await expect(
      harness.behavior.callRpc("setPreference", {
        key: "showProviderIcons",
        value: "false",
      }),
    ).rejects.toThrow(/Invalid value for showProviderIcons/);
  });

  it("dedupes hidden groups and resets to the default", async () => {
    const { bb, harness } = setup();
    await plugin(bb);
    await expect(
      harness.behavior.callRpc("setPreference", {
        key: "hiddenGroups",
        value: ["threads", "project:a", "project:a", "machine:m"],
      }),
    ).resolves.toEqual({
      key: "hiddenGroups",
      value: ["threads", "project:a", "machine:m"],
    });
    await expect(
      harness.behavior.callRpc("resetPreference", { key: "hiddenGroups" }),
    ).resolves.toEqual({ key: "hiddenGroups", value: [] });
    await expect(
      bb.storage.kv.get("preference:hiddenGroups"),
    ).resolves.toBeUndefined();
  });

  it("defaults row actions to archive, migrates bare ids, dedupes them, and rejects malformed or too many keys", async () => {
    const { bb, harness } = setup();
    await plugin(bb);
    const listed = (await harness.behavior.callRpc(
      "listPreferences",
      null,
    )) as {
      preferences: { rowActions: string[] };
    };
    expect(listed.preferences.rowActions).toEqual(["bb--core/archive"]);
    await expect(
      harness.behavior.callRpc("setPreference", {
        key: "rowActions",
        value: ["pin", "core/archive", "bb--core/pin"],
      }),
    ).resolves.toEqual({
      key: "rowActions",
      value: ["bb--core/pin", "bb--core/archive"],
    });
    await expect(
      harness.behavior.callRpc("setPreference", {
        key: "rowActions",
        value: ["move", "push-notifications/level"],
      }),
    ).resolves.toEqual({
      key: "rowActions",
      value: ["thread-list/move", "push-notifications/level"],
    });
    await expect(
      harness.behavior.callRpc("setPreference", {
        key: "rowActions",
        value: ["archive", "delete"],
      }),
    ).rejects.toThrow(/Invalid value for rowActions/);
    await expect(
      harness.behavior.callRpc("setPreference", {
        key: "rowActions",
        value: ["archive", "pin", "read", "rename"],
      }),
    ).rejects.toThrow(/at most 3 row actions/);
  });

  it("migrates stored bare ids and core/<id> keys and drops unknown ones instead of resetting the rest", async () => {
    const { bb, harness } = setup();
    await bb.storage.kv.set("preference:rowActions", [
      "pin",
      "futureAction",
      "move",
      "core/rename",
    ]);
    await plugin(bb);
    const listed = (await harness.behavior.callRpc(
      "listPreferences",
      null,
    )) as {
      preferences: { rowActions: string[] };
    };
    expect(listed.preferences.rowActions).toEqual([
      "bb--core/pin",
      "thread-list/move",
      "bb--core/rename",
    ]);
  });

  it("falls back to the default when a stored value no longer parses", async () => {
    const { bb, harness } = setup();
    await bb.storage.kv.set("preference:chronologicalSort", "by-vibes");
    await plugin(bb);
    const listed = (await harness.behavior.callRpc(
      "listPreferences",
      null,
    )) as {
      preferences: { chronologicalSort: string };
    };
    expect(listed.preferences.chronologicalSort).toBe("updated");
  });
});

describe("migration from bb's sidebar preferences", () => {
  it("copies non-default values once and never overwrites a value the plugin already has", async () => {
    const { bb } = setup({
      uiPreferences: {
        "sidebar.organizationMode": { revision: 3, value: "machine" },
        "sidebar.sectionOrder": { revision: 1, value: ["proj_a"] },
        "sidebar.chronologicalSort": { revision: 0, value: "updated" },
        "sidebar.hiddenGroups": { revision: 2, value: ["not-a-group"] },
      },
    });
    await bb.storage.kv.set("preference:sectionOrder", ["proj_mine"]);
    const first = await migrateFromUiPreferences(bb);
    expect(first.migrated).toEqual(["organizationMode"]);
    await expect(
      bb.storage.kv.get("preference:organizationMode"),
    ).resolves.toBe("machine");
    await expect(bb.storage.kv.get("preference:sectionOrder")).resolves.toEqual(
      ["proj_mine"],
    );
    await expect(
      bb.storage.kv.get("preference:chronologicalSort"),
    ).resolves.toBeUndefined();
    await expect(
      bb.storage.kv.get("preference:hiddenGroups"),
    ).resolves.toBeUndefined();

    await bb.storage.kv.delete("preference:organizationMode");
    const second = await migrateFromUiPreferences(bb);
    expect(second.migrated).toEqual([]);
    await expect(
      bb.storage.kv.get("preference:organizationMode"),
    ).resolves.toBeUndefined();
  });

  it("skips the migration without marking it done when bb cannot be read", async () => {
    const { bb } = setup({ uiPreferencesFail: true });
    expect((await migrateFromUiPreferences(bb)).migrated).toEqual([]);
    await expect(
      bb.storage.kv.get("migration:ui-preferences:v1"),
    ).resolves.toBeUndefined();
  });
});

describe("bb thread-list prefs", () => {
  it("names the CLI after the plugin id", async () => {
    const builtIn = setup();
    await plugin(builtIn.bb);
    expect(builtIn.harness.inspection.registrations.cli?.name).toBe(
      "thread-list",
    );

    const copy = createFakePluginHost({ pluginId: "my-sidebar", sdk: {
      plugins: { callRpc: async () => ({ preferences: defaultPreferences() }) },
    } });
    await plugin(copy.bb);
    expect(copy.harness.inspection.registrations.cli?.name).toBe("my-sidebar");
  });

  it("lists, gets, sets, and resets through the CLI", async () => {
    const { bb, harness } = setup();
    await plugin(bb);

    const listed = await harness.behavior.runCli(["prefs", "list", "--json"]);
    expect(listed.exitCode).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual(defaultPreferences());

    const set = await harness.behavior.runCli([
      "prefs",
      "set",
      "manualSectionOrder",
      '["threads","pinned","sections"]',
    ]);
    expect(set.exitCode).toBe(0);
    expect(set.stdout).toBe(
      'manualSectionOrder = ["threads","pinned","sections"]',
    );

    const bare = await harness.behavior.runCli([
      "prefs",
      "set",
      "organizationMode",
      "project",
    ]);
    expect(bare.exitCode).toBe(0);

    const got = await harness.behavior.runCli([
      "prefs",
      "get",
      "organizationMode",
    ]);
    expect(got.stdout).toBe('"project"');

    const iconsOn = await harness.behavior.runCli([
      "prefs",
      "set",
      "showProviderIcons",
      "true",
    ]);
    expect(iconsOn.exitCode).toBe(0);
    expect(iconsOn.stdout).toBe("showProviderIcons = true");
    await expect(
      bb.storage.kv.get("preference:showProviderIcons"),
    ).resolves.toBe(true);
    const resetIcons = await harness.behavior.runCli([
      "prefs",
      "reset",
      "showProviderIcons",
      "--json",
    ]);
    expect(JSON.parse(resetIcons.stdout)).toEqual({
      key: "showProviderIcons",
      value: true,
    });

    const bad = await harness.behavior.runCli([
      "prefs",
      "set",
      "organizationMode",
      "nope",
    ]);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toMatch(/Invalid value for organizationMode/);

    const unknown = await harness.behavior.runCli(["prefs", "get", "colour"]);
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.stderr).toMatch(/Unknown preference: colour/);

    const reset = await harness.behavior.runCli([
      "prefs",
      "reset",
      "organizationMode",
      "--json",
    ]);
    expect(JSON.parse(reset.stdout)).toEqual({
      key: "organizationMode",
      value: "chronological",
    });
  });
});

it("validates lifecycle selection through CLI and RPC and broadcasts it", async () => {
  const { bb, harness } = setup();
  await plugin(bb);
  expect(
    (
      await harness.behavior.runCli([
        "prefs",
        "set",
        "threadLifecycles",
        '["archived"]',
      ])
    ).exitCode,
  ).toBe(0);
  await expect(
    bb.storage.kv.get("preference:threadLifecycles"),
  ).resolves.toEqual(["archived"]);
  for (const value of [[], ["archived", "archived"], ["deleted"]]) {
    await expect(
      harness.behavior.callRpc("setPreference", {
        key: "threadLifecycles",
        value,
      }),
    ).rejects.toThrow(/Invalid value/);
  }
  await expect(
    bb.storage.kv.get("preference:threadLifecycles"),
  ).resolves.toEqual(["archived"]);
  expect(harness.realtimeSignals).toContainEqual({
    channel: "preferences",
    payload: { key: "threadLifecycles", value: ["archived"], origin: null },
  });
});

describe("conductor threads", () => {
  it("lists nothing on a fresh install and persists set/unset idempotently in one KV key", async () => {
    const { bb, harness } = setup();
    await plugin(bb);
    await expect(
      harness.behavior.callRpc("listConductors", null),
    ).resolves.toEqual({ threadIds: [] });

    await expect(
      harness.behavior.callRpc("setConductor", {
        threadId: "thr_cond_2",
        conductor: true,
        origin: "window-a",
      }),
    ).resolves.toEqual({
      threadId: "thr_cond_2",
      conductor: true,
      threadIds: ["thr_cond_2"],
    });
    await harness.behavior.callRpc("setConductor", {
      threadId: "thr_cond_1",
      conductor: true,
    });
    await expect(
      harness.behavior.callRpc("setConductor", {
        threadId: "thr_cond_1",
        conductor: true,
      }),
    ).resolves.toEqual({
      threadId: "thr_cond_1",
      conductor: true,
      threadIds: ["thr_cond_1", "thr_cond_2"],
    });
    await expect(bb.storage.kv.get("conductors:v1")).resolves.toEqual([
      "thr_cond_1",
      "thr_cond_2",
    ]);

    await expect(
      harness.behavior.callRpc("setConductor", {
        threadId: "thr_cond_2",
        conductor: false,
      }),
    ).resolves.toEqual({
      threadId: "thr_cond_2",
      conductor: false,
      threadIds: ["thr_cond_1"],
    });
    await expect(
      harness.behavior.callRpc("setConductor", {
        threadId: "thr_regular_2",
        conductor: false,
      }),
    ).resolves.toEqual({
      threadId: "thr_regular_2",
      conductor: false,
      threadIds: ["thr_cond_1"],
    });
    await expect(
      harness.behavior.callRpc("listConductors", null),
    ).resolves.toEqual({ threadIds: ["thr_cond_1"] });

    // Every write broadcasts the full list with its origin, idempotent ones
    // included, so a window can recognise its own write among newer ones.
    expect(
      harness.realtimeSignals.filter((signal) => signal.channel === "conductors"),
    ).toEqual([
      {
        channel: "conductors",
        payload: { threadIds: ["thr_cond_2"], origin: "window-a" },
      },
      {
        channel: "conductors",
        payload: { threadIds: ["thr_cond_1", "thr_cond_2"], origin: null },
      },
      {
        channel: "conductors",
        payload: { threadIds: ["thr_cond_1", "thr_cond_2"], origin: null },
      },
      {
        channel: "conductors",
        payload: { threadIds: ["thr_cond_1"], origin: null },
      },
      {
        channel: "conductors",
        payload: { threadIds: ["thr_cond_1"], origin: null },
      },
    ]);
    // An idempotent write leaves storage untouched.
    await expect(bb.storage.kv.get("conductors:v1")).resolves.toEqual([
      "thr_cond_1",
    ]);
  });

  it("keeps every write when set and unset calls race", async () => {
    const { bb, harness } = setup();
    await plugin(bb);
    await harness.behavior.callRpc("setConductor", {
      threadId: "thr_cond_old",
      conductor: true,
    });
    const ids = Array.from({ length: 12 }, (_, index) => `thr_cond_${index}`);
    await Promise.all([
      ...ids.map((threadId) =>
        harness.behavior.callRpc("setConductor", { threadId, conductor: true }),
      ),
      harness.behavior.callRpc("setConductor", {
        threadId: "thr_cond_old",
        conductor: false,
      }),
    ]);
    const listed = (await harness.behavior.callRpc("listConductors", null)) as {
      threadIds: string[];
    };
    expect(listed.threadIds).toEqual([...ids].sort());
  });

  it("reads corrupt storage without failing and drops only the invalid ids", async () => {
    const corrupt = setup();
    await corrupt.bb.storage.kv.set("conductors:v1", { not: "a list" });
    await plugin(corrupt.bb);
    await expect(
      corrupt.harness.behavior.callRpc("listConductors", null),
    ).resolves.toEqual({ threadIds: [] });
    await expect(
      corrupt.harness.behavior.callRpc("setConductor", {
        threadId: "thr_cond_1",
        conductor: true,
      }),
    ).resolves.toMatchObject({ threadIds: ["thr_cond_1"] });

    const mixed = setup();
    await mixed.bb.storage.kv.set("conductors:v1", [
      "thr_cond_b",
      42,
      "",
      "has space",
      "thr_cond_a",
      "thr_cond_b",
    ]);
    await plugin(mixed.bb);
    await expect(
      mixed.harness.behavior.callRpc("listConductors", null),
    ).resolves.toEqual({ threadIds: ["thr_cond_a", "thr_cond_b"] });
  });

  it("rejects invalid thread ids and leaves storage alone", async () => {
    const { bb, harness } = setup();
    await plugin(bb);
    for (const threadId of ["", "thr bad", "thr\u0000bad", "x".repeat(257)]) {
      await expect(
        harness.behavior.callRpc("setConductor", { threadId, conductor: true }),
      ).rejects.toThrow();
    }
    await expect(bb.storage.kv.get("conductors:v1")).resolves.toBeUndefined();
    expect(
      harness.realtimeSignals.filter((signal) => signal.channel === "conductors"),
    ).toEqual([]);
  });

  it("lists, sets, and unsets through the CLI with the documented JSON shape", async () => {
    const { bb, harness } = setup();
    await plugin(bb);

    const empty = await harness.behavior.runCli(["conductor", "list", "--json"]);
    expect(empty.exitCode).toBe(0);
    expect(JSON.parse(empty.stdout)).toEqual({ threadIds: [] });
    const emptyText = await harness.behavior.runCli(["conductor", "list"]);
    expect(emptyText.stdout).toBe("No conductor threads are marked.");

    const set = await harness.behavior.runCli([
      "conductor",
      "set",
      "thr_cond_1",
      "--json",
    ]);
    expect(set.exitCode).toBe(0);
    expect(JSON.parse(set.stdout)).toEqual({
      threadId: "thr_cond_1",
      conductor: true,
      threadIds: ["thr_cond_1"],
    });
    const again = await harness.behavior.runCli([
      "conductor",
      "set",
      "thr_cond_1",
    ]);
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toBe("thr_cond_1 is a conductor thread.");
    await harness.behavior.runCli(["conductor", "set", "thr_cond_2"]);

    const listed = await harness.behavior.runCli(["conductor", "list", "--json"]);
    expect(JSON.parse(listed.stdout)).toEqual({
      threadIds: ["thr_cond_1", "thr_cond_2"],
    });
    const listedText = await harness.behavior.runCli(["conductor", "list"]);
    expect(listedText.stdout).toBe("thr_cond_1\nthr_cond_2");

    const unset = await harness.behavior.runCli([
      "conductor",
      "unset",
      "thr_cond_1",
      "--json",
    ]);
    expect(JSON.parse(unset.stdout)).toEqual({
      threadId: "thr_cond_1",
      conductor: false,
      threadIds: ["thr_cond_2"],
    });
    const unsetText = await harness.behavior.runCli([
      "conductor",
      "unset",
      "thr_cond_1",
    ]);
    expect(unsetText.stdout).toBe("thr_cond_1 is not a conductor thread.");
    expect(
      harness.realtimeSignals.filter((signal) => signal.channel === "conductors"),
    ).toEqual([
      { channel: "conductors", payload: { threadIds: ["thr_cond_1"], origin: null } },
      { channel: "conductors", payload: { threadIds: ["thr_cond_1"], origin: null } },
      {
        channel: "conductors",
        payload: { threadIds: ["thr_cond_1", "thr_cond_2"], origin: null },
      },
      { channel: "conductors", payload: { threadIds: ["thr_cond_2"], origin: null } },
      { channel: "conductors", payload: { threadIds: ["thr_cond_2"], origin: null } },
    ]);

    const bad = await harness.behavior.runCli([
      "conductor",
      "set",
      "thr bad",
      "--json",
    ]);
    expect(bad.exitCode).not.toBe(0);
    expect(JSON.parse(bad.stdout)).toMatchObject({
      ok: false,
      error: { code: "invalid_thread_id" },
    });
    await expect(bb.storage.kv.get("conductors:v1")).resolves.toEqual([
      "thr_cond_2",
    ]);
  });
});
