import { describe, expect, it, vi } from "vitest";
import { OpenDesignDeviceLogin, selectOpenDesignWorkspace, type OpenDesignConnectionCredentials } from "./opendesign-login.js";
import type { AccountSummary } from "./contracts.js";

const API = "https://api.example.test";
const CREATED = {
  deviceId: "device-1",
  userCode: "ABCD-1234",
  deviceSecret: "device-secret-synthetic",
  activationUrl: "https://open-design.ai/activate?user_code=ABCD-1234",
  pollIntervalSeconds: 2,
  status: "pending",
  expiresAt: "2030-01-01T00:00:00Z",
};
const APPROVED = {
  status: "approved",
  controlKey: "synthetic-control-key",
  controlKeyId: "synthetic-control-id",
  runtimeKey: "synthetic-runtime-key",
  apiUrl: API,
  linkUrl: "https://link.example.test",
  user: { id: "user-1", email: "user@example.test", name: "Test User" },
};

const account = {
  id: "11111111-1111-4111-8111-111111111111",
  provider: "opendesign",
  kind: "oauth",
  label: "Test User",
  email: "user@example.test",
} as AccountSummary;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function fakeServer(options: { token?: unknown[]; workspaces?: unknown } = {}) {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  const tokenResponses = [...(options.token ?? [{ status: "pending" }, APPROVED])];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    requests.push({ url: url.toString(), init });
    if (url.pathname === "/api/v1/cli/device-authorizations" && init?.method === "POST") {
      return jsonResponse(CREATED);
    }
    if (url.pathname === "/api/v1/cli/device-authorizations/device-1/token" && init?.method === "POST") {
      return jsonResponse(tokenResponses.shift() ?? { status: "pending" });
    }
    if (url.pathname === "/api/v1/workspaces" && init?.method === "GET") {
      return jsonResponse(options.workspaces ?? {
        activeWorkspaceId: "ws-team",
        items: [
          { workspaceId: "ws-personal", workspaceName: "Personal", workspaceType: "personal", memberStatus: "active", lifecycleState: "active", isDefault: true },
          { workspaceId: "ws-team", workspaceName: "Team", workspaceType: "team", memberStatus: "active", lifecycleState: "active" },
        ],
      });
    }
    return jsonResponse({}, 404);
  });
  return { fetchImpl, requests };
}

function login(
  fetchImpl: typeof fetch,
  extra: Partial<ConstructorParameters<typeof OpenDesignDeviceLogin>[0]> = {},
) {
  let now = 1_800_000_000_000;
  const addAccount = vi.fn(async (_credentials: OpenDesignConnectionCredentials) => account);
  const signIn = new OpenDesignDeviceLogin({
    fetch: fetchImpl,
    apiUrl: API,
    now: () => now,
    host: "test-host",
    addAccount,
    ...extra,
  });
  return { signIn, addAccount, advance: (ms: number) => { now += ms; } };
}

describe("OpenDesign device account connection", () => {
  it("starts device authorization without vela and polls until approved", async () => {
    const { fetchImpl, requests } = fakeServer();
    const beforeStart = vi.fn(async () => undefined);
    const { signIn, addAccount } = login(fetchImpl, { beforeStart });
    const started = await signIn.start();
    expect(started).toMatchObject({
      verificationUri: CREATED.activationUrl,
      userCode: "ABCD-1234",
      intervalMs: 2_000,
    });
    expect(beforeStart).toHaveBeenCalledOnce();
    const createBody = JSON.parse(String(requests[0]?.init?.body));
    expect(createBody).toMatchObject({
      capabilities: { completionReceipt: true },
      host: "test-host",
      profile: "prod",
    });

    await expect(signIn.poll({ sessionId: started.sessionId })).resolves.toEqual({ status: "pending" });
    await expect(signIn.poll({ sessionId: started.sessionId })).resolves.toEqual({ status: "complete", account });
    expect(addAccount).toHaveBeenCalledWith({
      runtimeKey: "synthetic-runtime-key",
      controlKey: "synthetic-control-key",
      controlKeyId: "synthetic-control-id",
      workspaceId: "ws-team",
      workspaceName: "Team",
      apiUrl: API,
      linkUrl: "https://link.example.test",
      userId: "user-1",
      email: "user@example.test",
      name: "Test User",
    }, undefined);
    const tokenRequests = requests.filter(request => request.url.endsWith("/device-1/token"));
    expect(tokenRequests).toHaveLength(2);
    expect(JSON.parse(String(tokenRequests[0]?.init?.body))).toEqual({
      claimRegistrationInvite: true,
      deviceSecret: "device-secret-synthetic",
    });
    const workspaceRequest = requests.find(request => request.url === `${API}/api/v1/workspaces`);
    expect(new Headers(workspaceRequest?.init?.headers).get("authorization")).toBe("Bearer synthetic-control-key");
  });

  it("selects the active workspace, then default, then personal, then the first active membership", () => {
    const items = [
      { workspaceId: "removed", workspaceType: "personal", memberStatus: "removed", lifecycleState: "active", isDefault: true },
      { workspaceId: "personal", workspaceType: "personal", memberStatus: "active", lifecycleState: "active" },
      { workspaceId: "default", workspaceType: "team", memberStatus: "active", lifecycleState: "active", isDefault: true },
    ];
    expect(selectOpenDesignWorkspace({ items, activeWorkspaceId: "removed" })?.workspaceId).toBe("default");
    expect(selectOpenDesignWorkspace({ items, activeWorkspaceId: "personal" })?.workspaceId).toBe("personal");
    expect(selectOpenDesignWorkspace({ items: [items[1]] })?.workspaceId).toBe("personal");
    expect(selectOpenDesignWorkspace({ items: [] })).toBeNull();
  });

  it("supports reconnecting an existing account and reports approval failures", async () => {
    const assertTarget = vi.fn(async () => undefined);
    const { fetchImpl } = fakeServer({ token: [APPROVED], workspaces: { items: [] } });
    const { signIn, addAccount } = login(fetchImpl, { assertTarget });
    const started = await signIn.start("11111111-1111-4111-8111-111111111111");
    expect(assertTarget).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111");
    await expect(signIn.poll({ sessionId: started.sessionId })).resolves.toMatchObject({
      status: "error",
      message: "OpenDesign account has no active workspace. Try again.",
    });
    expect(addAccount).not.toHaveBeenCalled();
  });

  it("reports denied authorization and cleans up cancelled or expired sessions", async () => {
    const { fetchImpl } = fakeServer({ token: [{ status: "denied" }] });
    const { signIn, advance, addAccount } = login(fetchImpl);
    const denied = await signIn.start();
    await expect(signIn.poll({ sessionId: denied.sessionId })).resolves.toMatchObject({
      status: "error",
      message: "OpenDesign sign-in was denied or expired. Start again.",
    });
    expect(addAccount).not.toHaveBeenCalled();

    const cancelled = await signIn.start();
    expect(signIn.cancel({ sessionId: cancelled.sessionId })).toBe(true);
    await expect(signIn.poll({ sessionId: cancelled.sessionId })).resolves.toMatchObject({ status: "error" });

    const expired = await signIn.start();
    advance(16 * 60 * 1_000);
    await expect(signIn.poll({ sessionId: expired.sessionId })).resolves.toMatchObject({
      status: "error",
      message: "OpenDesign sign-in expired. Start again.",
    });
  });

  it("returns fixed errors for an unavailable service or rejected workspace lookup", async () => {
    const unavailable = login(vi.fn<typeof fetch>(async () => { throw new Error("offline"); }));
    await expect(unavailable.signIn.start()).rejects.toThrow("OpenDesign sign-in service is unavailable. Try again.");

    const { fetchImpl } = fakeServer({
      token: [APPROVED],
      workspaces: undefined,
    });
    const rejected = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/api/v1/cli/device-authorizations" && init?.method === "POST") return jsonResponse(CREATED);
      if (url.pathname.endsWith("/token")) return jsonResponse(APPROVED);
      return new Response("denied", { status: 401 });
    });
    const server = login(rejected);
    const started = await server.signIn.start();
    await expect(server.signIn.poll({ sessionId: started.sessionId })).resolves.toMatchObject({
      status: "error",
      message: "OpenDesign account authorization was rejected. Start again.",
    });
    expect(fetchImpl).toBeDefined();
  });
});
