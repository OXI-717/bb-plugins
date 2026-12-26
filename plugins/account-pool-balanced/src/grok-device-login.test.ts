import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { access, writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { GrokDeviceLogin } from "./grok-device-login.js";

it("terminates and removes an abandoned Grok login at expiry", async () => {
  // A sign-in goes to the provider itself, whatever addresses the server has for its own sessions.
  const addresses = ["GROK_CLI_CHAT_PROXY_BASE_URL", "GROK_XAI_API_BASE_URL"];
  for (const name of addresses) vi.stubEnv(name, "http://127.0.0.1:9");
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  let grokHome!: string;
  const spawnLogin = vi.fn((env: NodeJS.ProcessEnv) => {
    grokHome = env.GROK_HOME!;
    setTimeout(() => child.stdout.write("https://login.example code: TEST"), 1);
    return child as unknown as ReturnType<NonNullable<ConstructorParameters<typeof GrokDeviceLogin>[0]["spawnLogin"]>>;
  });
  const login = new GrokDeviceLogin({ spawnLogin, addAccount: vi.fn() });
  try {
    const starting = login.start();
    await vi.waitFor(() => expect(spawnLogin).toHaveBeenCalledOnce());
    for (const name of addresses) expect(spawnLogin.mock.calls[0]![0]).not.toHaveProperty(name);
    await vi.advanceTimersByTimeAsync(25);
    const started = await starting;
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(started.expiresAt - Date.now());
    expect(child.kill).toHaveBeenCalledOnce();
    await vi.waitFor(async () => expect(access(grokHome)).rejects.toThrow());
    expect(login.cancel({sessionId: started.sessionId})).toBe(false);
  } finally {
    login.dispose();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it.each([
  ["EACCES: permission denied, open '/private/accounts/account.json'", "Grok credentials could not be saved. Start again."],
  ["Grok — вы вошли в другой аккаунт", "Grok — вы вошли в другой аккаунт Start again."],
])("shows only its own save errors: %s", async (thrown, message) => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
  const addAccount = vi.fn().mockRejectedValue(new Error(thrown));
  const login = new GrokDeviceLogin({
    addAccount,
    spawnLogin: env => {
      void writeFile(`${env.GROK_HOME}/auth.json`, JSON.stringify({ session: { key: "a", refresh_token: "r", oidc_client_id: "c" } }))
        .then(() => { child.stdout.write("https://login.example code: TEST"); child.emit("close", 0); });
      return child as unknown as ReturnType<NonNullable<ConstructorParameters<typeof GrokDeviceLogin>[0]["spawnLogin"]>>;
    },
  });
  const { sessionId } = await login.start("target-account");
  expect(await login.poll({ sessionId })).toEqual({ status: "error", message });
  expect(addAccount).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "a" }), "target-account");
});
