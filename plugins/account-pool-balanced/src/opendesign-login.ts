import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { z } from "zod";
import type { AccountSummary } from "./contracts.js";
import {
  normalizeOpenDesignApiUrl,
  OPENDESIGN_DEFAULT_API_URL,
  OPENDESIGN_DEFAULT_LINK_URL,
} from "./opendesign-adapter.js";

const LOGIN_SESSION_LIFETIME_MS = 15 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MIN_POLL_INTERVAL_MS = 1_000;
const MAX_POLL_INTERVAL_MS = 60_000;

export interface OpenDesignConnectionCredentials {
  runtimeKey: string;
  controlKey: string;
  controlKeyId: string | null;
  workspaceId: string;
  workspaceName: string | null;
  apiUrl: string;
  linkUrl: string;
  userId: string | null;
  email: string | null;
  name: string | null;
}

export interface OpenDesignDeviceLoginStart {
  sessionId: string;
  verificationUri: string;
  userCode: string;
  expiresAt: number;
  intervalMs: number;
}

export type OpenDesignDeviceLoginPoll =
  | { status: "pending" }
  | { status: "complete"; account: AccountSummary }
  | { status: "error"; message: string };

export interface OpenDesignDeviceLoginOptions {
  now?: () => number;
  fetch?: typeof fetch;
  apiUrl?: string;
  host?: string;
  cliVersion?: string;
  beforeStart?: () => Promise<void>;
  /** Refuses an account that cannot be connected again, before the operator gets a code. */
  assertTarget?: (accountId: string) => Promise<void>;
  addAccount: (
    credentials: OpenDesignConnectionCredentials,
    targetAccountId?: string,
  ) => Promise<AccountSummary>;
}

interface LoginSession {
  sessionId: string;
  deviceId: string;
  deviceSecret: string;
  apiUrl: string;
  targetAccountId?: string;
  expiresAt: number;
  intervalMs: number;
  polling: boolean;
}

const createResponseSchema = z.object({
  deviceId: z.string().min(1).max(256),
  userCode: z.string().min(1).max(128),
  deviceSecret: z.string().min(1).max(4096),
  activationUrl: z.string().url().max(4096),
  pollIntervalSeconds: z.number().positive().finite(),
  expiresAt: z.string().nullable().optional(),
}).passthrough();

const tokenResponseSchema = z.object({
  status: z.string().max(64).optional(),
  controlKey: z.string().min(1).max(4096),
  controlKeyId: z.string().min(1).max(256).nullable().optional(),
  runtimeKey: z.string().min(1).max(4096),
  apiUrl: z.string().url().optional(),
  linkUrl: z.string().url().optional(),
  user: z.object({
    id: z.string().min(1).max(256).nullable().optional(),
    email: z.string().email().nullable().optional(),
    name: z.string().max(256).nullable().optional(),
  }).passthrough().nullable().optional(),
}).passthrough();

const workspaceDirectorySchema = z.object({
  items: z.array(z.unknown()),
  activeWorkspaceId: z.string().min(1).max(256).nullable().optional(),
}).passthrough();

const workspaceItemSchema = z.object({
  workspaceId: z.string().min(1).max(256),
  workspaceName: z.string().max(256).optional(),
  workspaceType: z.string().max(64).optional(),
  memberStatus: z.string().max(64).optional(),
  lifecycleState: z.string().max(64).optional(),
  isDefault: z.boolean().optional(),
}).passthrough();

function httpUrl(value: string | undefined): string | null {
  if (value === undefined) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

function expiryAt(value: string | null | undefined, now: number): number {
  if (value != null) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > now) return Math.min(parsed, now + LOGIN_SESSION_LIFETIME_MS);
  }
  return now + LOGIN_SESSION_LIFETIME_MS;
}

interface ParsedWorkspace {
  workspaceId: string;
  workspaceName: string | null;
  workspaceType: string | null;
  isDefault: boolean;
}

export function selectOpenDesignWorkspace(payload: unknown): ParsedWorkspace | null {
  const directory = workspaceDirectorySchema.safeParse(payload);
  if (!directory.success) return null;
  const candidates: ParsedWorkspace[] = [];
  for (const raw of directory.data.items) {
    const item = workspaceItemSchema.safeParse(raw);
    if (!item.success) continue;
    const memberStatus = item.data.memberStatus?.toLowerCase();
    const lifecycleState = item.data.lifecycleState?.toLowerCase();
    if (memberStatus !== undefined && memberStatus !== "active") continue;
    if (lifecycleState === "deleted" || lifecycleState === "deleting") continue;
    candidates.push({
      workspaceId: item.data.workspaceId,
      workspaceName: item.data.workspaceName?.trim() || null,
      workspaceType: item.data.workspaceType?.toLowerCase() ?? null,
      isDefault: item.data.isDefault === true,
    });
  }
  if (candidates.length === 0) return null;
  const active = directory.data.activeWorkspaceId;
  return candidates.find(item => item.workspaceId === active)
    ?? candidates.find(item => item.isDefault)
    ?? candidates.find(item => item.workspaceType === "personal")
    ?? candidates[0]!;
}

export class OpenDesignDeviceLogin {
  private readonly sessions = new Map<string, LoginSession>();
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly apiUrl: string;
  private readonly host: string;
  private readonly cliVersion: string;

  constructor(private readonly options: OpenDesignDeviceLoginOptions) {
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetch ?? fetch;
    this.apiUrl = normalizeOpenDesignApiUrl(options.apiUrl ?? OPENDESIGN_DEFAULT_API_URL);
    this.host = options.host ?? hostname();
    this.cliVersion = options.cliVersion ?? "0.1.15";
  }

  private async request(path: string, init: RequestInit, baseUrl = this.apiUrl): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const headers = new Headers(init.headers);
      headers.set("user-agent", `vela/${this.cliVersion}`);
      return await this.fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers,
        signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async json(response: Response): Promise<unknown> {
    const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (mediaType !== undefined && mediaType !== "application/json" && !mediaType.endsWith("+json")) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    return response.json().catch(() => null);
  }

  /** Without a target the sign-in adds a new account; with one it reconnects that account. */
  async start(targetAccountId?: string): Promise<OpenDesignDeviceLoginStart> {
    if (targetAccountId !== undefined) await this.options.assertTarget?.(targetAccountId);
    await this.options.beforeStart?.();
    this.pruneExpired();
    let response: Response;
    try {
      response = await this.request("/api/v1/cli/device-authorizations", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          capabilities: { completionReceipt: true },
          cliVersion: this.cliVersion,
          host: this.host,
          profile: "prod",
        }),
      });
    } catch {
      throw new Error("OpenDesign sign-in service is unavailable. Try again.");
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`OpenDesign sign-in request was refused with HTTP ${response.status}.`);
    }
    const raw = await this.json(response);
    const parsed = createResponseSchema.safeParse(raw);
    const activation = parsed.success ? httpUrl(parsed.data.activationUrl) : null;
    if (!parsed.success || activation === null) {
      throw new Error("OpenDesign sign-in did not return a usable device code.");
    }
    const now = this.now();
    const expiresAt = expiryAt(parsed.data.expiresAt, now);
    const intervalMs = Math.max(
      MIN_POLL_INTERVAL_MS,
      Math.min(MAX_POLL_INTERVAL_MS, Math.round(parsed.data.pollIntervalSeconds * 1_000)),
    );
    const session: LoginSession = {
      sessionId: randomUUID(),
      deviceId: parsed.data.deviceId,
      deviceSecret: parsed.data.deviceSecret,
      apiUrl: this.apiUrl,
      ...(targetAccountId === undefined ? {} : { targetAccountId }),
      expiresAt,
      intervalMs,
      polling: false,
    };
    this.sessions.set(session.sessionId, session);
    return {
      sessionId: session.sessionId,
      verificationUri: activation,
      userCode: parsed.data.userCode,
      expiresAt,
      intervalMs,
    };
  }

  async poll(input: { sessionId: string }): Promise<OpenDesignDeviceLoginPoll> {
    const session = this.sessions.get(input.sessionId);
    if (session === undefined) {
      return { status: "error", message: "OpenDesign sign-in session was not found. Start again." };
    }
    if (this.now() >= session.expiresAt) {
      this.disposeSession(session);
      return { status: "error", message: "OpenDesign sign-in expired. Start again." };
    }
    if (session.polling) return { status: "pending" };
    session.polling = true;
    try {
      const response = await this.request(
        `/api/v1/cli/device-authorizations/${encodeURIComponent(session.deviceId)}/token`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ claimRegistrationInvite: true, deviceSecret: session.deviceSecret }),
        },
      );
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 400 || response.status === 404 || response.status === 410) {
          this.disposeSession(session);
          return { status: "error", message: "OpenDesign sign-in was denied or expired. Start again." };
        }
        return { status: "error", message: `OpenDesign sign-in could not be checked (HTTP ${response.status}). Try again.` };
      }
      if (response.status === 202 || response.status === 204) {
        void response.body?.cancel().catch(() => undefined);
        return { status: "pending" };
      }
      const raw = await this.json(response);
      if (raw !== null && typeof raw === "object" && (raw as { status?: unknown }).status === "pending") {
        return { status: "pending" };
      }
      const parsed = tokenResponseSchema.safeParse(raw);
      if (!parsed.success) {
        const status = raw !== null && typeof raw === "object" ? (raw as { status?: unknown }).status : undefined;
        this.disposeSession(session);
        return {
          status: "error",
          message: typeof status === "string" && ["approved", "complete", "completed", "success"].includes(status.toLowerCase())
            ? "OpenDesign sign-in returned an incomplete authorization. Start again."
            : "OpenDesign sign-in was denied or expired. Start again.",
        };
      }
      const token = parsed.data;
      const apiUrl = httpUrl(token.apiUrl) ?? session.apiUrl;
      const linkUrl = httpUrl(token.linkUrl) ?? OPENDESIGN_DEFAULT_LINK_URL;
      const workspaceResponse = await this.request("/api/v1/workspaces", {
        method: "GET",
        headers: {
          authorization: `Bearer ${token.controlKey}`,
          accept: "application/json",
        },
      }, apiUrl);
      if (!workspaceResponse.ok) {
        void workspaceResponse.body?.cancel().catch(() => undefined);
        this.disposeSession(session);
        if (workspaceResponse.status === 401 || workspaceResponse.status === 403) {
          return { status: "error", message: "OpenDesign account authorization was rejected. Start again." };
        }
        return { status: "error", message: `OpenDesign workspaces could not be read (HTTP ${workspaceResponse.status}). Try again.` };
      }
      const workspace = selectOpenDesignWorkspace(await this.json(workspaceResponse));
      if (workspace === null) {
        this.disposeSession(session);
        return { status: "error", message: "OpenDesign account has no active workspace. Try again." };
      }
      if (this.sessions.get(session.sessionId) !== session) {
        return { status: "error", message: "OpenDesign sign-in was cancelled. Start again." };
      }
      const user = token.user ?? null;
      const account = await this.options.addAccount({
        runtimeKey: token.runtimeKey,
        controlKey: token.controlKey,
        controlKeyId: token.controlKeyId ?? null,
        workspaceId: workspace.workspaceId,
        workspaceName: workspace.workspaceName,
        apiUrl,
        linkUrl,
        userId: user?.id ?? null,
        email: user?.email ?? null,
        name: user?.name ?? null,
      }, session.targetAccountId);
      this.disposeSession(session);
      return { status: "complete", account };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("OpenDesign")) {
        this.disposeSession(session);
        return { status: "error", message: error.message };
      }
      return { status: "error", message: "OpenDesign sign-in could not be completed. Try again." };
    } finally {
      session.polling = false;
    }
  }

  nextPollDelayMs(sessionId?: string): number {
    return (sessionId === undefined ? undefined : this.sessions.get(sessionId)?.intervalMs) ?? MIN_POLL_INTERVAL_MS;
  }

  cancel(input: { sessionId: string }): boolean {
    const session = this.sessions.get(input.sessionId);
    if (session === undefined) return false;
    this.disposeSession(session);
    return true;
  }

  dispose(): void {
    for (const session of this.sessions.values()) this.disposeSession(session);
  }

  private disposeSession(session: LoginSession): void {
    this.sessions.delete(session.sessionId);
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const session of this.sessions.values()) {
      if (now >= session.expiresAt) this.disposeSession(session);
    }
  }
}
