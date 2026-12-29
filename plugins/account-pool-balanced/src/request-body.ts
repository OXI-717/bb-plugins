import { z } from "zod";
import type { ModelFamily } from "./contracts.js";
import { outlineBody, type BodyOutline } from "./body-outline.js";
import { codexLabels, type CodexLabels } from "./codex-usage.js";
import type { CodexReplay } from "./codex-sse-prefix.js";
import { modelFamily } from "./quota.js";

/** The JSON object in a text inside of a request or its headers. An outline has only short ones. */
function readObject(text: string | undefined | null): Record<string, unknown> | null {
  if (text === undefined || text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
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
  /** Undefined: the body is no readable object, or its model is no text. */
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

/** `outline`: of a packed body, which goes to the provider as it came. */
export function parseRequestBody(body: Uint8Array, outline: BodyOutline | null = outlineBody(body)): ParsedRequestBody {
  if (outline === null || outline.oddModel)
    return { family: "other", affinityId: null, parentAffinityId: null, chat: outline?.chat ?? false, forAccount: () => body };
  const { texts, request } = outline;
  const model = texts.model ?? null;
  const user = texts["metadata.user_id"] === undefined ? null : parseUserId(texts["metadata.user_id"]);
  return {
    model,
    family: modelFamily(model),
    affinityId: user === null || user.sessionId === null ? null : `session:${user.sessionId}`,
    parentAffinityId: user === null || user.parentSessionId === null ? null : `session:${user.parentSessionId}`,
    chat: outline.chat,
    forAccount(accountUuid) {
      const rewritten = accountUuid === null || request === undefined ? null : user?.forAccount(accountUuid) ?? null;
      return rewritten === null ? body
        : new TextEncoder().encode(JSON.stringify({ ...request, metadata: { ...request!.metadata as object, user_id: rewritten } }));
    },
  };
}

export function parseCodexRequestBody(
  body: Uint8Array,
  headers: Headers,
  outline: BodyOutline | null = outlineBody(body),
): ParsedRequestBody {
  const texts = outline?.texts ?? {};
  const headerTurn = readObject(headers.get("x-codex-turn-metadata"));
  const bodyTurn = readObject(texts["client_metadata.x-codex-turn-metadata"]);
  const sessionId =
    affinityIdentifier(headers.get("thread-id")) ??
    affinityIdentifier(headerTurn?.thread_id) ??
    affinityIdentifier(texts["client_metadata.thread_id"]) ??
    affinityIdentifier(bodyTurn?.thread_id) ??
    affinityIdentifier(headers.get("session-id")) ??
    affinityIdentifier(headers.get("session_id")) ??
    affinityIdentifier(headerTurn?.session_id) ??
    affinityIdentifier(texts["client_metadata.session_id"]) ??
    affinityIdentifier(bodyTurn?.session_id);
  const cacheKey = affinityIdentifier(texts.prompt_cache_key);
  const parentSessionId =
    sessionId === null
      ? null
      : ([
          headerTurn?.forked_from_thread_id,
          bodyTurn?.forked_from_thread_id,
          headers.get("x-codex-parent-thread-id"),
          headerTurn?.parent_thread_id,
          texts["client_metadata.x-codex-parent-thread-id"],
          bodyTurn?.parent_thread_id,
        ]
          .map(affinityIdentifier)
          .find((value) => value !== null && value !== sessionId) ?? null);
  return {
    model: outline === null || outline.oddModel ? undefined : texts.model ?? null,
    family: "other",
    affinityId:
      sessionId !== null
        ? `session:${sessionId}`
        : cacheKey !== null
          ? `cache:${cacheKey}`
          : null,
    parentAffinityId:
      parentSessionId === null ? null : `session:${parentSessionId}`,
    codex: codexLabels({ model: texts.model, reasoning: { effort: texts["reasoning.effort"] }, service_tier: texts.service_tier }),
    codexReplay: outline?.replay ?? { sameRoute: false, otherAccount: false },
    forAccount: () => body,
  };
}
