import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexResetMonitor } from "./codex-reset-monitor.js";

const now = Date.parse("2030-01-02T03:04:05.000Z");
const interval = 8 * 60_000;
const limit = 64 * 1024;
const statusUrl = "https://codex-resets.com/api/v1/status";

function payload(generatedAt = now) {
  return {
    meta: { api_version: "v1", generated_at: new Date(generatedAt).toISOString() },
    data: {
      latest_reset: {
        id: "9007199254740993123", reset_type: "regular", announced_at: "2030-01-02T04:00:00+01:00",
        source: { type: "observed", url: "https://example.invalid/evidence" }, text: "Untrusted detail",
      },
      scheduled_reset: {
        id: "observed-test-2", reset_type: "banked", status: "scheduled", announced_at: "2030-01-02T03:01:00Z",
        scheduled_for: "2030-01-02T03:02:00Z", source: { type: "x_post", author: "thsottiaux", url: "https://example.invalid/announcement" },
        text: "Untrusted announcement",
      },
      active_watch: { text: "Do not project this" },
      stats: {},
    },
  };
}

function monitor(enabled: boolean, send: typeof fetch, clock = () => now) {
  const controller = new AbortController();
  const monitor = new CodexResetMonitor(enabled, send, clock);
  const stopped = monitor.start(controller.signal);
  stops.push(async () => { controller.abort(); await stopped; });
  return { monitor, controller, stopped };
}

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  vi.useRealTimers();
});

describe("public Codex reset monitor", () => {
  it("does not fetch while disabled or because snapshots are read", async () => {
    vi.useFakeTimers();
    const send = vi.fn<typeof fetch>();
    const disabled = monitor(false, send).monitor;
    expect(disabled.snapshot()).toEqual({ source: "codex-resets.com", state: "disabled" });
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(send).not.toHaveBeenCalled();
  });

  it("polls one fixed URL with no credentials, redirects or inherited headers and projects only typed fields", async () => {
    vi.useFakeTimers();
    const send = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(payload()));
    const enabled = monitor(true, send).monitor;
    expect(enabled.snapshot().state).toBe("unknown");
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledExactlyOnceWith(statusUrl, {
      method: "GET", headers: { accept: "application/json" }, credentials: "omit", redirect: "error",
      cache: "no-store", signal: expect.any(AbortSignal),
    });
    expect(enabled.snapshot()).toEqual({ source: "codex-resets.com", state: "fresh", data: {
      generatedAt: "2030-01-02T03:04:05.000Z", checkedAt: "2030-01-02T03:04:05.000Z",
      latestReset: { id: "9007199254740993123", resetType: "regular", announcedAt: "2030-01-02T03:00:00.000Z", source: "observed" },
      scheduledReset: { id: "observed-test-2", resetType: "banked", announcedAt: "2030-01-02T03:01:00.000Z", scheduledFor: "2030-01-02T03:02:00.000Z", source: "x_post" },
    } });
    enabled.snapshot();
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not treat a passed scheduled time as evidence of completion", async () => {
    const input = payload();
    const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ...input, data: { ...input.data, latest_reset: null } }));
    const enabled = monitor(true, send).monitor;
    await vi.waitFor(() => expect(enabled.snapshot()).toMatchObject({ state: "fresh", data: { latestReset: null, scheduledReset: { id: "observed-test-2" } } }));
  });

  it("ages cached evidence, retains it separately on failure, and recovers when the source returns", async () => {
    vi.useFakeTimers();
    let clock = now;
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(payload()))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementation(async () => Response.json(payload(clock)));
    const enabled = monitor(true, send, () => clock).monitor;
    await vi.advanceTimersByTimeAsync(0);
    const fresh = enabled.snapshot();
    expect(fresh.state).toBe("fresh");
    if (fresh.state !== "fresh") throw Error("No test observation");
    clock += 2 * interval;
    expect(enabled.snapshot()).toEqual({ source: "codex-resets.com", state: "stale", lastKnown: fresh.data });
    clock = now + interval;
    await vi.advanceTimersByTimeAsync(interval);
    expect(enabled.snapshot()).toEqual({ source: "codex-resets.com", state: "stale", lastKnown: fresh.data });
    clock += interval;
    await vi.advanceTimersByTimeAsync(interval);
    expect(enabled.snapshot()).toMatchObject({ state: "fresh" });
  });

  it.each([
    ["wrong API version", (value: ReturnType<typeof payload>) => { value.meta.api_version = "v2"; }],
    ["invalid calendar date", (value: ReturnType<typeof payload>) => { value.data.latest_reset.announced_at = "2030-02-31T12:00:00Z"; }],
    ["local date", (value: ReturnType<typeof payload>) => { value.data.latest_reset.announced_at = "2030-01-02T02:00:00"; }],
    ["unknown kind", (value: ReturnType<typeof payload>) => { value.data.latest_reset.reset_type = "unknown"; }],
    ["unknown source", (value: ReturnType<typeof payload>) => { value.data.latest_reset.source.type = "other"; }],
    ["wrong announcement status", (value: ReturnType<typeof payload>) => { value.data.scheduled_reset.status = "executed"; }],
    ["oversized id", (value: ReturnType<typeof payload>) => { value.data.latest_reset.id = "a".repeat(65); }],
    ["URL as an id", (value: ReturnType<typeof payload>) => { value.data.latest_reset.id = "https://example.invalid"; }],
    ["numeric id", (value: ReturnType<typeof payload>) => { Object.assign(value.data.latest_reset, { id: 123 }); }],
    ["missing scheduled slot", (value: ReturnType<typeof payload>) => { Reflect.deleteProperty(value.data, "scheduled_reset"); }],
    ["expired source snapshot", (value: ReturnType<typeof payload>) => {
      value.meta.generated_at = new Date(now - 2 * interval).toISOString();
      value.data.latest_reset.announced_at = "2030-01-02T00:00:00Z";
      value.data.scheduled_reset.announced_at = "2030-01-02T00:01:00Z";
    }],
    ["future source snapshot", (value: ReturnType<typeof payload>) => { value.meta.generated_at = new Date(now + 2 * interval).toISOString(); }],
    ["future announcement", (value: ReturnType<typeof payload>) => { value.data.latest_reset.announced_at = new Date(now + 1).toISOString(); }],
  ] as const)("keeps %s unknown", async (_label, damage) => {
    const input = payload();
    damage(input);
    expect(await finish(Response.json(input))).toEqual({ source: "codex-resets.com", state: "unknown" });
  });

  async function finish(response: Response) {
    vi.useFakeTimers();
    const enabled = monitor(true, vi.fn<typeof fetch>().mockResolvedValue(response)).monitor;
    await vi.advanceTimersByTimeAsync(0);
    return enabled.snapshot();
  }

  it("refuses a redirect, non-JSON, malformed JSON, and invalid UTF-8", async () => {
    const json = { headers: { "content-type": "application/json" } };
    const invalidUtf8 = Buffer.from(JSON.stringify(payload()).replace("Untrusted detail", "�"));
    invalidUtf8[invalidUtf8.indexOf(Buffer.from("�"))] = 0xff;
    for (const response of [Response.redirect("https://example.invalid/"), new Response(JSON.stringify(payload())), new Response("{", json), new Response(invalidUtf8, json)]) {
      expect((await finish(response)).state).toBe("unknown");
    }
  });

  it("limits streamed bytes even if content-length lies and stops reading", async () => {
    const body = JSON.stringify(payload());
    const cancel = vi.fn();
    const chunks = [Buffer.from(body), Buffer.alloc(limit - Buffer.byteLength(body) + 1, 0x20)];
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      }, cancel,
    }, { highWaterMark: 0 });
    expect((await finish(new Response(stream, { headers: { "content-type": "application/json", "content-length": "1" } }))).state).toBe("unknown");
    expect(cancel).toHaveBeenCalledTimes(1);
    const exact = body.padEnd(limit, " ");
    expect((await finish(new Response(exact, { headers: { "content-type": "application/json" } }))).state).toBe("fresh");
    expect((await finish(new Response(body, { headers: { "content-type": "application/json", "content-length": String(limit + 1) } }))).state).toBe("unknown");
  });

  it("aborts a slow body and stops the polling loop on disposal", async () => {
    vi.useFakeTimers();
    const send = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
      },
    }), { headers: { "content-type": "application/json" } }));
    const { monitor: enabled, controller, stopped } = monitor(true, send);
    await enabled.start(controller.signal);
    expect(send).toHaveBeenCalledTimes(1);
    const signal = send.mock.calls[0]?.[1]?.signal;
    await vi.advanceTimersByTimeAsync(3_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(enabled.snapshot().state).toBe("unknown");
    await vi.advanceTimersByTimeAsync(interval - 4_000);
    expect(send).toHaveBeenCalledTimes(2);
    controller.abort();
    await stopped;
    expect(send.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(interval);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
