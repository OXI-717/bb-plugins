import { isUtf8 } from "node:buffer";
import { z } from "zod";
import type { ModelFamily } from "./contracts.js";
import { assertFewValues, COUNTED_BYTES } from "./request-limit.js";
import { codexLabels, type CodexLabels } from "./codex-usage.js";
import { codexReplay, type CodexReplay } from "./codex-sse-prefix.js";
import { modelFamily } from "./quota.js";

/** White space and the byte order mark. */
const BEFORE_JSON: ReadonlySet<number> = new Set([0x20, 0x09, 0x0a, 0x0d, 0xef, 0xbb, 0xbf]);

/** The JSON object that a caller wrote, or null. No other code parses the JSON of a request to a provider, so the limit for its values holds for all of it. */
function readObject(source: Uint8Array | string): Record<string, unknown> | null {
  if (source.length > COUNTED_BYTES) {
    const bytes = typeof source === "string" ? Buffer.from(source) : source;
    // Packed and binary bodies are no objects, and their bytes mean nothing here.
    if (bytes[bytes.findIndex(byte => !BEFORE_JSON.has(byte))] !== 0x7b) return null;
    assertFewValues(bytes);
  }
  try {
    const value: unknown = JSON.parse(typeof source === "string" ? source : new TextDecoder().decode(source));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const accountUuidSchema = z.string().uuid().nullish();

const ACCOUNT_COMPONENT =
  /(^|_)account_([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?=_|$)/iu;
const SESSION_COMPONENT =
  /(?:^|_)session_([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu;

export interface ParsedRequestBody {
  /** Undefined: the body is no readable object. */
  model?: string | null;
  family: ModelFamily;
  affinityId: string | null;
  parentAffinityId: string | null;
  /** Codex only: the model and mode that the caller asked for. */
  codex?: CodexLabels;
  codexReplay?: CodexReplay;
  /** A Chat Completions body. */
  chat?: boolean;
  forAccount: (accountUuid: string | null) => Uint8Array;
}

function affinityIdentifier(value: unknown): string | null {
  return typeof value === "string" &&
    value.length <= 512 &&
    value.trim().length > 0 &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
    ? value
    : null;
}

function parseUserId(userId: string): {
  sessionId: string | null;
  parentSessionId: string | null;
  forAccount: (accountUuid: string) => string | null;
} {
  const encoded = readObject(userId);
  if (encoded !== null) {
    const originalAccount = accountUuidSchema.safeParse(
      encoded.account_uuid,
    );
    const sessionId = affinityIdentifier(encoded.session_id);
    const parentSessionId = affinityIdentifier(
      encoded.parent_session_id,
    );
    return {
      sessionId,
      parentSessionId:
        sessionId === null || parentSessionId === sessionId
          ? null
          : parentSessionId,
      forAccount(accountUuid) {
        if (
          !originalAccount.success ||
          originalAccount.data === undefined ||
          originalAccount.data === accountUuid
        )
          return null;
        return JSON.stringify({ ...encoded, account_uuid: accountUuid });
      },
    };
  }
  return {
    sessionId: affinityIdentifier(SESSION_COMPONENT.exec(userId)?.[1]),
    parentSessionId: null,
    forAccount(accountUuid) {
      if (!ACCOUNT_COMPONENT.test(userId)) return null;
      const rewritten = userId.replace(
        ACCOUNT_COMPONENT,
        (_match, prefix: string) => `${prefix}account_${accountUuid}`,
      );
      return rewritten === userId ? null : rewritten;
    },
  };
}

export function parseRequestBody(body: Uint8Array): ParsedRequestBody {
  const request = readObject(body);
  const chat = request !== null && Array.isArray(request.messages) && !("input" in request) && !("instructions" in request);
  const model = request?.model ?? null;
  if (request === null || (model !== null && typeof model !== "string"))
    return { family: "other", affinityId: null, parentAffinityId: null, chat, forAccount: () => body };
  // Any other metadata names no conversation. The model still counts.
  const metadata = isObject(request.metadata) ? request.metadata : {};
  const user = typeof metadata.user_id === "string" ? parseUserId(metadata.user_id) : null;
  return {
    model,
    family: modelFamily(model),
    affinityId: user === null || user.sessionId === null ? null : `session:${user.sessionId}`,
    parentAffinityId: user === null || user.parentSessionId === null ? null : `session:${user.parentSessionId}`,
    chat,
    forAccount(accountUuid) {
      const rewritten = accountUuid === null ? null : user?.forAccount(accountUuid) ?? null;
      return rewritten === null ? body
        : new TextEncoder().encode(JSON.stringify({ ...request, metadata: { ...metadata, user_id: rewritten } }));
    },
  };
}

export function parseCodexRequestBody(
  body: Uint8Array,
  headers: Headers,
): ParsedRequestBody {
  const request = readObject(body);
  const client = isObject(request?.client_metadata) ? request.client_metadata : null;
  const readTurn = (value: unknown) => typeof value === "string" ? readObject(value) : null;
  const headerTurn = readTurn(headers.get("x-codex-turn-metadata"));
  const bodyTurn = readTurn(client?.["x-codex-turn-metadata"]);
  const sessionId =
    affinityIdentifier(headers.get("thread-id")) ??
    affinityIdentifier(headerTurn?.thread_id) ??
    affinityIdentifier(client?.thread_id) ??
    affinityIdentifier(bodyTurn?.thread_id) ??
    affinityIdentifier(headers.get("session-id")) ??
    affinityIdentifier(headers.get("session_id")) ??
    affinityIdentifier(headerTurn?.session_id) ??
    affinityIdentifier(client?.session_id) ??
    affinityIdentifier(bodyTurn?.session_id);
  const cacheKey = affinityIdentifier(request?.prompt_cache_key);
  const parentSessionId =
    sessionId === null
      ? null
      : ([
          headerTurn?.forked_from_thread_id,
          bodyTurn?.forked_from_thread_id,
          headers.get("x-codex-parent-thread-id"),
          headerTurn?.parent_thread_id,
          client?.["x-codex-parent-thread-id"],
          bodyTurn?.parent_thread_id,
        ]
          .map(affinityIdentifier)
          .find((value) => value !== null && value !== sessionId) ?? null);
  return {
    model: request === null ? undefined : typeof request.model === "string" ? request.model : null,
    family: "other",
    affinityId:
      sessionId !== null
        ? `session:${sessionId}`
        : cacheKey !== null
          ? `cache:${cacheKey}`
          : null,
    parentAffinityId:
      parentSessionId === null ? null : `session:${parentSessionId}`,
    codex: codexLabels(request),
    codexReplay: codexReplay(isUtf8(body) ? request : null),
    forAccount: () => body,
  };
}
