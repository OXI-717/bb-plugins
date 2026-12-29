import { VpnRequiredError } from "./vpn-policy.js";
import type {
  Account,
  AccountPoolConfig,
  AccountQuota,
  AccountSecret,
  ModelFamily,
  PoolProvider,
} from "./contracts.js";
import type { BodyOutline } from "./body-outline.js";
import type { CodexLabels } from "./codex-usage.js";
import type { CodexReplay } from "./codex-sse-prefix.js";
import { retryAfterMilliseconds } from "./quota.js";
import type { AccountStore, QuotaStore } from "./store.js";

const OAUTH_REFRESH_TIMEOUT_MS = 15_000;
const OAUTH_REFRESH_WINDOW_MS = 5 * 60 * 1_000;

export class AccountAuthorizationRequiredError extends Error {
  constructor(message: string, readonly oauthCode: string | null = null) {
    super(message);
  }
  get accountMessage(): string {
    return `[OAUTH_REAUTH_REQUIRED] ${this.message}${this.oauthCode ? ` OAuth: ${this.oauthCode}.` : ""} Требуется повторная авторизация / Sign in again. HTTP status alone does not establish why the token was rejected.`;
  }
}

export class OAuthRefreshRejectedError extends AccountAuthorizationRequiredError {
  constructor(readonly status: number, oauthCode: string | null) {
    super(`OAuth refresh failed with HTTP ${status}.`, oauthCode);
  }
}

async function safeOAuthCode(response: Response, timeout: Promise<never>): Promise<string | null> {
  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json" && !mediaType?.endsWith("+json")) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    const chunks: Uint8Array[] = []; let size = 0;
    while (true) {
      const part = await Promise.race([reader.read(), timeout]);
      if (part.done) break;
      size += part.value.length;
      if (size > 8192) return null;
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== 'object') return null;
    const error = (parsed as {error?:unknown}).error;
    const code = typeof error === 'string' ? error : error && typeof error === 'object' ? (error as {type?:unknown}).type : null;
    return typeof code === 'string' && ['invalid_grant','invalid_request','invalid_client','unauthorized_client','unsupported_grant_type','invalid_scope'].includes(code) ? code : null;
  } catch { return null; }
  finally { void reader.cancel().catch(() => undefined); }
}

export class TransientOAuthRefreshError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

export interface AdapterSecretContext {
  account: Account;
  secret: AccountSecret;
  accounts: AccountStore;
  quotas: QuotaStore;
  fetch: typeof fetch;
  now: () => number;
  forceRefresh: boolean;
}

export interface AdapterUsageContext {
  cursorBackground?: import("./cursor-quota-retry.js").CursorBackground;
  observeCodexUsage?: (quota: AccountQuota | null) => void;
  account: Account;
  freshSecret: (rejectedAccessToken?: string) => Promise<AccountSecret>;
  accounts: AccountStore;
  quotas: QuotaStore;
  fetch: typeof fetch;
  now: () => number;
}

export interface ImportedProviderAccount {
  label: string;
  email: string | null;
  accountUuid?: string;
  codexAccountId?: string;
  subscriptionType: string | null;
  rateLimitTier: string | null;
  secret: Extract<AccountSecret, { kind: "oauth" }>;
}

/** What the address of a request depends on, read from its body once. */
export interface RequestWire {
  /** A Chat Completions body. */
  chat: boolean;
  /** Its model is served by the free upstream. */
  free: boolean;
}

export interface ProviderAdapter {
  provider: PoolProvider;
  upstreamName: string;
  inboundToken?(headers: Headers): string | null;
  refreshesApiKeyUsage?: boolean;
  /** Read-only usage may share the account with inference via existing token locks. */
  refreshesUsageWhileBusy?: boolean;
  importAccount(): Promise<ImportedProviderAccount>;
  parseRequest(
    body: Uint8Array,
    headers: Headers,
    request?: Request,
    /** What has been read from a packed body. The provider gets the body itself. */
    outline?: BodyOutline,
  ): {
    /** Undefined: the adapter could not read the body. */
    model?: string | null;
    family: ModelFamily;
    affinityId: string | null;
    parentAffinityId: string | null;
    codex?: CodexLabels;
    codexReplay?: CodexReplay;
    wire?: RequestWire;
    /** The body for this account. One that is costly to rewrite waits for its `turn` and is done in a thread. */
    forAccount: (account: Account, secret: AccountSecret, work?: { turn: () => Promise<void>; signal: AbortSignal }) => Uint8Array | Promise<Uint8Array>;
  };
  upstreamUrl(
    request: Request,
    settings: AccountPoolConfig,
    wire?: RequestWire,
    account?: Account,
    secret?: AccountSecret,
  ): URL;
  upstreamMethod?(request:Request):string;
  transformResponse?(request:Request,response:Response,signal:AbortSignal):Response;
  guardRequest?(request: Request, wire: RequestWire | undefined): Response | null;
  requestHeaders(
    inbound: Headers,
    account: Account,
    secret: AccountSecret,
  ): Headers;
  quotaFromHeaders(
    accountId: string,
    headers: Headers,
    previous: AccountQuota,
    family: ModelFamily,
    now: number,
  ): AccountQuota;
  isQuotaRejection(headers: Headers): boolean;
  quotaRejectionFromBody?(
    accountId: string,
    status: number,
    headers: Headers,
    body: Uint8Array,
    previous: AccountQuota,
    now: number,
  ): AccountQuota | null;
  refreshSecret(
    context: AdapterSecretContext,
  ): Promise<{ secret: AccountSecret; refreshed: boolean }>;
  refreshUsage(context: AdapterUsageContext): Promise<void | "observed" | "no-data" | "error">;
  errorResponse(
    status: number,
    message: string,
    headers?: HeadersInit,
    request?: Request,
  ): Response;
}

export function oauthSecretDueForRefresh(
  context: Pick<AdapterSecretContext, "secret" | "now" | "forceRefresh">,
): Extract<AccountSecret, { kind: "oauth" }> | null {
  const secret = context.secret;
  if (
    secret.kind !== "oauth" ||
    (!context.forceRefresh &&
      (secret.expiresAt === null ||
        secret.expiresAt > context.now() + OAUTH_REFRESH_WINDOW_MS))
  ) {
    return null;
  }
  return secret;
}

export async function fetchOAuthRefresh(
  context: Pick<AdapterSecretContext, "fetch" | "now">,
  url: string,
  body: Record<string, string>,
): Promise<string> {
  const signal = AbortSignal.timeout(OAUTH_REFRESH_TIMEOUT_MS);
  let onTimeout = () => {};
  const timedOut = new Promise<never>((_resolve, reject) => {
    onTimeout = () => reject(signal.reason);
    if (signal.aborted) onTimeout();
    else signal.addEventListener("abort", onTimeout, { once: true });
  });
  try {
    let response: Response;
    try {
      response = await Promise.race([
        context
          .fetch(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
            },
            body: JSON.stringify(body),
            signal,
          })
          .then((result) => {
            if (signal.aborted)
              void result.body?.cancel().catch(() => undefined);
            return result;
          }),
        timedOut,
      ]);
    } catch (error) {
      if (error instanceof VpnRequiredError) throw error;
      throw new TransientOAuthRefreshError(
        "OAuth refresh failed due to a network error or timeout.",
        0,
      );
    }
    if (!response.ok) {
      const message = `OAuth refresh failed with HTTP ${response.status}.`;
      const retryAfterMs = retryAfterMilliseconds(
        response.headers.get("retry-after"),
        context.now(),
      );
      if (
        response.status === 403 ||
        response.status === 408 ||
        response.status === 429 ||
        response.status >= 500
      ) {
        void response.body?.cancel().catch(() => undefined);
        throw new TransientOAuthRefreshError(message, retryAfterMs);
      }
      throw new OAuthRefreshRejectedError(response.status, await safeOAuthCode(response, timedOut));
    }
    try {
      return await Promise.race([response.text(), timedOut]);
    } catch {
      throw new TransientOAuthRefreshError(
        "OAuth refresh response failed due to a network error or timeout.",
        0,
      );
    }
  } finally {
    signal.removeEventListener("abort", onTimeout);
  }
}

export function mountedPathSuffix(
  request: Request,
  stripPrefix = "",
): string {
  const requestUrl = new URL(request.url);
  const mountedPath = requestUrl.pathname.indexOf("/http/");
  const rawPath =
    mountedPath < 0
      ? requestUrl.pathname
      : requestUrl.pathname.slice(mountedPath + 5);
  const normalizedPath = rawPath.replace(/^\//u, "");
  return normalizedPath.startsWith(stripPrefix)
    ? normalizedPath.slice(stripPrefix.length)
    : normalizedPath;
}

export function mountedUpstreamUrl(
  request: Request,
  upstreamBaseUrl: string,
  stripPrefix = "",
  rewritePathSuffix?: (upstreamPath: string) => string,
): URL {
  const requestUrl = new URL(request.url);
  const upstreamPath = mountedPathSuffix(request, stripPrefix);
  const finalPath = rewritePathSuffix
    ? rewritePathSuffix(upstreamPath)
    : upstreamPath;
  return new URL(
    finalPath + requestUrl.search,
    upstreamBaseUrl.endsWith("/") ? upstreamBaseUrl : `${upstreamBaseUrl}/`,
  );
}
