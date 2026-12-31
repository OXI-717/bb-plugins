import { describe, expect, it } from "vitest";
import { spawnRejection } from "./spawn-rejection";
const http = (status = 400, code = "invalid_request", details?: unknown) =>
  Object.assign(Error("Rejected"), {
    name: "BbHttpError",
    status,
    code,
    body: { code, message: "Rejected", ...(details === undefined ? {} : { details }) },
  });
describe("authoritative BB validation rejection", () => {
  it.each([
    [400, "invalid_request"],
    [400, "parent_thread_invalid"],
    [400, "model_required"],
    [404, "project_not_found"],
    [404, "attachment_not_found"],
    [404, "project_unavailable"],
    [404, "host_not_found"],
    [404, "host_unavailable"],
    [409, "invalid_request"],
    [409, "provider_disabled"],
    [409, "provider_unavailable"],
    [409, "no_provider_available"],
    [409, "workspace_busy"],
    [409, "environment_held"],
    [409, "environment_not_ready"],
    [409, "environment_provider_rejected"],
    [409, "machine_provider_rejected"],
    [409, "machine_removing"],
    [409, "machine_maintenance"],
    [422, "validation_error"],
    [422, "plugin_mention_resolve_failed"],
  ])("accepts confirmed HTTP%s/%s", (status, code) => {
    expect(spawnRejection(http(status, code))).toBe("other");
  });
  it.each([
    [408, "invalid_request"],
    [409, "conflict"],
    [409, "parent_thread_invalid"],
    [429, "invalid_request"],
    [500, "invalid_request"],
    [502, "host_unavailable"],
    [503, "model_catalog_unavailable"],
    [503, "workspace_busy"],
    [504, "invalid_request"],
  ])("preserves uncertain HTTP%s/%s", (status, code) => {
    expect(spawnRejection(http(status, code))).toBeNull();
  });
  it("names a thread tree that is too deep and no other reason", () => {
    const parent = (reason: string) =>
      http(400, "parent_thread_invalid", { reason, subject: "parent" });
    expect(spawnRejection(parent("too_deep"))).toBe("threadTreeTooDeep");
    expect(spawnRejection(parent("archived"))).toBe("other");
    expect(
      spawnRejection(http(400, "invalid_request", { reason: "too_deep" })),
    ).toBe("other");
  });
  it("does not infer a rejection from error text or nested causes", () => {
    expect(spawnRejection(Error("HTTP 400 invalid_request"))).toBeNull();
    expect(
      spawnRejection(Object.assign(Error("lost reply"), { cause: http() })),
    ).toBeNull();
    expect(spawnRejection({ ...http() })).toBeNull();
    expect(
      spawnRejection(Object.assign(http(), { name: "ProviderError" })),
    ).toBeNull();
    expect(
      spawnRejection(Object.assign(http(), { body: { code: "different" } })),
    ).toBeNull();
  });
});
