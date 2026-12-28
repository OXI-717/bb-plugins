/** Per-account browser profiles for the Account Pooler, on a dedicated Helium.
 *
 * One Helium process serves native profiles in a shared user-data root.
 * Original native profiles are retained during migration. Profiles are named
 * "<Provider> · <email>" so the window always shows which account it serves.
 * `open` launches Helium with the profile and a process timezone aligned to
 * the current exit IP. All IO is dependency-injected so tests stay hermetic.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { constants } from "node:fs";
import { handoffBrowser, startBrowserTransport, removeStaleBrowserSocket, type TransportLaunch } from "./browser-transport.js";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, stat, writeFile, open, rm, cp, copyFile, realpath, lstat } from "node:fs/promises";
import { homedir, platform as currentPlatform, tmpdir } from "node:os";
import path from "node:path";
import { promisify, isDeepStrictEqual } from "node:util";
import { Agent, Pool, ProxyAgent, request as httpRequest, type Dispatcher } from "undici";
import { parseProxyUrl } from "./proxy-secrets.js";
import type { BrowserAccount } from "./browser-host.js";
import { describeTransportError } from "./transport-diagnostics.js";
import { readVpnEvidence } from "./vpn-policy.js";
import type { VpnEvidence } from "./vpn-evidence.js";

/** Providers whose accounts must only be reached through a verified VPN exit. */
export const GUARDED_BROWSER_PROVIDERS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "cursor",
  "devin",
]);

const PROVIDER_TITLE: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  kimi: "Kimi",
  zai: "Z.ai",
  "opencode-go": "OpenCode Go",
  cursor: "Cursor",
  devin: "Devin",
  grok: "Grok",
};

export interface GeoSource {
  readonly id: string;
  readonly url: string;
}

/** Verified HTTPS JSON geo providers returning an IANA timezone without API keys. */
export const DEFAULT_GEO_SOURCES: readonly GeoSource[] = [
  { id: "ipinfo", url: "https://ipinfo.io/json" },
  { id: "ipwhois", url: "https://ipwho.is/" },
  { id: "geojs", url: "https://get.geojs.io/v1/ip/geo.json" },
  { id: "ipapi", url: "https://ipapi.co/json/" },
];
/** Answers with the country of the caller. An exit that admits only its provider still opens these. */
const PROVIDER_TRACE_URLS: Readonly<Record<string, readonly string[]>> = {
  claude: ["https://claude.ai/cdn-cgi/trace", "https://api.anthropic.com/cdn-cgi/trace"],
  codex: ["https://chatgpt.com/cdn-cgi/trace", "https://auth.openai.com/cdn-cgi/trace"],
};
/** Without any of these the provider's sign-in page does not work. All browser traffic takes the assigned exit, so it must admit them. */
const SIGN_IN_HOSTS: Readonly<Record<string, readonly string[]>> = {
  claude: ["claude.ai"],
  codex: ["auth.openai.com", "auth-cdn.oaistatic.com", "cdn.openai.com", "sentinel.openai.com", "chatgpt.com"],
};
const GEO_URL_ENV = "POOL_BROWSER_GEO_URL";
const GEO_MAX_BYTES = 65536;
const DIRECT_GEO_TIMEOUT_MS = 4000;
const PROXY_GEO_TIMEOUT_MS = 4000;

export type BrowserLaunchErrorCode =
  | "proxy_connect_timeout"
  | "proxy_unreachable"
  | "proxy_auth_failed"
  | "exit_geo_unavailable"
  | "exit_timezone_ambiguous"
  | "exit_refused"
  | "exit_hosts_closed"
  | "exit_tunnel_unavailable"
  | "close_browser_first"
  | "vpn_unverified"
  | "helium_running"
  | "helium_missing"
  | "proxy_required"
  | "registry_missing"
  | "unsupported_host_os"
  | "profile_store_busy"
  | "browser_exited";

const BROWSER_LAUNCH_ERROR_CODES: ReadonlySet<string> = new Set<BrowserLaunchErrorCode>([
  "proxy_connect_timeout",
  "proxy_unreachable",
  "proxy_auth_failed",
  "exit_geo_unavailable",
  "exit_timezone_ambiguous",
  "exit_refused",
  "exit_hosts_closed",
  "exit_tunnel_unavailable",
  "close_browser_first",
  "vpn_unverified",
  "helium_running",
  "helium_missing",
  "proxy_required",
  "registry_missing",
  "unsupported_host_os",
  "profile_store_busy",
  "browser_exited",
]);

/** Safe, bounded reason tag preserved across host RPC error serialization. */
export class BrowserLaunchError extends Error {
  readonly code: BrowserLaunchErrorCode;
  constructor(code: BrowserLaunchErrorCode, message: string) {
    super(`${message} [browser:${code}]`);
    this.name = "BrowserLaunchError";
    this.code = code;
  }
}

/** Extract only an allowlisted launch failure code; never returns arbitrary text. */
export function extractBrowserLaunchErrorCode(error: unknown): BrowserLaunchErrorCode | null {
  if (error instanceof BrowserLaunchError) return error.code;
  if (error !== null && typeof error === "object") {
    const code = "code" in error ? (error as { code?: unknown }).code : undefined;
    if (typeof code === "string" && BROWSER_LAUNCH_ERROR_CODES.has(code)) {
      return code as BrowserLaunchErrorCode;
    }
    const message = "message" in error ? (error as { message?: unknown }).message : undefined;
    if (typeof message === "string") {
      const match = /\[browser:([a-z_]{1,40})\]/.exec(message);
      if (match?.[1] && BROWSER_LAUNCH_ERROR_CODES.has(match[1])) {
        return match[1] as BrowserLaunchErrorCode;
      }
    }
  }
  return null;
}

/** The sign-in addresses an error names. Known names only; never other text of a remote error. */
export function closedSignInHosts(error: unknown): string[] {
  const words = new Set((error instanceof Error ? error.message : "").split(/[\s,;]+/));
  return Object.values(SIGN_IN_HOSTS).flat().filter((host) => words.has(host));
}

export type GeoAttemptOutcome =
  | "ok"
  | "invalid_url"
  | "http_429"
  | "http_4xx"
  | "http_5xx"
  | "http_other"
  | "timeout"
  | "proxy_timeout"
  | "proxy_connect"
  | "tls"
  | "dns"
  | "network"
  | "body_too_large"
  | "invalid_json"
  | "invalid_timezone"
  | "fetcher_error";

/** Safe structured diagnostic for a single exit-geo attempt. Never holds URLs,
 * proxy credentials, exit IPs, response bodies, or raw error messages. */
export interface GeoAttemptDiagnostic {
  readonly source: string;
  readonly index: number;
  readonly routed: boolean;
  readonly durationMs: number;
  readonly outcome: GeoAttemptOutcome;
  readonly httpStatus?: number;
  readonly errorCode?: string;
}

export interface FetchExitGeoOptions {
  readonly routed?: boolean;
  readonly onDiagnostic?: (entry: GeoAttemptDiagnostic) => void;
  /** The proxy itself is down or refuses the credentials, so no other address can answer. */
  readonly onProxyDown?: () => void;
}

export interface GeoProxyAgentOptions {
  readonly uri: string;
  readonly token?: string;
  readonly allowH2: false;
  readonly connect: { readonly family: 4; readonly timeout: number };
  readonly proxyTls: { readonly family: 4; readonly timeout: number };
  readonly requestTls: { readonly family: 4; readonly timeout: number };
}

/** Optional override for the Helium executable. */
const BROWSER_PATH_ENV = "POOL_BROWSER_EXECUTABLE";
const HELIUM_APP_BINARY = "Helium.app/Contents/MacOS/Helium";
// Chromium on macOS stores profiles by bundle ID, not by application name.
const HELIUM_MAC_DATA_DIR = path.join("Application Support", "net.imput.helium");

export interface ExitGeo {
  timezone: string;
  city: string | null;
  country: string | null;
}

export type GeoFetcher = (url: string) => Promise<unknown>;
export type VpnReader = (file: string) => Promise<VpnEvidence>;

const defaultVpnReader: VpnReader = (file) => readVpnEvidence(file, Date.now());

type GeoFetchResult =
  | { readonly outcome: "ok"; readonly payload: unknown; readonly httpStatus: number }
  | {
      readonly outcome: Exclude<GeoAttemptOutcome, "ok">;
      readonly payload: null;
      readonly httpStatus?: number;
      readonly errorCode?: string;
      /** True when the proxy itself is unreachable/timed out/rejected auth before any tunnel,
       * so retrying more geo URLs through the same broken proxy cannot succeed. */
      readonly fatalProxy?: boolean;
    };

const kGeoDetailed = Symbol("geoDetailedFetch");
type DetailedGeoFetcher = GeoFetcher & {
  [kGeoDetailed]?: (url: string) => Promise<GeoFetchResult>;
};

class GeoProxyConnectError extends Error {
  readonly code: string;
  constructor(code: string, cause?: unknown) {
    super("Proxy CONNECT failed.", cause !== undefined ? { cause } : undefined);
    this.name = "GeoProxyConnectError";
    this.code = code;
  }
}

function findGeoProxyConnectError(error: unknown): GeoProxyConnectError | null {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let visited = 0; pending.length > 0 && visited < 10; visited++) {
    const current = pending.shift();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    if (current instanceof GeoProxyConnectError) return current;
    if ("cause" in current && current.cause !== undefined) pending.push(current.cause);
  }
  return null;
}

function withGeoDispatchHooks(
  handler: Dispatcher.DispatchHandler,
  hooks: Dispatcher.DispatchHandler,
): Dispatcher.DispatchHandler {
  return new Proxy(handler, {
    get(target, key: keyof Dispatcher.DispatchHandler) {
      const hook = hooks[key];
      if (hook) return hook;
      const member = target[key];
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

function isTimeoutErrorCode(code: string): boolean {
  return (
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    code === "ETIMEDOUT" ||
    code === "REQUEST_DEADLINE"
  );
}

function geoSourceLabel(url: string): string {
  const known = DEFAULT_GEO_SOURCES.find((source) => source.url === url);
  return known ? known.id : "custom";
}

function classifyHttpStatus(statusCode: number): Exclude<GeoAttemptOutcome, "ok"> {
  if (statusCode === 429) return "http_429";
  if (statusCode >= 500 && statusCode < 600) return "http_5xx";
  if (statusCode >= 400 && statusCode < 500) return "http_4xx";
  return "http_other";
}

function proxyConnectCode(error: unknown): string | null {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let visited = 0; pending.length > 0 && visited < 8; visited++) {
    const current = pending.shift();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    const statusMatch = /^Proxy response \((\d{3})\) !== 200 when HTTP Tunneling$/.exec(current.message);
    if (statusMatch) {
      const status = Number(statusMatch[1]);
      if (status === 407) return "PROXY_CONNECT_AUTH";
      if (status === 502 || status === 503 || status === 504) return "PROXY_CONNECT_TRANSIENT";
      return "PROXY_CONNECT_REJECTED";
    }
    if (current.name === "ProxyConnectionError" || current.name === "SecureProxyConnectionError") {
      return "PROXY_CONNECT_FAILED";
    }
    if ("cause" in current && current.cause !== undefined) pending.push(current.cause);
  }
  return null;
}

function classifyGeoTransportError(
  error: unknown,
  timedOut: boolean,
  routed: boolean,
  proxyConnected: boolean,
  tunnelEstablished: boolean,
): { outcome: Exclude<GeoAttemptOutcome, "ok">; errorCode: string; fatalProxy?: boolean } {
  const proxyErr = findGeoProxyConnectError(error);
  if (proxyErr !== null) {
    if (proxyErr.code === "PROXY_CONNECT_AUTH") {
      return { outcome: "proxy_connect", errorCode: "PROXY_CONNECT_AUTH", fatalProxy: true };
    }
    if (proxyErr.code === "PROXY_CONNECT_TRANSIENT" || proxyErr.code === "PROXY_CONNECT_REJECTED") {
      // Proxy itself responded, so another geo host may still tunnel cleanly.
      return { outcome: "proxy_connect", errorCode: proxyErr.code, fatalProxy: false };
    }
    if (timedOut || isTimeoutErrorCode(proxyErr.code)) {
      const code = isTimeoutErrorCode(proxyErr.code) ? proxyErr.code : "UND_ERR_CONNECT_TIMEOUT";
      // Only fail fast when the TCP/TLS connection to the proxy itself never established.
      // If CONNECT was sent and waiting on the destination stalled, allow fallback to other geo hosts.
      return { outcome: "proxy_timeout", errorCode: code, fatalProxy: !proxyConnected };
    }
    return { outcome: "proxy_connect", errorCode: proxyErr.code, fatalProxy: !proxyConnected };
  }
  if (timedOut) {
    if (routed && !tunnelEstablished) {
      return {
        outcome: "proxy_timeout",
        errorCode: proxyConnected ? "UND_ERR_HEADERS_TIMEOUT" : "UND_ERR_CONNECT_TIMEOUT",
        fatalProxy: !proxyConnected,
      };
    }
    return { outcome: "timeout", errorCode: "REQUEST_DEADLINE" };
  }
  const connectCode = proxyConnectCode(error);
  if (connectCode !== null) {
    return {
      outcome: "proxy_connect",
      errorCode: connectCode,
      fatalProxy: connectCode === "PROXY_CONNECT_AUTH",
    };
  }
  const info = describeTransportError(error);
  if (info.category === "timeout" || isTimeoutErrorCode(info.code)) {
    if (routed && !tunnelEstablished) {
      return { outcome: "proxy_timeout", errorCode: info.code, fatalProxy: !proxyConnected };
    }
    return { outcome: "timeout", errorCode: info.code };
  }
  if (info.category === "tls") return { outcome: "tls", errorCode: info.code };
  if (info.category === "dns") return { outcome: "dns", errorCode: info.code };
  if (info.category === "connect") {
    return {
      outcome: routed ? "proxy_connect" : "network",
      errorCode: info.code,
      ...(routed && !proxyConnected ? { fatalProxy: true } : {}),
    };
  }
  return { outcome: "network", errorCode: info.code };
}

/** Build ProxyAgent options matching account-egress: clean origin URI, explicit
 * Basic auth token (supporting username-only/password-only), IPv4-only TLS/TCP
 * with bounded connect timeout (preventing undici's 10s default hang), and
 * HTTP/1.1 ALPN so proxies never fail on IPv6 or HTTP/2 upgrades. */
export function buildGeoProxyOptions(proxyUrl: string, timeoutMs = PROXY_GEO_TIMEOUT_MS): GeoProxyAgentOptions {
  const parsed = parseProxyUrl(proxyUrl);
  const clean = new URL(parsed.href);
  clean.username = "";
  clean.password = "";
  const token = parsed.username || parsed.password
    ? `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString("base64")}`
    : undefined;
  const tls = { family: 4 as const, timeout: timeoutMs };
  return {
    uri: clean.href,
    ...(token ? { token } : {}),
    allowH2: false,
    connect: { family: 4, timeout: timeoutMs },
    proxyTls: tls,
    requestTls: tls,
  };
}

function createGeoProxyAgent(
  proxyUrl: string,
  timeoutMs: number,
  callbacks?: { onProxyConnected?: () => void; onTunnelEstablished?: () => void },
): ProxyAgent {
  const options = buildGeoProxyOptions(proxyUrl, timeoutMs);
  return new ProxyAgent({
    ...options,
    clientFactory: (origin, opts) => new Pool(origin, {
      ...opts,
      connectTimeout: timeoutMs,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    }).compose((dispatch) => (request, handler) => {
      if (request.method !== "CONNECT") return dispatch(request, handler);
      return dispatch({ ...request, headersTimeout: timeoutMs }, withGeoDispatchHooks(handler, {
        onRequestStart(controller, context) {
          callbacks?.onProxyConnected?.();
          return handler.onRequestStart?.(controller, context);
        },
        onRequestUpgrade(controller, status, headers, socket) {
          if (status === 200) {
            callbacks?.onTunnelEstablished?.();
            return handler.onRequestUpgrade?.(controller, status, headers, socket);
          }
          socket.destroy();
          const code = status === 407
            ? "PROXY_CONNECT_AUTH"
            : [502, 503, 504].includes(status)
              ? "PROXY_CONNECT_TRANSIENT"
              : "PROXY_CONNECT_REJECTED";
          handler.onResponseError?.(controller, new GeoProxyConnectError(code));
        },
        onResponseError(controller, error) {
          const code = describeTransportError(error).code;
          handler.onResponseError?.(controller, new GeoProxyConnectError(code, error));
        },
      }));
    }),
  });
}

async function geoFetchDetailed(
  url: string,
  proxyUrl?: string,
  timeoutMs?: number,
  parse: (text: string) => unknown = JSON.parse,
): Promise<GeoFetchResult> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return { outcome: "invalid_url", payload: null };
  }
  if (target.hostname.startsWith("[") || target.username || target.password || !["http:", "https:"].includes(target.protocol)) {
    return { outcome: "invalid_url", payload: null };
  }
  const effectiveTimeout = timeoutMs ?? (proxyUrl ? PROXY_GEO_TIMEOUT_MS : DIRECT_GEO_TIMEOUT_MS);
  let proxyConnected = false;
  let tunnelEstablished = false;
  const dispatcher = proxyUrl
    ? createGeoProxyAgent(proxyUrl, effectiveTimeout, {
        onProxyConnected: () => { proxyConnected = true; },
        onTunnelEstablished: () => { tunnelEstablished = true; },
      })
    : new Agent({ connect: { family: 4, timeout: effectiveTimeout } });
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    void dispatcher.destroy().catch(() => {});
  }, effectiveTimeout);
  try {
    const res = await httpRequest(url, {
      method: "GET",
      dispatcher,
      signal: controller.signal,
      headersTimeout: effectiveTimeout,
      bodyTimeout: effectiveTimeout,
      headers: {
        accept: "application/json",
        "user-agent": "oxi-account-pool/browser-geo",
      },
    });
    if (res.statusCode !== 200) {
      res.body.on("error", () => {});
      res.body.destroy();
      return { outcome: classifyHttpStatus(res.statusCode), payload: null, httpStatus: res.statusCode };
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > GEO_MAX_BYTES) {
        res.body.on("error", () => {});
        res.body.destroy();
        return { outcome: "body_too_large", payload: null, httpStatus: res.statusCode };
      }
      chunks.push(Buffer.from(chunk));
    }
    try {
      const payload = parse(Buffer.concat(chunks).toString("utf8"));
      return { outcome: "ok", payload, httpStatus: res.statusCode };
    } catch {
      return { outcome: "invalid_json", payload: null, httpStatus: res.statusCode };
    }
  } catch (error) {
    const classified = classifyGeoTransportError(error, timedOut, Boolean(proxyUrl), proxyConnected, tunnelEstablished);
    return {
      outcome: classified.outcome,
      payload: null,
      errorCode: classified.errorCode,
      ...(classified.fatalProxy ? { fatalProxy: true } : {}),
    };
  } finally {
    clearTimeout(timer);
    await dispatcher.destroy();
  }
}

export function createGeoFetcher(proxyUrl?: string, timeoutMs?: number): GeoFetcher {
  const fn: DetailedGeoFetcher = async (url: string) => {
    const result = await geoFetchDetailed(url, proxyUrl, timeoutMs);
    return result.outcome === "ok" ? result.payload : null;
  };
  fn[kGeoDetailed] = (url: string) => geoFetchDetailed(url, proxyUrl, timeoutMs);
  return fn;
}

const defaultGeoFetcher: GeoFetcher = createGeoFetcher();

const storeTails = new Map<string, Promise<void>>();
/**
 * The lease port of a profile store. Linux hands out ports from 32768 and macOS from 49152 to outgoing
 * connections, and one stays taken for some time after its connection has closed. The lease stays below both.
 */
export const profileStorePort = (root: string) => 20000 + createHash("sha256").update(root).digest().readUInt32BE(0) % 12000;
async function withProfileStore<T>(root: string, action: () => Promise<T>): Promise<T> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const key = await realpath(root);
  const result = (storeTails.get(key) ?? Promise.resolve()).then(async () => {
    // Kernel-owned loopback lease: released even if a CLI/RPC process crashes.
    // Hash collisions or an occupied port only cause a bounded, closed failure.
    const port = profileStorePort(key);
    const deadline = Date.now() + 10000;
    const lock = createServer(socket => socket.destroy());
    while (true) {
      try {
        await new Promise<void>((resolve, reject) => {
          lock.once("error", reject);
          lock.listen({ port, host: "127.0.0.1", exclusive: true }, () => { lock.removeAllListeners("error"); resolve(); });
        });
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || Date.now() >= deadline) throw new BrowserLaunchError("profile_store_busy", "Browser profile store is busy; retry shortly.");
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    try { return await action(); }
    finally { await new Promise<void>(resolve => lock.close(() => resolve())); }
  });
  const tail = result.then(() => {}, () => {});
  storeTails.set(key, tail);
  return result.finally(() => { if (storeTails.get(key) === tail) storeTails.delete(key); });
}

/** Match one account by exact id, then email, then label (case-insensitive). */
export function resolveAccount(
  accounts: readonly BrowserAccount[],
  query: string,
): BrowserAccount {
  const needle = query.trim();
  if (needle === "") throw new Error("Account query must not be empty.");
  const byId = accounts.filter((account) => account.id === needle);
  if (byId.length === 1) return byId[0]!;
  const lower = needle.toLowerCase();
  const byEmail = accounts.filter(
    (account) => account.email !== null && account.email.toLowerCase() === lower,
  );
  const matches = byEmail.length > 0
    ? byEmail
    : accounts.filter((account) => account.label.toLowerCase() === lower);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(
      `Account query "${needle}" is ambiguous (${matches.length} matches); use the account id.`,
    );
  }
  throw new Error(`Account not found: ${needle}`);
}

/** The value itself when it names a timezone this machine knows. */
export function ianaTimezone(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 128 || !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)*$/.test(value)) return null;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); } catch { return null; }
  return value;
}

/** The timezone of a country, or null when its clocks differ between regions within the coming year. */
export function countryTimezone(country: string, now = Date.now()): string | null {
  let zones: readonly string[] = [];
  try {
    const locale = new Intl.Locale(`und-${country}`) as Intl.Locale & { getTimeZones?: () => string[]; timeZones?: string[] };
    zones = locale.getTimeZones?.() ?? locale.timeZones ?? [];
  } catch { return null; }
  const [first, ...others] = zones;
  if (first === undefined) return null;
  const clock = (timeZone: string) => {
    const format = new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longOffset", hour: "numeric" });
    return (at: number) => format.formatToParts(at).find((part) => part.type === "timeZoneName")?.value;
  };
  const expected = clock(first);
  for (const zone of others) {
    const offset = clock(zone);
    for (let week = 0; week <= 52; week++) {
      const at = now + week * 7 * 86_400_000;
      if (offset(at) !== expected(at)) return null;
    }
  }
  return first;
}

/** Parse and strictly validate an exit geo payload (fail-closed on IANA timezone). */
export function parseExitGeo(payload: unknown): ExitGeo | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  if (record.success === false || record.error === true) return null;
  let timezone: unknown = record.timezone;
  if (timezone !== null && typeof timezone === "object" && !Array.isArray(timezone)) {
    timezone = (timezone as Record<string, unknown>).id;
  }
  const valid = ianaTimezone(timezone);
  if (valid === null) return null;
  const country = typeof record.country_code === "string"
    ? record.country_code
    : typeof record.country === "string"
      ? record.country
      : null;
  return {
    timezone: valid,
    city: typeof record.city === "string" ? record.city : null,
    country,
  };
}

/** Fetch the current exit IP geo record with fallback across verified HTTPS sources;
 * returns null on failure (never throws). */
export async function fetchExitGeo(
  fetcher: GeoFetcher = defaultGeoFetcher,
  urlOrUrls?: string | readonly string[],
  options?: FetchExitGeoOptions,
): Promise<ExitGeo | null> {
  const envUrl = process.env[GEO_URL_ENV]?.trim();
  const candidates: readonly string[] =
    typeof urlOrUrls === "string"
      ? [urlOrUrls]
      : Array.isArray(urlOrUrls)
        ? urlOrUrls
        : envUrl
          ? [envUrl]
          : DEFAULT_GEO_SOURCES.map((source) => source.url);
  const routed = options?.routed ?? false;
  const detailed = (fetcher as DetailedGeoFetcher)[kGeoDetailed];
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    const source = geoSourceLabel(candidate);
    const started = Date.now();
    try {
      if (detailed) {
        const result = await detailed(candidate);
        const durationMs = Math.max(0, Date.now() - started);
        if (result.outcome !== "ok") {
          options?.onDiagnostic?.({
            source,
            index,
            routed,
            durationMs,
            outcome: result.outcome,
            ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
            ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
          });
          if (result.fatalProxy) { options?.onProxyDown?.(); return null; }
          continue;
        }
        const parsed = parseExitGeo(result.payload);
        if (parsed !== null) {
          options?.onDiagnostic?.({
            source,
            index,
            routed,
            durationMs,
            outcome: "ok",
            httpStatus: result.httpStatus,
          });
          return parsed;
        }
        options?.onDiagnostic?.({
          source,
          index,
          routed,
          durationMs,
          outcome: "invalid_timezone",
          httpStatus: result.httpStatus,
        });
        continue;
      }
      const payload = await fetcher(candidate);
      const durationMs = Math.max(0, Date.now() - started);
      const parsed = parseExitGeo(payload);
      if (parsed !== null) {
        options?.onDiagnostic?.({ source, index, routed, durationMs, outcome: "ok" });
        return parsed;
      }
      options?.onDiagnostic?.({ source, index, routed, durationMs, outcome: "invalid_timezone" });
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - started);
      const info = describeTransportError(error);
      options?.onDiagnostic?.({
        source,
        index,
        routed,
        durationMs,
        outcome: "fetcher_error",
        errorCode: info.code,
      });
    }
  }
  return null;
}

/** Helium executable candidates: env override, then platform defaults. */
export function browserExecutableCandidates(
  platformName: NodeJS.Platform = currentPlatform(),
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const override = env[BROWSER_PATH_ENV];
  const out: string[] = override ? [override] : [];
  if (platformName === "darwin") {
    out.push(
      path.join("/Applications", HELIUM_APP_BINARY),
      path.join(home, "Applications", HELIUM_APP_BINARY),
    );
  } else if (platformName === "win32") {
    const bases = [process.env["LOCALAPPDATA"], process.env["ProgramFiles"]]
      .filter((value): value is string => typeof value === "string" && value !== "");
    for (const base of bases) out.push(path.join(base, "Helium", "Application", "Helium.exe"));
  } else {
    out.push("/usr/bin/helium", "/usr/local/bin/helium");
  }
  return out;
}

/** Helium user-data root (native profile store). */
export function heliumDataRoot(
  platformName: NodeJS.Platform = currentPlatform(),
  home: string = homedir(),
): string {
  if (platformName === "darwin") return path.join(home, "Library", HELIUM_MAC_DATA_DIR);
  if (platformName === "win32") {
    return path.join(process.env["LOCALAPPDATA"] ?? path.join(home, "AppData", "Local"), "Helium");
  }
  return path.join(home, ".config", "helium");
}

/** Human-readable native profile name: "<Provider> · <email-or-label>". */
export function profileNameFor(account: BrowserAccount): string {
  const title = PROVIDER_TITLE[account.provider] ?? account.provider;
  return `${title} · ${account.email ?? account.label}`;
}

interface RegistryEntry {
  profileDirectory: string;
  profileName: string;
  createdAt: number;
  isolated?: boolean;
  sessionRestoreConfigured?: true;
}

type Registry = Record<string, RegistryEntry>;

async function readObject(file: string, maxBytes = 4 * 1024 * 1024): Promise<Record<string, unknown>> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error("Invalid browser state file.");
    const buffer = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size <= maxBytes) {
      const result = await handle.read(buffer, size, buffer.length - size, null);
      if (result.bytesRead === 0) break;
      size += result.bytesRead;
    }
    if (size > maxBytes) throw new Error("Browser state file exceeds size limit.");
    const parsed: unknown = JSON.parse(buffer.subarray(0, size).toString("utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid browser state object.");
    return parsed as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("Cannot read browser state safely; existing bindings were preserved.");
  } finally { await handle?.close(); }
}

async function readRegistry(file: string): Promise<Registry> {
  const parsed = await readObject(file, 1024 * 1024);
  const seen = new Set<string>();
  for (const entry of Object.values(parsed)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid browser registry entry.");
    const e = entry as RegistryEntry;
    if (!/^Profile [1-9]\d{0,6}$/.test(e.profileDirectory) || typeof e.profileName !== "string" || e.profileName.length > 1024 || !Number.isFinite(e.createdAt) || (e.isolated !== undefined && e.isolated !== true) || (e.sessionRestoreConfigured !== undefined && e.sessionRestoreConfigured !== true)) throw new Error("Invalid browser registry binding.");
    if (seen.has(e.profileDirectory)) throw new Error("Duplicate browser profile binding; refusing account mixing.");
    seen.add(e.profileDirectory);
  }
  return parsed as Registry;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
}

/** Chromium's restore switch only applies at process startup. Configure each
 * managed profile once while closed, including profiles selected later in its picker. */
async function prepareSessionRestore(options: EnsureProfileOptions, assertClosed: () => Promise<void>): Promise<void> {
  const registry = await readRegistry(options.registryFile);
  for (const entry of Object.values(registry)) {
    if (entry.isolated || entry.sessionRestoreConfigured) continue;
    const directory = path.join(options.heliumRoot, entry.profileDirectory);
    await requireDirectory(directory);
    const file = path.join(directory, "Preferences");
    const prefs = await readObject(file);
    const session = prefs.session === undefined ? {} : prefs.session;
    if (!session || typeof session !== "object" || Array.isArray(session)) throw new Error("Invalid browser session preferences; originals preserved.");
    await assertClosed();
    await writeJsonAtomic(file, { ...prefs, session: { ...session, restore_on_startup: 1 } });
    // Publish only after the preference write succeeds; interrupted setup retries.
    // Later user changes to startup behavior must not be overwritten.
    entry.sessionRestoreConfigured = true;
    await writeJsonAtomic(options.registryFile, registry);
  }
}

/** Next free "Profile N" directory name (Default counts as taken). */
export function nextProfileDirectory(existingDirs: readonly string[]): string {
  let max = 0;
  for (const dir of existingDirs) {
    const match = /^Profile (\d+)$/.exec(dir);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `Profile ${max + 1}`;
}

async function listHeliumProfileDirs(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && (entry.name === "Default" || /^Profile \d+$/.test(entry.name)))
      .map((entry) => entry.name);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

const execFileAsync = promisify(execFile);

/** Match an exact executable followed by its optional command-line arguments. */
export function browserProcessPattern(executable: string): string {
  return executable.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([[:space:]]|$)";
}

/** Exclude only a positively identified managed routed root. Unknown/unmanaged
 * processes remain blockers for the shared root, including default launches. */
export function browserProcessUsesRoot(command:string,root:string,shared=false):boolean{
  const escape=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const argument="(?:^|[ \t])--user-data-dir(?:=|[ \t]+)";
  const boundary="(?:[ \t]|$)";
  if(new RegExp(argument+escape(root)+boundary).test(command))return true;
  if(!shared)return false;
  const routed=new RegExp(argument+escape(path.join(root,'Pool Routed Accounts'))+"/[a-f0-9-]{36}"+boundary,'i');
  return !routed.test(command);
}

export async function listRunningHelium(executable = path.join("/Applications", HELIUM_APP_BINARY), root?:string, shared=false): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync("pgrep", ["-f", "--", browserProcessPattern(executable)], {timeout:2000,maxBuffer:65536});
    const pids=stdout.split("\n").map(line=>Number(line.trim())).filter(pid=>Number.isSafeInteger(pid)&&pid>0);
    if(!root||!pids.length)return pids;
    const processes=await execFileAsync('ps',['-ww','-p',pids.join(','),'-o','pid=,command='],{timeout:2000,maxBuffer:65536});
    return processes.stdout.split('\n').flatMap(line=>{
      const match=/^\s*(\d+)\s+(.+)$/.exec(line);
      return match&&pids.includes(Number(match[1]))&&browserProcessUsesRoot(match[2]!,root,shared)?[Number(match[1])]:[];
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 1) return [];
    throw new Error("Cannot inspect running browser processes; refusing an unverified timezone handoff.");
  }
}

export interface EnsureProfileOptions {
  heliumRoot: string;
  registryFile: string;
}

/** Sync every registry entry into Helium's Local State info_cache.
 *  Helium rewrites Local State live, so call this only while it is closed;
 *  this also self-heals profiles that were created while it was running. */
export async function syncLocalStateProfiles(
  heliumRoot: string,
  entries: readonly RegistryEntry[],
): Promise<void> {
  const localStateFile = path.join(heliumRoot, "Local State");
  const localState = await readObject(localStateFile);
  const profile =
    localState["profile"] !== null &&
    typeof localState["profile"] === "object" &&
    !Array.isArray(localState["profile"])
      ? { ...(localState["profile"] as Record<string, unknown>) }
      : {};
  const cache =
    profile["info_cache"] !== null &&
    typeof profile["info_cache"] === "object" &&
    !Array.isArray(profile["info_cache"])
      ? { ...(profile["info_cache"] as Record<string, unknown>) }
      : {};
  for (const entry of entries) {
    const existing = cache[entry.profileDirectory];
    cache[entry.profileDirectory] = {
      ...(existing !== null && typeof existing === "object" && !Array.isArray(existing)
        ? (existing as Record<string, unknown>)
        : {}),
      name: entry.profileName,
      is_using_default_name: false,
    };
  }
  profile["info_cache"] = cache;
  localState["profile"] = profile;
  await writeJsonAtomic(localStateFile, localState);
}

/** Create the account's native Helium profile on first use; idempotent. */
export async function ensureProfile(
  account: BrowserAccount,
  options: EnsureProfileOptions,
): Promise<RegistryEntry> {
  return withProfileStore(options.heliumRoot, () => ensureProfileLocked(account, options));
}

async function ensureProfileLocked(
  account: BrowserAccount,
  options: EnsureProfileOptions,
): Promise<RegistryEntry> {
  const registry = await readRegistry(options.registryFile);
  const existing = registry[account.id];
  if (existing !== undefined) {
    if (existing.isolated) throw new Error("Close Helium once to migrate the account profiles together.");
    await requireDirectory(path.join(options.heliumRoot, existing.profileDirectory));
    const updated = { ...existing, profileName: profileNameFor(account) };
    if (existing.profileName !== updated.profileName) {
      registry[account.id] = updated;
      await syncLocalStateProfiles(options.heliumRoot, [updated]);
      await writeJsonAtomic(options.registryFile, registry);
    }
    return updated;
  }
  const state = await readObject(path.join(options.heliumRoot, "Local State"));
  const cache = nativeProfileCache(state);
  const profileDirectory = nextProfileDirectory([
    ...await listHeliumProfileDirs(options.heliumRoot), ...Object.keys(cache),
    ...Object.values(registry).map(e => e.profileDirectory),
  ]);
  const name = profileNameFor(account);
  const entry: RegistryEntry = { profileDirectory, profileName: name, createdAt: Date.now() };
  const directory = path.join(options.heliumRoot, profileDirectory);
  // Exclusive allocation: even an orphan from a failed write is never reused.
  await mkdir(directory, { mode: 0o700 });
  await writeJsonAtomic(path.join(directory, "Preferences"), { profile: { name } });
  await syncLocalStateProfiles(options.heliumRoot, [entry]);
  registry[account.id] = entry;
  await writeJsonAtomic(options.registryFile, registry);
  return entry;
}

function nativeProfileCache(state: Record<string, unknown>): Record<string, unknown> {
  const profile = state.profile;
  if (profile === undefined) return {};
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) throw new Error("Invalid native profile state.");
  const cache = (profile as Record<string, unknown>).info_cache;
  if (cache === undefined) return {};
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) throw new Error("Invalid native profile cache.");
  return cache as Record<string, unknown>;
}

async function requireDirectory(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Missing or unsafe browser profile directory; originals preserved.");
}

/** Called only while all native and legacy account browsers are closed.
 * A durable destination plan plus an opaque completed copy permits retry after
 * any write failure. No source profile is removed or overwritten.
 */
async function migrateToNative(options: EnsureProfileOptions, assertClosed: () => Promise<void>): Promise<void> {
  const { heliumRoot, registryFile } = options;
  const registry = await readRegistry(registryFile);
  if (!Object.values(registry).some(e => e.isolated)) return;
  const stateFile = path.join(heliumRoot, "Local State");
  const state = await readObject(stateFile), cache = { ...nativeProfileCache(state) };
  const planFile = path.join(path.dirname(registryFile), "native-migration-plan.json");
  const plan = await readRegistry(planFile) as Record<string, RegistryEntry & { sourceDirectory?: string }>;
  for (const [id, item] of Object.entries(plan)) {
    const original = registry[id];
    if (!original || !/^Profile [1-9]\d{0,6}$/.test(item.sourceDirectory ?? "") || original.createdAt !== item.createdAt ||
        original.profileDirectory !== (original.isolated ? item.sourceDirectory : item.profileDirectory)) {
      throw new Error("Native migration plan does not match the profile registry; originals preserved.");
    }
  }
  // Exact pre-migration metadata snapshots stay private alongside the registry.
  for (const [source, backup] of [[registryFile, "registry.before-native.json"], [stateFile, "local-state.before-native.json"]]) {
    try { await copyFile(source!, path.join(path.dirname(registryFile), backup!), constants.COPYFILE_EXCL); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST" && !(source === stateFile && (e as NodeJS.ErrnoException).code === "ENOENT")) throw e; }
  }
  const replacements = new Map<string, string>();
  for (const [id, entry] of Object.entries(registry)) {
    if (!entry.isolated) continue;
    const sourceRoot = isolatedRoot(heliumRoot, entry.profileDirectory);
    await requireDirectory(path.join(heliumRoot, "Pool Accounts"));
    await requireDirectory(sourceRoot);
    const source = path.join(sourceRoot, entry.profileDirectory);
    await requireDirectory(source);
    const sourceState = await readObject(path.join(sourceRoot, "Local State"));
    if (!isDeepStrictEqual(state.os_crypt, sourceState.os_crypt)) {
      throw new Error("Browser encryption settings differ; profile migration was not attempted.");
    }
    let item = plan[id];
    if (!item) {
      const directory = nextProfileDirectory([
        ...await listHeliumProfileDirs(heliumRoot), ...Object.keys(cache),
        ...Object.values(registry).map(e => e.profileDirectory), ...Object.values(plan).map(e => e.profileDirectory),
      ]);
      item = { profileDirectory: directory, profileName: entry.profileName, createdAt: entry.createdAt, sourceDirectory: entry.profileDirectory };
      plan[id] = item;
      await writeJsonAtomic(planFile, plan);
    }
    const destination = path.join(heliumRoot, item.profileDirectory);
    const receipt = { accountId: id, createdAt: entry.createdAt, sourceDirectory: entry.profileDirectory };
    let complete = false;
    try {
      await requireDirectory(destination);
      if (!isDeepStrictEqual(await readObject(path.join(destination, ".pool-native-origin.json")), receipt)) {
        throw new Error("Native migration destination is already occupied; original profiles preserved.");
      }
      complete = true;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (!complete) {
      await assertClosed();
      const stage = path.join(heliumRoot, `.pool-native-${randomUUID()}`);
      try {
        await cp(source, stage, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
        await assertClosed();
        await writeJsonAtomic(path.join(stage, ".pool-native-origin.json"), receipt);
        // The store lease and closed-browser prerequisite exclude cooperating writers.
        // Refuse a newly occupied destination rather than replacing it.
        try { await lstat(destination); throw new Error("Native migration destination became occupied."); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        await rename(stage, destination);
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    const sourceInfo = nativeProfileCache(sourceState)[entry.profileDirectory];
    cache[item.profileDirectory] = {
      ...(sourceInfo && typeof sourceInfo === "object" && !Array.isArray(sourceInfo) ? sourceInfo : {}),
      name: entry.profileName, is_using_default_name: false,
    };
    const oldInfo = cache[entry.profileDirectory];
    if (oldInfo && typeof oldInfo === "object" && (oldInfo as Record<string, unknown>).name === entry.profileName) {
      delete cache[entry.profileDirectory]; replacements.set(entry.profileDirectory, item.profileDirectory);
    }
    registry[id] = { profileDirectory: item.profileDirectory, profileName: entry.profileName, createdAt: entry.createdAt };
  }
  const profile: Record<string, unknown> = { ...((state.profile ?? {}) as Record<string, unknown>), info_cache: cache };
  if (typeof profile.last_used === "string") profile.last_used = replacements.get(profile.last_used) ?? profile.last_used;
  if (Array.isArray(profile.last_active_profiles)) profile.last_active_profiles = [...new Set(profile.last_active_profiles.map(p => typeof p === "string" ? replacements.get(p) ?? p : p))];
  await assertClosed();
  await writeJsonAtomic(stateFile, { ...state, profile });
  await writeJsonAtomic(registryFile, registry);
}

export interface ExitTimezoneOptions {
  provider: string;
  proxyUrl?: string | undefined;
  /** Set by the operator for this exit. The exit is still checked, and nothing overrides the value. */
  timezone?: string | undefined;
  fetcher?: GeoFetcher | undefined;
  /** Limit of each attempt. */
  geoTimeoutMs?: number | undefined;
  /** Test seams for the public addresses. */
  geoUrls?: readonly string[] | undefined;
  traceUrls?: readonly string[] | undefined;
  signInHosts?: readonly string[] | undefined;
  onGeoDiagnostic?: ((entry: GeoAttemptDiagnostic) => void) | undefined;
  logGeo?: ((line: string) => void) | undefined;
}

/** The country a provider's own address reports for the caller. */
function parseTrace(text: string): string {
  const country = /^loc=([A-Z]{2})$/m.exec(text)?.[1];
  if (!country || country === "XX") throw new Error("No country in the answer.");
  return country;
}

/** The timezone of the exit, or a named refusal. A browser never starts with a guessed one. */
export async function resolveExitTimezone(options: ExitTimezoneOptions): Promise<string> {
  const diagnostics: GeoAttemptDiagnostic[] = [];
  const routed = Boolean(options.proxyUrl);
  const record = (entry: GeoAttemptDiagnostic) => { diagnostics.push(entry); options.onGeoDiagnostic?.(entry); };
  let proxyDown = false;
  const explicit = options.timezone === undefined ? null : ianaTimezone(options.timezone);
  const geo = explicit !== null ? null : await fetchExitGeo(
    options.fetcher ?? (options.proxyUrl ? createGeoFetcher(options.proxyUrl, options.geoTimeoutMs) : defaultGeoFetcher),
    options.geoUrls,
    { routed, onDiagnostic: record, onProxyDown: () => { proxyDown = true; } },
  );
  let timezone = geo?.timezone ?? null, country: string | null = null, reached = false;
  // The services may be closed on this exit while its provider is open.
  if (timezone === null && options.proxyUrl && !proxyDown) {
    const urls = options.traceUrls ?? PROVIDER_TRACE_URLS[options.provider] ?? [];
    for (const url of urls) {
      const started = Date.now();
      const result = await geoFetchDetailed(url, options.proxyUrl, options.geoTimeoutMs, parseTrace);
      record({
        source: "provider", index: diagnostics.length, routed, durationMs: Math.max(0, Date.now() - started),
        outcome: result.outcome === "invalid_json" ? "invalid_timezone" : result.outcome,
        ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
        ...(result.outcome !== "ok" && result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
      });
      if (result.httpStatus !== undefined) reached = true;
      if (result.outcome === "ok") { country = result.payload as string; break; }
      if (result.fatalProxy || result.outcome === "proxy_timeout") break;
    }
    if (explicit !== null && (reached || urls.length === 0)) timezone = explicit;
    else if (country !== null) timezone = countryTimezone(country);
  }
  if (explicit !== null && !options.proxyUrl) timezone = explicit;
  if (timezone === null || diagnostics.some((entry) => entry.outcome !== "ok")) {
    const log = options.logGeo ?? ((line: string) => console.warn(line));
    log(`[account-pool:browser-geo] ${JSON.stringify({ routed, ok: timezone !== null, attempts: diagnostics })}`);
  }
  if (timezone !== null) return timezone;
  if (country !== null) {
    throw new BrowserLaunchError(
      "exit_timezone_ambiguous",
      `The exit is in ${country}, which has several timezones; refusing to guess one for a guarded account browser.`,
    );
  }
  if (routed && diagnostics.length > 0) {
    if (diagnostics.some((entry) => entry.outcome === "proxy_timeout")) {
      throw new BrowserLaunchError(
        "proxy_connect_timeout",
        "Assigned account proxy timed out while determining exit IP timezone; refusing to open a guarded account browser.",
      );
    }
    if (diagnostics.some((entry) => entry.errorCode === "PROXY_CONNECT_AUTH")) {
      throw new BrowserLaunchError(
        "proxy_auth_failed",
        "Assigned account proxy rejected authentication while determining exit IP timezone; refusing to open a guarded account browser.",
      );
    }
    if (diagnostics.every((entry) => entry.errorCode === "PROXY_CONNECT_REJECTED")) {
      throw new BrowserLaunchError(
        "exit_refused",
        "The assigned exit refused every address, including the provider's own; refusing to open a guarded account browser.",
      );
    }
    if (diagnostics.every((entry) => entry.outcome === "proxy_connect")) {
      throw new BrowserLaunchError(
        "proxy_unreachable",
        "Assigned account proxy is unreachable while determining exit IP timezone; refusing to open a guarded account browser.",
      );
    }
  }
  throw new BrowserLaunchError(
    "exit_geo_unavailable",
    "Cannot determine the exit IP timezone; refusing to open a guarded account with a mismatched browser timezone.",
  );
}

/**
 * The check of an assigned exit before a browser starts: it admits the sign-in
 * addresses of the provider, and its timezone is known. Returns the timezone.
 */
export async function checkBrowserExit(options: ExitTimezoneOptions): Promise<string> {
  const { proxyUrl } = options;
  const timezone = resolveExitTimezone(options);
  if (!proxyUrl) return timezone;
  timezone.catch(() => undefined); // Reported below, unless closed addresses explain more.
  const hosts = options.signInHosts ?? SIGN_IN_HOSTS[options.provider] ?? [];
  const answers = await Promise.all(hosts.map((host) => geoFetchDetailed(`https://${host}/`, proxyUrl, options.geoTimeoutMs, () => null)));
  // Only a refusal of the exit itself counts. A failure behind an open tunnel may pass by the next request.
  const closed = hosts.filter((_, index) => {
    const answer = answers[index]!;
    return answer.outcome !== "ok" && answer.errorCode === "PROXY_CONNECT_REJECTED";
  });
  if (closed.length > 0) {
    throw new BrowserLaunchError("exit_hosts_closed", `The assigned exit does not admit addresses the sign-in needs: ${closed.join(", ")}`);
  }
  return timezone;
}

export interface OpenAccountBrowserOptions extends Omit<ExitTimezoneOptions, "provider"> {
  accounts: readonly BrowserAccount[];
  query: string;
  routedAccountIds?:readonly string[]|undefined;
  /** An exit on the pool server, reached through a private socket here. The server has read its timezone. */
  exit?: { key: string; socketPath: string; timezone: string } | undefined;
  url?: string | undefined;
  dataDir: string;
  pluginId: string;
  vpnStatusFile?: string | null;
  heliumRoot?: string | undefined;
  readVpn?: VpnReader | undefined;
  listRunning?: (() => Promise<number[]>) | undefined;
  spawnImpl?: typeof spawn | undefined;
  exists?: ((file: string) => boolean) | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  platformName?: NodeJS.Platform | undefined;
  settleMs?: number | undefined;
  transportImpl?: ((options: TransportLaunch) => Promise<void>) | undefined;
}

export interface OpenAccountBrowserResult {
  accountId: string;
  provider: string;
  label: string;
  profileName: string;
  profileDirectory: string;
  profileDir: string;
  timezone: string | null;
  url: string;
  guarded: boolean;
}

export async function openAccountBrowser(
  options: OpenAccountBrowserOptions,
): Promise<OpenAccountBrowserResult> {
  let root = options.heliumRoot ?? heliumDataRoot(options.platformName ?? currentPlatform());
  const selected=resolveAccount(options.accounts,options.query);
  if(options.exit&&options.proxyUrl)throw new Error('Choose one account browser exit.');
  const routed=Boolean(options.proxyUrl||options.exit);
  if(!routed&&options.routedAccountIds?.includes(selected.id))throw new BrowserLaunchError('proxy_required','Assigned account browser proxy is required.');
  if(!routed)options={...options,accounts:options.accounts.filter(a=>!options.routedAccountIds?.includes(a.id))};
  if(routed){
    const account=selected;
    const proxyUrl=options.proxyUrl?parseProxyUrl(options.proxyUrl).href:undefined;
    root=path.join(root,'Pool Routed Accounts',account.id);
    options={...options,proxyUrl,accounts:[account],dataDir:path.join(options.dataDir,'account-browser-routes',account.id)};
  }
  return withProfileStore(root, async () => openAccountBrowserLocked({ ...options, heliumRoot: await realpath(root) }));
}

async function openAccountBrowserLocked(
  options: OpenAccountBrowserOptions,
): Promise<OpenAccountBrowserResult> {
  if ((options.platformName ?? currentPlatform()) === "win32") throw new BrowserLaunchError("unsupported_host_os", "Account browser transport currently requires macOS or Linux.");
  const account = resolveAccount(options.accounts, options.query);
  const routed = Boolean(options.proxyUrl || options.exit);
  // Native switching can reach any account without calling Pooler again.
  const guarded = true;
  if (guarded) {
    const file = options.vpnStatusFile ??
      path.join(homedir(), ".local", "state", "vpnks", "vpn-state.json");
    const evidence = await (options.readVpn ?? defaultVpnReader)(file);
    if (evidence.state !== "connected" || evidence.assurance !== "verified_ipv4") {
      throw new BrowserLaunchError(
        "vpn_unverified",
        `Refusing to open a browser for ${account.provider}: VPN evidence is "${evidence.assurance}" (${evidence.reason}). ` +
          "Bring the VPN guard to verified_ipv4 before opening the shared account browser.",
      );
    }
  }
  const timezone = options.exit ? ianaTimezone(options.exit.timezone) : await checkBrowserExit({ ...options, provider: account.provider });
  if (timezone === null) throw new BrowserLaunchError("exit_geo_unavailable", "The exit timezone is not valid on this machine.");
  const exists = options.exists ?? existsSync;
  const executable = browserExecutableCandidates(
    options.platformName ?? currentPlatform(),
    undefined,
    options.env ?? process.env,
  ).find((candidate) => exists(candidate));
  if (executable === undefined) {
    throw new BrowserLaunchError(
      "helium_missing",
      "Helium executable not found. Install it once (`brew install --cask helium-browser`) " +
        `or set ${BROWSER_PATH_ENV} to a Chromium-family binary.`,
    );
  }
  const heliumRoot = options.heliumRoot ?? heliumDataRoot(options.platformName ?? currentPlatform());
  const profileStore = path.join(options.dataDir, "plugins", options.pluginId, "browser-profiles");
  const registryFile = path.join(profileStore, "registry.json");
  const url = safeBrowserUrl(options.url ?? "about:blank");
  const root = heliumRoot;
  const socketPath = path.join(tmpdir(), `bb-pool-${createHash("sha256").update(root).digest("hex").slice(0, 24)}.sock`);
  let registry = await readRegistry(registryFile);
  let entry = registry[account.id];
  const selectable=()=>Object.entries(registry).filter(([id,e])=>!e.isolated&&(routed||!options.routedAccountIds?.includes(id))).map(([,e])=>e);
  const launchFor = (selected: RegistryEntry): TransportLaunch => ({
    root, socketPath, executable, ...(options.proxyUrl?{proxyUrl:options.proxyUrl}:{}),...(options.exit?{exitSocket:options.exit.socketPath}:{}),
    routeKey:createHash("sha256").update(JSON.stringify([options.exit?`exit ${options.exit.key}`:options.proxyUrl??null,selectable().map(e=>e.profileDirectory).sort()])).digest("hex"),profileDirectory: selected.profileDirectory,
    profileDirectories: selectable().map(e => e.profileDirectory),
    timezone, url, settleMs: options.settleMs ?? 800, env: options.env ?? process.env,
  });
  if (entry && !entry.isolated && !options.transportImpl && !options.spawnImpl) {
    await requireDirectory(path.join(root, entry.profileDirectory));
    try {
      if (await handoffBrowser(launchFor(entry))) return browserResult(account, entry, root, timezone, url, guarded);
    } catch (e) {
      if (e instanceof Error && /^Close this account browser/.test(e.message)) throw new BrowserLaunchError("close_browser_first", e.message);
      if ((e as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw e;
    }
  }
  // A native or older isolated process may be writing either side of migration.
  // Never join it without the current shared supervisor capability.
  const assertClosed = async () => {
    const running = await (options.listRunning ?? (() => listRunningHelium(executable,root,!routed)))();
    if (running.length) throw new BrowserLaunchError("helium_running", "Helium is running without a live transport supervisor for this profile. Close Helium once before updating the shared profile list.");
  };
  await assertClosed();
  await migrateToNative({ heliumRoot, registryFile }, assertClosed);
  // Register the full account list while Local State is closed, so switching
  // does not depend on which account happened to be opened first.
  for (const current of options.accounts) {
    await assertClosed();
    await ensureProfileLocked(current, { heliumRoot, registryFile });
  }
  await prepareSessionRestore({ heliumRoot, registryFile }, assertClosed);
  registry = await readRegistry(registryFile);
  entry = registry[account.id]!;
  await assertClosed();
  await syncLocalStateProfiles(root, selectable());
  if(!routed&&options.routedAccountIds?.length){
    const blocked=new Set(options.routedAccountIds.flatMap(id=>registry[id]?[registry[id]!.profileDirectory]:[]));
    const file=path.join(root,'Local State'),state=await readObject(file),cache=nativeProfileCache(state);
    for(const directory of blocked)delete cache[directory];
    const profile=state.profile as Record<string,unknown>;
    profile.info_cache=cache;
    if(typeof profile.last_used==='string'&&blocked.has(profile.last_used))profile.last_used=entry.profileDirectory;
    if(Array.isArray(profile.last_active_profiles))profile.last_active_profiles=profile.last_active_profiles.filter(p=>!blocked.has(p));
    await writeJsonAtomic(file,state);
  }
  const launch = launchFor(entry);
  await removeStaleBrowserSocket(socketPath);
  if (options.transportImpl) await options.transportImpl(launch);
  else if (options.spawnImpl) {
    // Hermetic launch adapter used by profile/CLI tests. Production always uses the supervisor.
    const child = options.spawnImpl(executable, [`--user-data-dir=${root}`, `--profile-directory=${entry.profileDirectory}`, url], {
      detached: true, stdio: "ignore", env: { ...launch.env, ...(timezone ? { TZ: timezone } : {}) },
    });
    await waitForLaunch(child, launch.settleMs, false);
  } else await startBrowserTransport(launch);
  return browserResult(account, entry, root, timezone, url, guarded);
}

export function safeBrowserUrl(value: string): string {
  if (value === "about:blank") return value;
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || value.length > 8192) throw new Error("Browser URL must use HTTPS without embedded credentials.");
  return parsed.href;
}

function isolatedRoot(heliumRoot: string, directory: string): string {
  return path.join(heliumRoot, "Pool Accounts", directory);
}

function browserResult(account: BrowserAccount, entry: RegistryEntry, root: string, timezone: string | null, url: string, guarded: boolean): OpenAccountBrowserResult {
  return {
    accountId: account.id,
    provider: account.provider,
    label: account.label,
    profileName: entry.profileName,
    profileDirectory: entry.profileDirectory,
    profileDir: path.join(root, entry.profileDirectory),
    timezone,
    url,
    guarded,
  };
}

export interface BrowserProfileInfo {
  accountId: string;
  provider: string;
  label: string;
  email: string | null;
  profileName: string;
  profileDirectory: string;
  profileDir: string;
  exists: boolean;
  updatedAt: number | null;
}

/** Registry view: every pool account and the state of its Helium profile. */
export async function listBrowserProfiles(options: {
  accounts: readonly BrowserAccount[];
  routedAccountIds?:readonly string[]|undefined;
  dataDir: string;
  pluginId: string;
  heliumRoot?: string | undefined;
}): Promise<BrowserProfileInfo[]> {
  const heliumRoot = options.heliumRoot ?? heliumDataRoot();
  const registry = await readRegistry(
    path.join(options.dataDir, "plugins", options.pluginId, "browser-profiles", "registry.json"),
  );
  const rows: BrowserProfileInfo[] = [];
  for (const account of options.accounts) {
    const routed=options.routedAccountIds?.includes(account.id);
    const accountRoot=routed?path.join(heliumRoot,'Pool Routed Accounts',account.id):heliumRoot;
    const accountRegistry=routed?await readRegistry(path.join(options.dataDir,'account-browser-routes',account.id,'plugins',options.pluginId,'browser-profiles','registry.json')):registry;
    const entry = accountRegistry[account.id];
    const profileDirectory = entry?.profileDirectory ?? "";
    const profileDir = entry === undefined ? "" : path.join(entry.isolated ? isolatedRoot(accountRoot, profileDirectory) : accountRoot, profileDirectory);
    let updatedAt: number | null = null;
    if (entry !== undefined) {
      try {
        updatedAt = Math.round((await stat(profileDir)).mtimeMs);
      } catch {
        updatedAt = null;
      }
    }
    rows.push({
      accountId: account.id,
      provider: account.provider,
      label: account.label,
      email: account.email,
      profileName: entry === undefined ? "" : profileNameFor(account),
      profileDirectory,
      profileDir,
      exists: updatedAt !== null,
      updatedAt,
    });
  }
  return rows;
}

/** Fail fast when a fresh browser dies during the settle window. A quick clean
 * exit while an instance is already running is the normal process-singleton
 * handoff (the existing window navigates; the new TZ was verified to match). */
function waitForLaunch(
  child: ReturnType<typeof spawn>,
  settleMs: number,
  expectHandoff: boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("error", onError);
      child.off("exit", onExit);
      if (error) reject(error);
      else resolve();
    };
    const onError = (error: Error) => finish(error);
    const onExit = (code: number | null) => {
      if (expectHandoff && code === 0) return finish();
      finish(new BrowserLaunchError("browser_exited", `Browser exited during launch (code ${String(code)}).`));
    };
    const timer = setTimeout(() => {
      child.unref();
      finish();
    }, settleMs);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}
