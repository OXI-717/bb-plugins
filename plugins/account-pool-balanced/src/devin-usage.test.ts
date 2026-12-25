import { describe, expect, it, vi } from "vitest";
import type { AccountQuota } from "./contracts.js";
import { createDevinAdapter } from "./devin-adapter.js";
import type { AdapterUsageContext } from "./provider-adapter.js";
import { EgressUnavailable } from "./account-egress.js";
import { GuardRequiredError, VpnRequiredError } from "./network-errors.js";
import { quotaFailure } from "./quota-failure.js";

const now = 1_900_000_000_000;
const day = [136, 1, 144, 130, 255, 137, 7];
const week = [144, 1, 128, 219, 163, 138, 7];
const plan = (...bytes: number[]) => [10, bytes.length + 2, 106, bytes.length, ...bytes];
const both = plan(112, 27, 120, 0, ...day, ...week);
const proto = { "content-type": "application/proto" };
const response = (bytes: number[]) => new Response(Uint8Array.from(bytes), { headers: proto });

function fixture(reply: () => Response = () => response(both)) {
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => reply());
  let quota = { observedAt: now - 1, limitWindows: [{ windowMinutes: 1440, utilization: 1, resetAt: now + 1 }], heldUntil: now + 1 } as AccountQuota;
  const freshSecret = vi.fn(async () => ({ kind: "api-key", apiKey: "synthetic" }));
  const context = {
    account: { id: "fixture" }, now: () => now, fetch, freshSecret,
    quotas: { get: () => quota, put: (next: AccountQuota) => { quota = next; } },
  } as unknown as AdapterUsageContext;
  return { fetch, freshSecret, quota: () => quota, refresh: () => createDevinAdapter().refreshUsage(context) };
}

type Fixture = ReturnType<typeof fixture>;

describe("Devin usage", () => {
  it("sends one unary request with the selected credential in metadata and Basic auth", async () => {
    const f = fixture();
    expect(await f.refresh()).toBe("observed");
    expect(f.fetch).toHaveBeenCalledOnce();
    const [input, init] = f.fetch.mock.calls[0]!;
    const request = new Request(input, init);
    expect(new URL(request.url).pathname).toBe("/exa.seat_management_pb.SeatManagementService/GetUserStatus");
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("error");
    expect(request.headers.get("authorization")).toBe("Basic synthetic");
    expect(request.headers.get("connect-protocol-version")).toBe("1");
    expect(request.headers.get("content-type")).toBe("application/proto");
    // Recorded from the official CLI 3000.11.234, without its opaque field 31.
    const field = (tag: number, value: string) => [tag, value.length, ...Buffer.from(value)];
    const metadata = [
      ...field(10, "chisel"), ...field(18, "3000.11.234"), ...field(26, "synthetic"), ...field(34, "en"),
      ...field(42, "linux"), ...field(58, "3000.11.234"), ...field(98, "chisel"),
    ];
    expect([...new Uint8Array(await request.arrayBuffer())]).toEqual([10, metadata.length, ...metadata]);
    expect(f.quota()).toMatchObject({ observedAt: now, heldUntil: now + 1, limitWindows: [
      { slot: "primary", utilization: 0.73, windowMinutes: 1440, resetAt: now + 3600000, observedAt: now },
      { slot: "secondary", utilization: 1, windowMinutes: 10080, resetAt: now + 604800000, observedAt: now },
    ] });
  });

  it.each([
    [plan(112, 0, ...day), 1440, 1],
    [plan(...week, 120, 100, 112, 73), 10080, 0],
    [plan(112, 101, ...day, 120, 0, 144, 1, 0), 1440, 0],
    [plan(112, 2, 136, 1, 128, 230, 254, 137, 7, ...week, 120, 72), 10080, 0.28],
    [plan(8, 1, 34, 2, 112, 0, 45, 0, 0, 0, 0, 112, 25, ...day), 1440, 0.75],
  ] as const)("reads independent windows %#", async (body, windowMinutes, utilization) => {
    const f = fixture(() => response(body));
    expect(await f.refresh()).toBe("observed");
    expect(f.quota().limitWindows).toMatchObject([{ windowMinutes, utilization }]);
  });

  const double = [0, 0, 0, 0, 0, 0, 240, 63];
  it.each([
    [], [10, 0], [18, 2, 112, 0], plan(), plan(112, 0), plan(...day, ...week),
    plan(112, 55, 136, 1, 1), plan(128, 1, 0, 153, 1, ...double, 161, 1, ...double, 169, 1, ...double, 177, 1, ...double),
  ].map(bytes => ({ bytes })))("discards stale windows without complete quota data %#", async ({ bytes }) => {
    const f = fixture(() => response(bytes));
    expect(await f.refresh()).toBe("no-data");
    expect(f.quota()).toMatchObject({ observedAt: null, limitWindows: [], heldUntil: now + 1 });
  });

  it.each([
    [...both, 0], [10, 5], [10, 2, 106, 1], [8, 1], plan(114, 0, ...day),
    plan(112, 1, 112, 3, ...day), plan(112, 128), plan(112, 50, 136, 1, ...Array(9).fill(255), 2),
    plan(112, 50, 136, 1, ...Array(9).fill(255), 1),
    plan(112, 128, 128, 128, 128, 16, ...day), [...both, 11], [...both, 9, 0], [...both, 13, 0], [...both, ...both],
    [...both, ...Array(4096).fill([24, 0]).flat()],
  ].map(bytes => ({ bytes })))("rejects malformed or excessive fields atomically %#", async ({ bytes }) => {
    const f = fixture(() => response(bytes));
    await expect(f.refresh()).rejects.toThrow(/Devin/);
    expect(f.quota()).toMatchObject({ observedAt: null, limitWindows: [{ utilization: 1 }] });
  });

  it.each([400, 401, 403, 429, 500, 302, 200])("does not retry or echo HTTP %i error content", async status => {
    const f = fixture(() => new Response("sensitive", { status }));
    const error: unknown = await f.refresh().then(() => null, reason => reason);
    expect(error).toHaveProperty("message", status === 200 ? "Invalid Devin quota response." : `Devin quota request failed (HTTP ${status}).`);
    expect(quotaFailure(error)).toEqual(status === 200 ? { reason: "invalid-response", detail: "content-type" } : { reason: "http", httpStatus: status });
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(f.quota()).toMatchObject({ observedAt: null, limitWindows: [{ utilization: 1 }] });
  });

  it("sanitizes transport exceptions", async () => {
    const f = fixture(() => { throw Error("sensitive"); });
    await expect(f.refresh()).rejects.toThrow(/^Devin quota request failed\.$/);
    expect(f.fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["a broken connection", { reason: "network" }, (f: Fixture) => f.fetch.mockRejectedValueOnce(Error("sensitive"))],
    ["an unreadable key", { reason: "credential" }, (f: Fixture) => f.freshSecret.mockRejectedValueOnce(Error("sensitive"))],
    ["a Guard without an answer", { reason: "guard-unanswered" }, (f: Fixture) => f.fetch.mockRejectedValueOnce(new GuardRequiredError("devin", true, "timeout"))],
    ["a Guard refusal", { reason: "guard-refused" }, (f: Fixture) => f.fetch.mockRejectedValueOnce(new GuardRequiredError("devin"))],
    ["a missing VPN", { reason: "vpn-required" }, (f: Fixture) => f.fetch.mockRejectedValueOnce(new VpnRequiredError("devin"))],
    ["a missing exit", { reason: "egress-unavailable" }, (f: Fixture) => f.fetch.mockRejectedValueOnce(new EgressUnavailable("transport_missing"))],
    ["too many fields", { reason: "invalid-response", detail: "fields" }, (f: Fixture) =>
      f.fetch.mockResolvedValueOnce(response([...both, ...Array(4096).fill([24, 0]).flat()]))],
    ["a truncated message", { reason: "invalid-response", detail: "format" }, (f: Fixture) => f.fetch.mockResolvedValueOnce(response([10, 5]))],
    ["a body that breaks off", { reason: "network" }, (f: Fixture) => f.fetch.mockResolvedValueOnce(
      new Response(new ReadableStream({ start(controller) { controller.error(Error("sensitive")); } }), { headers: proto }))],
  ] as const)("names %s as the reason", async (_name, failure, arrange) => {
    const f = fixture();
    arrange(f);
    const error: unknown = await f.refresh().then(() => null, reason => reason);
    expect(quotaFailure(error)).toEqual(failure);
    expect(String(error)).not.toContain("sensitive");
  });

  it.each([
    ["a Guard refusal", { reason: "guard-refused" }, new GuardRequiredError("devin")],
    ["a Guard without an answer", { reason: "guard-unanswered" }, new GuardRequiredError("devin", true, "timeout")],
    ["a missing VPN", { reason: "vpn-required" }, new VpnRequiredError("devin")],
    ["a missing exit", { reason: "egress-unavailable" }, new EgressUnavailable("transport_missing")],
  ] as const)("keeps %s that stops the answer after its headers", async (_name, failure, refusal) => {
    let chunks = 0;
    const f = fixture(() => new Response(new ReadableStream({
      pull(controller) {
        if (chunks++) controller.error(refusal);
        else controller.enqueue(Uint8Array.from(both.slice(0, 8)));
      },
    }), { headers: proto }));
    const error: unknown = await f.refresh().then(() => null, reason => reason);
    expect(error).toBe(refusal);
    expect(quotaFailure(error)).toEqual(failure);
    expect(f.quota()).toMatchObject({ observedAt: null, limitWindows: [{ utilization: 1 }] });
  });

  it("rejects an oversized declared length before decoding a valid body", async () => {
    const f = fixture(() => new Response(Uint8Array.from(both), {
      headers: { ...proto, "content-length": String(1024 * 1024 + 1) },
    }));
    await expect(f.refresh()).rejects.toThrow(/Devin/);
  });

  it("bounds missing response headers even if the transport ignores abort", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.fetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
      const result = expect(f.refresh()).rejects.toMatchObject({ failure: { reason: "timeout" } });
      await vi.advanceTimersByTimeAsync(10_001);
      await result;
      expect(f.fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
      expect(f.quota().observedAt).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("counts streamed bytes even for a well-formed unknown field and understated length", async () => {
    // Field 3 contains exactly 1 MiB. Its tag and length already put the body over budget.
    const f = fixture(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(...both, 26, 128, 128, 64));
        controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      },
    }), { headers: { ...proto, "content-length": "1" } }));
    await expect(f.refresh()).rejects.toThrow(/Devin/);
    expect(f.quota().observedAt).toBeNull();
  });

  it("cancels oversized chunked bodies during the read", async () => {
    const cancel = vi.fn();
    const f = fixture(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(512 * 1024));
        controller.enqueue(new Uint8Array(512 * 1024 + 1));
      }, cancel,
    }), { headers: proto }));
    await expect(f.refresh()).rejects.toThrow(/Devin/);
    expect(cancel).toHaveBeenCalledOnce();
    expect(f.quota()).toMatchObject({ observedAt: null, limitWindows: [{ utilization: 1 }] });
  });

  it("bounds a stalled body by the request deadline", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const f = fixture(() => new Response(new ReadableStream({ cancel }), { headers: proto }));
      const result = expect(f.refresh()).rejects.toMatchObject({ failure: { reason: "timeout" } });
      await vi.advanceTimersByTimeAsync(10_001);
      await result;
      expect(cancel).toHaveBeenCalledOnce();
      expect(f.fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});
