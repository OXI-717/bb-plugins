import { afterEach, expect, it, vi } from "vitest";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
installTestPluginRuntime();
const { classifyThreadHealth, createBoundaryStore } = await import(
  "./threadHealth.js"
);

const stopped = {
  type: "system/thread/interrupted",
  data: { reason: "manual-stop" },
};
afterEach(() => vi.useRealTimers());

it("accepts only a current explicit manual stop or error", () => {
  expect(classifyThreadHealth("error", "idle")).toBe("error");
  expect(classifyThreadHealth("idle", "error")).toBe("error");
  expect(classifyThreadHealth("idle", "idle", stopped)).toBe("manual-stop");
  for (const runtime of [
    "active",
    "starting",
    "stopping",
    "pending",
    "provisioning",
    "waiting-for-host",
  ]) {
    expect(classifyThreadHealth("idle", runtime, stopped)).toBeNull();
  }
  expect(classifyThreadHealth("active", "idle", stopped)).toBeNull();
  for (const boundary of [
    undefined,
    { type: "turn/started", data: {} },
    { ...stopped, data: null },
    { ...stopped, data: { reason: "host-removed" } },
  ])
    expect(classifyThreadHealth("idle", "idle", boundary)).toBeNull();
});

it("limits concurrency, coalesces observers and drops obsolete results", async () => {
  const finishes: Array<() => void> = [];
  const read = vi.fn(
    () =>
      new Promise<typeof stopped>((resolve) =>
        finishes.push(() => resolve(stopped)),
      ),
  );
  const store = createBoundaryStore(read);
  const releases = Array.from({ length: 8 }, (_, i) =>
    store.subscribe(String(i), String(i), vi.fn()),
  );
  const observer = vi.fn();
  const release = store.subscribe("1", "1", observer);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
  releases[0]();
  releases[7]();
  finishes.splice(0).forEach((finish) => finish());
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(7));
  expect(store.stopped("0")).toBe(false);
  expect(store.stopped("1")).toBe(true);
  expect(observer).toHaveBeenCalledTimes(1);
  releases.slice(1, 7).forEach((dispose) => dispose());
  release();
  finishes.splice(0).forEach((finish) => finish());
});

it("retains a known stop on collapse and never reads a descendant just to calculate rollup", async () => {
  const read = vi.fn(async () => stopped);
  const store = createBoundaryStore(read);
  const close = store.subscribe("child:v1", "child", vi.fn());
  await vi.waitFor(() => expect(store.stopped("child:v1")).toBe(true));
  close();
  const observe = store.subscribe("child:v1", "child", vi.fn(), false);
  const newTurn = store.subscribe("child:v2", "child", vi.fn(), false);
  await Promise.resolve();
  expect(store.stopped("child:v1")).toBe(true);
  expect(store.stopped("child:v2")).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
  observe();
  newTurn();
});

it("retries transient failures at most three times for one snapshot", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => {
    throw Error("offline");
  });
  const store = createBoundaryStore(read);
  const release = store.subscribe("t:v1", "t", vi.fn());
  await vi.advanceTimersByTimeAsync(120_000);
  expect(read).toHaveBeenCalledTimes(3);
  expect(store.stopped("t:v1")).toBe(false);
  release();
});
