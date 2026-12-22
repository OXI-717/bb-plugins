import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";

const parent = makeThreadResponse({ id: "thread_catalog", projectId: "proj_catalog", title: "Automation discussions", archivedAt: null, deletedAt: null });
const request = {
  projectId: "proj_catalog", providerId: "test-provider", model: "test-model", reasoningLevel: "low",
  permissionMode: "auto", executionInputSources: {}, environment: { type: "project-default" },
  input: [{ type: "text", text: "Check the daily report", mentions: [] }],
};
const httpError = (status: number, message: string) =>
  Object.assign(new Error(`HTTP ${status}: ${message}`), { name: "BbHttpError", status });

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "catalog-parent-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

function load(options: { setting?: string; get?: () => Promise<unknown> } = {}) {
  const host = createFakePluginHost({
    pluginId: "automation-catalog", dataDir,
    settings: { parentThreadId: options.setting ?? parent.id },
    sdk: { threads: { get: options.get ?? (async () => parent), spawn: async () => ({ id: "thread_setup" }) } },
  });
  plugin(host.bb);
  return host;
}

describe("catalog parent status", () => {
  it("reports a live parent with the status alone", async () => {
    const { harness } = load();
    try {
      expect(await harness.behavior.callRpc("catalog_parent_status", null)).toEqual({ status: "ok" });
    } finally { await harness.lifecycle.dispose(); }
  });

  it.each([
    { name: "no thread configured", setting: "", status: "missing", message: /Укажите родительский тред каталога/ },
    { name: "a blank setting", setting: "   ", status: "missing", message: /Укажите родительский тред каталога/ },
    { name: "a thread BB does not know", get: async () => { throw httpError(404, "Thread not found"); }, status: "missing", message: /Родительский тред каталога не найден/ },
    { name: "a deleted thread", get: async () => ({ ...parent, deletedAt: 5 }), status: "missing", message: /Родительский тред каталога не найден/ },
    { name: "an archived thread", get: async () => ({ ...parent, archivedAt: 5 }), status: "archived", message: /Родительский тред каталога архивирован/ },
    { name: "a failed lookup", get: async () => { throw httpError(500, "Internal error"); }, status: "unavailable", message: /HTTP 500/ },
    { name: "a lookup without an HTTP status", get: async () => { throw new Error("socket closed"); }, status: "unavailable", message: /socket closed/ },
  ])("classifies $name as $status and still refuses to start a discussion", async ({ setting, get, status, message }) => {
    const { harness } = load({ setting, get });
    try {
      // toEqual keeps the answer to the status: no thread id or title leaves the server.
      expect(await harness.behavior.callRpc("catalog_parent_status", null)).toEqual({ status });
      await expect(harness.behavior.callRpc("catalog_compose_context", {})).rejects.toThrow(message);
      await expect(harness.behavior.callRpc("catalog_compose", { request, title: "Check", parentThreadId: parent.id })).rejects.toThrow(message);
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
    } finally { await harness.lifecycle.dispose(); }
  });

  it("does not look a thread up when none is configured", async () => {
    const { harness } = load({ setting: "" });
    try {
      await harness.behavior.callRpc("catalog_parent_status", null);
      expect(harness.sdk.callsTo("threads.get")).toHaveLength(0);
    } finally { await harness.lifecycle.dispose(); }
  });

  it("tells open panels to re-check after the setting changes", async () => {
    const { harness } = load();
    try {
      await harness.behavior.setSettings({ parentThreadId: "thread_replacement" });
      expect(harness.inspection.realtimeSignals).toContainEqual({ channel: "automation-catalog", payload: { parent: true } });
    } finally { await harness.lifecycle.dispose(); }
  });

  it.each(["thread.archived", "thread.unarchived", "thread.deleted"] as const)(
    "tells open panels to re-check on %s of the parent only", async event => {
      const { harness } = load();
      try {
        await harness.behavior.emitThreadEvent(event, { thread: makeThreadResponse({ id: "thread_other" }) });
        expect(harness.inspection.realtimeSignals).toEqual([]);
        const { errors } = await harness.behavior.emitThreadEvent(event, { thread: parent });
        expect(errors).toEqual([]);
        expect(harness.inspection.realtimeSignals).toEqual([{ channel: "automation-catalog", payload: { parent: true } }]);
      } finally { await harness.lifecycle.dispose(); }
    });
});
