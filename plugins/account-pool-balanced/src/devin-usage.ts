import type { LimitWindow, QuotaFailure } from "./contracts.js";
import { networkRefusal, QuotaRequestError } from "./quota-failure.js";

const MAX_BYTES = 1024 * 1024;
const MAX_FIELDS = 4096;

function invalid(detail: NonNullable<QuotaFailure["detail"]> = "format"): never {
  throw new QuotaRequestError("Invalid Devin quota response.", { reason: "invalid-response", detail });
}

export async function readDevinStatus(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => { void reader?.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    reader = response.body?.getReader();
    signal.throwIfAborted();
    if (response.status !== 200)
      throw new QuotaRequestError(`Devin quota request failed (HTTP ${response.status}).`, { reason: "http", httpStatus: response.status });
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/proto") invalid("content-type");
    if (Number(response.headers.get("content-length")) > MAX_BYTES) invalid("size");
    if (!reader) return new Uint8Array();
    const bytes = new Uint8Array(MAX_BYTES);
    let offset = 0;
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return bytes.subarray(0, offset);
      if (chunk.value.length > MAX_BYTES - offset) invalid("size");
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
  } catch (error) {
    cancel();
    // The pool can also withdraw its permission after the headers arrived.
    if (error instanceof QuotaRequestError || networkRefusal(error)) throw error;
    // The body broke off. Its error can include details of the connection.
    throw new QuotaRequestError("Devin quota request failed.", { reason: "network" });
  } finally {
    signal.removeEventListener("abort", cancel);
    reader?.releaseLock();
  }
}

// Scan only GetUserStatusResponse -> UserStatus -> PlanStatus. Unknown length-delimited
// fields stay opaque, including strings and embedded messages. No recursive descent.
export function devinWindows(bytes: Uint8Array, observedAt: number): LimitWindow[] {
  let fields = 0;
  const values = new Map<number, bigint>();
  function scan(message: Uint8Array, child?: number) {
    let nested: Uint8Array | undefined;
    let offset = 0;
    function varint(): bigint {
      let result = 0n;
      for (let shift = 0n; shift <= 63n; shift += 7n) {
        const byte = message[offset++];
        if (byte === undefined || (shift === 63n && byte > 1)) invalid();
        result |= BigInt(byte & 127) << shift;
        if (byte < 128) return result;
      }
      invalid();
    }
    while (offset < message.length) {
      if (++fields > MAX_FIELDS) invalid("fields");
      const tag = Number(varint());
      if (tag < 8 || tag > 0xffffffff) invalid();
      const field = tag >>> 3;
      const wire = tag & 7;
      if (field === child && (wire !== 2 || nested !== undefined)) invalid();
      const scalar = child === undefined && (field === 14 || field === 15 || field === 17 || field === 18);
      if (scalar && (wire !== 0 || values.has(field))) invalid();
      if (wire === 0) {
        const value = varint();
        if (scalar) values.set(field, value);
      } else if (wire === 2) {
        const length = Number(varint());
        if (length > message.length - offset) invalid();
        if (field === child) nested = message.subarray(offset, offset + length);
        offset += length;
      } else if (wire === 1 || wire === 5) {
        offset += wire === 1 ? 8 : 4;
        if (offset > message.length) invalid();
      } else invalid();
    }
    return nested;
  }
  const user = scan(bytes, 1);
  const plan = user && scan(user, 13);
  if (!plan) return [];
  scan(plan);
  const windows: LimitWindow[] = [];
  // Only explicit remaining percentages with their own future Unix reset qualify.
  // Overage balance, ACU counts and dollar limits are separate quantities.
  for (const [slot, windowMinutes, percentField, resetField] of [
    ["primary", 1440, 14, 17], ["secondary", 10080, 15, 18],
  ] as const) {
    const remaining = values.get(percentField);
    const seconds = values.get(resetField);
    if (remaining === undefined || seconds === undefined) continue;
    if (remaining > 0xffffffffn || seconds > 8_640_000_000_000n) invalid();
    const resetAt = Number(seconds) * 1000;
    if (resetAt <= observedAt) continue;
    windows.push({
      slot, windowMinutes, observedAt, resetAt, source: "usage", status: null,
      utilization: Math.max(0, 100 - Number(remaining)) / 100,
    });
  }
  return windows;
}
