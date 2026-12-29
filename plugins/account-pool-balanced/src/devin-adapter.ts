import { forwardRequestHeaders } from "./forward-headers.js";
import { poolErrorResponse } from "./pool-errors.js";
import zlib from "node:zlib";
import type { MessagePort } from "node:worker_threads";
import { createHash } from "node:crypto";
import { devinWindows, readDevinStatus } from "./devin-usage.js";
import { DEFAULT_ACCOUNT_POOL_CONFIG } from "./contracts.js";
import type { AdapterUsageContext, ProviderAdapter } from "./provider-adapter.js";
import { mountedUpstreamUrl } from "./provider-adapter.js";
import { MAX_REQUEST_BYTES } from "./request-limit.js";
import { inThread } from "./request-thread.js";
import { isQuotaRejection, quotaFromHeaders } from "./quota.js";
import { networkRefusal, QuotaRequestError } from "./quota-failure.js";

export const DEVIN_MOUNT_PREFIX = "devin/";
export function devinMachineToken(headers: Headers): string | null {
  const match = /^Basic ([A-Za-z0-9_-]+)$/u.exec(headers.get("authorization") ?? "");
  if (!match) return null;
  // The CLI appends a 43-character machine identifier to the configured key.
  // Validate its shape, then authenticate the exact remaining pool token.
  const credential = match[1]!;
  const suffix = /-[A-Za-z0-9_-]{43}$/u.exec(credential);
  return suffix ? credential.slice(0, -suffix[0].length) : credential;
}
// Devin Local CLI uses Connect RPCs. Keep this list narrow so a new CLI endpoint
// cannot silently become an unaudited proxy route.
const USER_STATUS = "exa.seat_management_pb.SeatManagementService/GetUserStatus";
export const DEVIN_PROXIED_PATHS = [
  USER_STATUS,
  "exa.seat_management_pb.SeatManagementService/GetCliTeamSettings",
  "exa.api_server_pb.ApiServerService/GetCliModelConfigs",
  "exa.api_server_pb.ApiServerService/GetAccountManagedPlugins",
  "exa.api_server_pb.ApiServerService/GetChatMessage",
  "exa.auth_pb.AuthService/GetUserJwt",
  "exa.product_analytics_pb.ProductAnalyticsService/BatchRecordAnalyticsEvents",
] as const;

const MAX_PROTO = 16 * 1024 * 1024;
const MAX_FIELDS = 100_000;

export function varint(value: number): Uint8Array {
  const bytes: number[] = [];
  do {
    let byte = value % 128;
    value = Math.floor(value / 128);
    if (value) byte |= 128;
    bytes.push(byte);
  } while (value);
  return Uint8Array.from(bytes);
}

export function readVarint(body: Uint8Array, offset: number): [number, number] {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < 8 && offset < body.length; i++) {
    const byte = body[offset++]!;
    value += (byte & 127) * scale;
    if (!Number.isSafeInteger(value)) throw new Error("Invalid Devin protobuf length.");
    if ((byte & 128) === 0) return [value, offset];
    scale *= 128;
  }
  throw new Error("Invalid Devin protobuf varint.");
}

export function skipVarint(body: Uint8Array, offset: number): number {
  for (let i = 0; i < 10 && offset < body.length; i++) {
    if ((body[offset++]! & 128) === 0) return offset;
  }
  throw new Error("Invalid Devin protobuf varint.");
}

function join(parts: readonly Uint8Array[], most: number): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  if (size > most) throw new Error("Devin request exceeds the protobuf limit.");
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}
export const concat = (parts: readonly Uint8Array[]): Uint8Array => join(parts, MAX_PROTO);

/** `most` for one message and `fields` in it, `total` unpacked bytes and `work` fields of the whole body. */
interface Limits { most: number; fields: number; total: number; work: number }
/** What a thread may take, up to its time. */
const LIMITS: Limits = { most: MAX_PROTO, fields: MAX_FIELDS, total: MAX_REQUEST_BYTES, work: Infinity };
/** What the event loop takes: a few milliseconds. */
const HERE_BYTES = 256 * 1024;
const HERE: Limits = { most: HERE_BYTES, fields: MAX_FIELDS, total: HERE_BYTES, work: 5_000 };

/**
 * The parts of `rewriteBody`. Their own texts also run in a thread. The build renames what is outside and
 * marks each named function, so they use nothing but their arguments and have no named function inside.
 * `devin-body.test.ts` runs them as they are built.
 */
interface Wire {
  varint: typeof varint; readVarint: typeof readVarint; skipVarint: typeof skipVarint; join: typeof join;
  replaceKey(message: Uint8Array, key: Uint8Array, metadata: boolean, wire: Wire, limits: Limits): Uint8Array;
}

/** Replace metadata.apiKey (top-level field 1, nested field 3), preserving unknown fields. */
function replaceKey(message: Uint8Array, key: Uint8Array, metadata: boolean, wire: Wire, limits: Limits): Uint8Array {
  if (message.length > limits.most) throw new Error("Devin request exceeds the protobuf limit.");
  const parts: Uint8Array[] = [];
  let offset = 0;
  let count = 0;
  while (offset < message.length) {
    if (++count > limits.fields || --limits.work < 0) throw new Error("Too many Devin protobuf fields.");
    const start = offset;
    const [tag, afterTag] = wire.readVarint(message, offset);
    offset = afterTag;
    const field = Math.floor(tag / 8);
    const type = tag % 8;
    if (field === 0) throw new Error("Invalid Devin protobuf field.");
    if (type === 0) offset = wire.skipVarint(message, offset);
    else if (type === 1) offset += 8;
    else if (type === 5) offset += 4;
    else if (type === 2) {
      const [length, afterLength] = wire.readVarint(message, offset);
      offset = afterLength + length;
      if (offset > message.length) throw new Error("Truncated Devin protobuf field.");
      if ((!metadata && field === 1) || (metadata && field === 3)) {
        const replacement = metadata ? key : wire.replaceKey(message.subarray(afterLength, offset), key, true, wire, limits);
        parts.push(wire.varint(tag), wire.varint(replacement.length), replacement);
        continue;
      }
    } else throw new Error("Unsupported Devin protobuf wire type.");
    if (offset > message.length) throw new Error("Truncated Devin protobuf field.");
    parts.push(message.subarray(start, offset));
  }
  return wire.join(parts, limits.most);
}

interface Rewrite { body: Uint8Array; contentType: string; encoding: string; key: Uint8Array }

/** Unpacks a body, puts the key into it and packs it again. `limits` is used up. */
function rewriteBody({ body, contentType, encoding, key }: Rewrite, coding: Pick<typeof zlib, "gunzipSync" | "gzipSync">, wire: Wire, limits: Limits): Uint8Array {
  const packed = encoding === "gzip";
  if (!packed && encoding !== "identity" && encoding !== "") throw new Error("Unsupported Devin HTTP content encoding.");
  const plain = packed ? coding.gunzipSync(body, { maxOutputLength: limits.most }) : body;
  if ((limits.total -= plain.length) < 0) throw new Error("Devin request exceeds the protobuf limit.");
  const frames: Uint8Array[] = [];
  if (!contentType.startsWith("application/connect+")) frames.push(wire.replaceKey(plain, key, false, wire, limits));
  else for (let offset = 0; offset < plain.length;) {
    if (offset + 5 > plain.length) throw new Error("Truncated Devin Connect frame.");
    const flag = plain[offset]!;
    const length = new DataView(plain.buffer, plain.byteOffset + offset + 1, 4).getUint32(0);
    offset += 5;
    if (length > limits.most || offset + length > plain.length) throw new Error("Invalid Devin Connect frame length.");
    const payload = plain.subarray(offset, offset + length);
    offset += length;
    if ((flag & 2) !== 0) { frames.push(plain.subarray(offset - length - 5, offset)); continue; }
    if ((flag & ~1) !== 0) throw new Error("Unsupported Devin Connect frame flags.");
    const decoded = flag & 1 ? coding.gunzipSync(payload, { maxOutputLength: limits.most }) : payload;
    if (flag & 1 && (limits.total -= decoded.length) < 0) throw new Error("Devin request exceeds the protobuf limit.");
    const rewritten = wire.replaceKey(decoded, key, false, wire, limits);
    const encoded = flag & 1 ? coding.gzipSync(rewritten) : rewritten;
    const header = new Uint8Array(5);
    header[0] = flag;
    new DataView(header.buffer).setUint32(1, encoded.length);
    frames.push(header, encoded);
  }
  const result = wire.join(frames, limits.most);
  return packed ? wire.join([coding.gzipSync(result)], limits.most) : result;
}

const WIRE: Wire = { varint, readVarint, skipVarint, join, replaceKey };

/** Runs in the thread only. */
function rewriteThere(port: MessagePort, { limits, ...rewrite }: Rewrite & { limits: Limits }, coding: typeof zlib, wire: Wire, work: typeof rewriteBody): void {
  try {
    const body = new Uint8Array(work(rewrite, coding, wire, limits));
    port.postMessage(body, [body.buffer]);
  } catch (error) {
    port.postMessage(error instanceof Error ? error.message : "Invalid Devin request.");
  }
}

const threadSource = () => `
const { parentPort, workerData } = require("node:worker_threads");
(${rewriteThere})(parentPort, workerData, require("node:zlib"),
  { varint: ${varint}, readVarint: ${readVarint}, skipVarint: ${skipVarint}, join: ${join}, replaceKey: ${replaceKey} }, ${rewriteBody});`;

/**
 * The body with the key of the account. A small one is done at once. A few packed bytes can stand for very
 * many, so what turns out to be more waits for its `turn` and is done in a thread, which also tells what is wrong with it.
 */
export function rewriteDevinBody(body: Uint8Array, contentType: string, key: string, contentEncoding: string | null = null,
  { turn, signal, limitMs }: { turn?: () => Promise<void>; signal?: AbortSignal; limitMs?: number } = {}): Uint8Array | Promise<Uint8Array> {
  const rewrite = { body, contentType, encoding: contentEncoding?.trim().toLowerCase() ?? "identity", key: new TextEncoder().encode(key) };
  if (body.length <= HERE_BYTES) try { return rewriteBody(rewrite, zlib, WIRE, { ...HERE }); } catch { /* The thread has more room and the exact words. */ }
  // No copy of a body that could not be sent on.
  if (body.length > MAX_PROTO) throw new Error("Devin request exceeds the protobuf limit.");
  return (async () => {
    await turn?.();
    const copy = new Uint8Array(body);
    return inThread<Uint8Array, Uint8Array | string>(threadSource(), { ...rewrite, body: copy, limits: LIMITS }, { signal, limitMs, transfer: [copy.buffer],
      hear: said => { if (typeof said === "string") throw new Error(said); return said; } });
  })();
}

// Keep the last limits for admission until reset, but withdraw the observation
// from every reporting surface, including after a restart.
export function invalidateDevinUsage(quotas: AdapterUsageContext["quotas"], id: string) {
  const previous = quotas.get(id);
  if (previous.observedAt !== null) quotas.put({ ...previous, observedAt: null });
}

// Devin answers HTTP 400 unless the metadata names a client and its version. These are the
// constants of the official CLI. Its remaining field, 31, is an opaque value we do not send.
const CLIENT_NAME = "chisel";
const CLIENT_VERSION = "3000.11.234";

export function text(field: number, value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  return concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
}

/** GetUserStatusRequest with its only field, metadata. */
export function devinStatusRequest(key: string): Uint8Array {
  const metadata = concat([
    text(1, CLIENT_NAME), text(2, CLIENT_VERSION), text(3, key), text(4, "en"), text(5, "linux"),
    text(7, CLIENT_VERSION), text(12, CLIENT_NAME),
  ]);
  return concat([Uint8Array.of(10), varint(metadata.length), metadata]);
}

async function fetchStatus(context: AdapterUsageContext, baseUrl: () => string, signal: AbortSignal) {
  let response: Response;
  // Transport and credential errors can include the request or local details.
  const failed = (reason: "credential" | "network") => new QuotaRequestError("Devin quota request failed.", { reason });
  const secret = await context.freshSecret().catch(() => { throw failed("credential"); });
  if (secret.kind !== "api-key" || !secret.apiKey) throw failed("credential");
  try {
    const body = devinStatusRequest(secret.apiKey);
    const base = baseUrl();
    const url = new URL(USER_STATUS, base.endsWith("/") ? base : base + "/");
    signal.throwIfAborted();
    response = await context.fetch(url, {
      method: "POST", redirect: "error", signal, body: Buffer.from(body),
      headers: {
        "content-type": "application/proto",
        "connect-protocol-version": "1",
        authorization: `Basic ${secret.apiKey}`,
      },
    });
  } catch (error) {
    if (networkRefusal(error)) throw error;
    throw failed("network");
  }
  return readDevinStatus(response, signal);
}

export function createDevinAdapter(
  baseUrl = () => DEFAULT_ACCOUNT_POOL_CONFIG.devinUpstreamBaseUrl,
): ProviderAdapter {
  return {
    provider: "devin",
    upstreamName: "Devin",
    inboundToken: devinMachineToken,
    async importAccount() { throw new Error("Add Devin with a PAT via --api-key-stdin."); },
    parseRequest(body, headers) {
      const clientSession = headers.get("x-bb-devin-session");
      const clientAuthorization = headers.get("authorization");
      const affinityId = clientSession !== null && /^[A-Za-z0-9_-]{8,128}$/u.test(clientSession)
        ? `cli:${clientSession}`
        : clientAuthorization !== null
          ? `cli:${createHash("sha256").update(clientAuthorization).digest("base64url")}`
          : "cli:default";
      return {
        family: "other",
        affinityId,
        parentAffinityId: null,
        forAccount(_account, secret, work) {
          if (secret.kind !== "api-key") throw new Error("Devin requires a PAT.");
          return rewriteDevinBody(body, headers.get("content-type") ?? "application/proto", secret.apiKey, headers.get("content-encoding"), work);
        },
      };
    },
    upstreamUrl: (request, settings) => mountedUpstreamUrl(request, settings.devinUpstreamBaseUrl, DEVIN_MOUNT_PREFIX),
    requestHeaders(inbound, _account, secret) {
      if (secret.kind !== "api-key") throw new Error("Devin requires a PAT.");
      const headers = forwardRequestHeaders(inbound, { rewritten: true });
      headers.set("authorization", `Basic ${secret.apiKey}`);
      return headers;
    },
    quotaFromHeaders(id, headers, previous, family, now) {
      // Only GetUserStatus can establish freshness for the subscription windows.
      return { ...quotaFromHeaders(id, headers, previous, family, now), observedAt: previous.observedAt };
    },
    isQuotaRejection,
    async refreshSecret(context) { return { secret: context.secret, refreshed: false }; },
    refreshesApiKeyUsage: true,
    async refreshUsage(context) {
      const controller = new AbortController();
      const timeout = new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new QuotaRequestError("Devin quota request timed out.", { reason: "timeout" })), { once: true });
      });
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const bytes = await Promise.race([fetchStatus(context, baseUrl, controller.signal), timeout]);
        const windows = devinWindows(bytes, context.now());
        context.quotas.put({
          ...context.quotas.get(context.account.id),
          limitWindows: windows, observedAt: windows[0]?.observedAt ?? null,
        });
        return windows.length ? "observed" : "no-data";
      } catch (error) {
        invalidateDevinUsage(context.quotas, context.account.id);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    errorResponse(status, message, headers, request) {
      return poolErrorResponse("devin", status, message, headers, request);
    },
  };
}
