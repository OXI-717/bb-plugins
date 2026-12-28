import {browserFixture} from './browser-test-fixture.js';
import {createServer as createLeaseServer} from 'node:net';
import { execFile, spawn as spawnProcess } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import net from "node:net";
import dns from "node:dns";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AccountSummary } from "./contracts.js";
import {
  browserExecutableCandidates,
  browserProcessPattern,
  browserProcessUsesRoot,
  BrowserLaunchError,
  buildGeoProxyOptions,
  createGeoFetcher,
  DEFAULT_GEO_SOURCES,
  extractBrowserLaunchErrorCode,
  listRunningHelium,
  ensureProfile,
  fetchExitGeo,
  heliumDataRoot,
  listBrowserProfiles,
  nextProfileDirectory,
  openAccountBrowser,
  parseExitGeo,
  profileNameFor,
  resolveAccount,
  syncLocalStateProfiles,
  type GeoAttemptDiagnostic,
  profileStorePort,
} from "./browser-profiles.js";
import type { VpnEvidence } from "./vpn-evidence.js";

const account = (
  overrides: Partial<AccountSummary> & { id: string; provider: string; label: string },
): AccountSummary =>
  ({ email: null, ...overrides }) as AccountSummary;

const ACCOUNTS: AccountSummary[] = [
  account({ id: "11111111-1111-4111-8111-111111111111", provider: "claude", label: "Primary", email: "a@example.test" }),
  account({ id: "22222222-2222-4222-8222-222222222222", provider: "claude", label: "Reserve", email: "b@example.test" }),
  account({ id: "33333333-3333-4333-8333-333333333333", provider: "kimi", label: "Kimi" }),
  account({ id: "44444444-4444-4444-8444-444444444444", provider: "claude", label: "Dup", email: "dup@example.test" }),
  account({ id: "55555555-5555-4555-8555-555555555555", provider: "claude", label: "Dup", email: "dup2@example.test" }),
];

const VERIFIED: VpnEvidence = {
  state: "connected",
  assurance: "verified_ipv4",
  reason: "ok",
  updatedAt: 1,
  probeAt: 1,
};
const UNVERIFIED: VpnEvidence = {
  state: "connected",
  assurance: "unverified",
  reason: "probe_stale",
  updatedAt: 1,
  probeAt: null,
};

class FakeChild extends EventEmitter {
  pid: number | undefined;
  constructor(pid?: number) {
    super();
    this.pid = pid;
  }
  unref(): void {}
}

interface CapturedSpawn {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv | undefined;
}

function fakeSpawn(pid?: number): { spawnImpl: never; captured: CapturedSpawn[] } {
  const captured: CapturedSpawn[] = [];
  const impl = (command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    captured.push({ command, args, env: options.env });
    return new FakeChild(pid);
  };
  return { spawnImpl: impl as never, captured };
}

const geoFetcher = () => Promise.resolve({ timezone: "Europe/Amsterdam", city: "Amsterdam", country: "NL" });
const verifiedVpn = () => Promise.resolve(VERIFIED);
const noRunning = () => Promise.resolve([]);

const sandbox = browserFixture;

function baseOptions(box: { dataDir: string; heliumRoot: string }) {
  return {
    accounts: ACCOUNTS,
    dataDir: box.dataDir,
    pluginId: "account-pool-balanced",
    heliumRoot: box.heliumRoot,
    settleMs: 1,
    exists: () => true,
    listRunning: noRunning,
    readVpn: verifiedVpn,
    env: { PATH: "/usr/bin" } as NodeJS.ProcessEnv,
  };
}

describe("resolveAccount", () => {
  it("matches by exact id", () => {
    expect(resolveAccount(ACCOUNTS, "22222222-2222-4222-8222-222222222222").label).toBe("Reserve");
  });
  it("matches by email case-insensitively", () => {
    expect(resolveAccount(ACCOUNTS, "A@EXAMPLE.test").id).toBe("11111111-1111-4111-8111-111111111111");
  });
  it("matches by label", () => {
    expect(resolveAccount(ACCOUNTS, "kimi").provider).toBe("kimi");
  });
  it("rejects ambiguous label matches", () => {
    expect(() => resolveAccount(ACCOUNTS, "dup")).toThrow(/ambiguous/);
  });
  it("rejects unknown queries", () => {
    expect(() => resolveAccount(ACCOUNTS, "nobody")).toThrow(/not found/);
  });
});

describe("fetchExitGeo", () => {
  it("configures IPv4 on the real default fetcher connector", async () => {
    const server = createServer((_req, res) => {
      res.end(JSON.stringify({ timezone: "UTC" }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const original = dns.lookup;
    const families: unknown[] = [];
    const lookup = vi.spyOn(dns, "lookup").mockImplementation(((host: string, options: any, callback: any) => {
      if (host !== "geo.fixture.test") return original(host, options, callback);
      families.push(options.family);
      const family = options.family === 4 ? 4 : 6;
      const address = family === 4 ? "127.0.0.1" : "::1";
      if (options.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    }) as typeof dns.lookup);
    try {
      expect(await fetchExitGeo(undefined, `http://geo.fixture.test:${port}/`)).toEqual({
        timezone: "UTC", city: null, country: null,
      });
      expect(families).toEqual([4]);
    } finally {
      lookup.mockRestore();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it("parses a valid payload", async () => {
    const geo = await fetchExitGeo(geoFetcher, "https://example.test/geo");
    expect(geo).toEqual({ timezone: "Europe/Amsterdam", city: "Amsterdam", country: "NL" });
  });
  it("returns null for payloads without a timezone", async () => {
    expect(await fetchExitGeo(() => Promise.resolve({ city: "X" }))).toBeNull();
    expect(await fetchExitGeo(() => Promise.resolve(null))).toBeNull();
  });
  it("rejects invalid timezone values", async () => {
    expect(await fetchExitGeo(async () => ({ timezone: "../../etc/localtime" }))).toBeNull();
  });
  it("bounds streamed geo bodies and the total request deadline", async () => {
    const timers = new Set<ReturnType<typeof setInterval>>();
    const server = createServer((req, res) => {
      if (req.url === "/large") { res.end("x".repeat(65537)); return; }
      const timer = setInterval(() => res.write(" "), 50); timers.add(timer);
      res.on("close", () => { clearInterval(timer); timers.delete(timer); });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      expect(await fetchExitGeo(undefined, `http://127.0.0.1:${port}/large`)).toBeNull();
      const start = Date.now();
      expect(await fetchExitGeo(undefined, `http://127.0.0.1:${port}/dribble`)).toBeNull();
      expect(Date.now() - start).toBeLessThan(5500);
    } finally {
      for (const timer of timers) clearInterval(timer);
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 8000);
  it("returns null when the fetcher throws", async () => {
    expect(await fetchExitGeo(() => Promise.reject(new Error("offline")))).toBeNull();
  });
  it("parses nested ipwho.is timezone objects and rejects error payloads", () => {
    expect(parseExitGeo({ success: true, timezone: { id: "Europe/Berlin" }, city: "Berlin", country_code: "DE", country: "Germany" })).toEqual({
      timezone: "Europe/Berlin", city: "Berlin", country: "DE",
    });
    expect(parseExitGeo({ success: false, timezone: { id: "Europe/Berlin" } })).toBeNull();
    expect(parseExitGeo({ error: true, timezone: "Europe/Berlin" })).toBeNull();
    expect(parseExitGeo({ timezone: "Mars/Olympus_Mons" })).toBeNull();
    expect(parseExitGeo({ timezone: { id: "../../etc/localtime" } })).toBeNull();
  });
  it("builds hardened ProxyAgent options with IPv4, no H2, clean URI and Basic token", () => {
    const withAuth = buildGeoProxyOptions("http://user%40x:pass%3Asecret@proxy.example:18444/", 5500);
    expect(withAuth.uri).toBe("http://proxy.example:18444/");
    expect(withAuth.token).toBe(`Basic ${Buffer.from("user@x:pass:secret").toString("base64")}`);
    expect(withAuth.allowH2).toBe(false);
    expect(withAuth.connect).toEqual({ family: 4, timeout: 5500 });
    expect(withAuth.proxyTls).toEqual({ family: 4, timeout: 5500 });
    expect(withAuth.requestTls).toEqual({ family: 4, timeout: 5500 });
    const userOnly = buildGeoProxyOptions("https://onlyuser@proxy.example:8443/");
    expect(userOnly.uri).toBe("https://proxy.example:8443/");
    expect(userOnly.token).toBe(`Basic ${Buffer.from("onlyuser:").toString("base64")}`);
    expect(userOnly.connect).toEqual({ family: 4, timeout: 4000 });
    expect(userOnly.proxyTls).toEqual({ family: 4, timeout: 4000 });
    expect(userOnly.requestTls).toEqual({ family: 4, timeout: 4000 });
    const noAuth = buildGeoProxyOptions("http://proxy.example:3128/");
    expect(noAuth.token).toBeUndefined();
  });
  it("falls back across geo sources on 429, 5xx, timeout, and invalid timezone while staying fail-closed", async () => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const server = createServer((req, res) => {
      if (req.url === "/429") { res.writeHead(429); res.end("rate limited"); return; }
      if (req.url === "/503") { res.writeHead(503); res.end("unavailable"); return; }
      if (req.url === "/slow") {
        const t = setTimeout(() => { res.end(JSON.stringify({ timezone: "UTC" })); }, 1500);
        timers.add(t);
        res.on("close", () => { clearTimeout(t); timers.delete(t); });
        return;
      }
      if (req.url === "/bad-tz") { res.end(JSON.stringify({ timezone: "Not/A_Real_Zone" })); return; }
      if (req.url === "/bad-json") { res.end("{not-json"); return; }
      if (req.url === "/ok-ipwhois") {
        res.end(JSON.stringify({ success: true, timezone: { id: "Europe/Warsaw" }, city: "Warsaw", country_code: "PL" }));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const diagnostics: GeoAttemptDiagnostic[] = [];
      const fetcher = createGeoFetcher(undefined, 250);
      const geo = await fetchExitGeo(
        fetcher,
        [`${base}/429`, `${base}/503`, `${base}/slow`, `${base}/bad-tz`, `${base}/bad-json`, `${base}/ok-ipwhois`],
        { routed: false, onDiagnostic: (entry) => diagnostics.push(entry) },
      );
      expect(geo).toEqual({ timezone: "Europe/Warsaw", city: "Warsaw", country: "PL" });
      expect(diagnostics.map(d => d.outcome)).toEqual([
        "http_429", "http_5xx", "timeout", "invalid_timezone", "invalid_json", "ok",
      ]);
      expect(diagnostics[0]?.httpStatus).toBe(429);
      expect(diagnostics[1]?.httpStatus).toBe(503);
      expect(diagnostics[5]?.httpStatus).toBe(200);
      expect(diagnostics.every(d => d.source === "custom" && d.durationMs >= 0)).toBe(true);
      expect(JSON.stringify(diagnostics)).not.toContain("127.0.0.1");
      expect(JSON.stringify(diagnostics)).not.toContain(String(port));

      // All failing/invalid sources must remain fail-closed (null).
      const failedDiagnostics: GeoAttemptDiagnostic[] = [];
      const failed = await fetchExitGeo(
        fetcher,
        [`${base}/429`, `${base}/503`, `${base}/bad-tz`],
        { routed: false, onDiagnostic: (entry) => failedDiagnostics.push(entry) },
      );
      expect(failed).toBeNull();
      expect(failedDiagnostics.map(d => d.outcome)).toEqual(["http_429", "http_5xx", "invalid_timezone"]);
    } finally {
      for (const t of timers) clearTimeout(t);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it("routes geo fallback through authenticated HTTP CONNECT proxy and logs zero secrets on failure", async () => {
    const origin = createServer((req, res) => {
      if (req.url === "/primary") { res.writeHead(429); res.end("too many requests"); return; }
      if (req.url === "/fallback") {
        res.end(JSON.stringify({ timezone: "America/New_York", city: "New York", country_code: "US" }));
        return;
      }
      res.writeHead(500); res.end();
    });
    await new Promise<void>(resolve => origin.listen(0, "127.0.0.1", resolve));
    const originPort = (origin.address() as { port: number }).port;

    const expectedAuth = `Basic ${Buffer.from("proxyuser:supersecretpass").toString("base64")}`;
    let rejectWithStatus: number | null = null;
    const connectAuthHeaders: (string | undefined)[] = [];
    const connectTargets: string[] = [];
    const proxySockets = new Set<{ destroy(): unknown }>();
    const proxy = createServer((_req, res) => { res.writeHead(405); res.end(); });
    proxy.on("connect", (req, clientSocket, head) => {
      proxySockets.add(clientSocket);
      clientSocket.on("close", () => proxySockets.delete(clientSocket));
      connectAuthHeaders.push(req.headers["proxy-authorization"]);
      connectTargets.push(req.url ?? "");
      if (rejectWithStatus !== null) {
        clientSocket.end(`HTTP/1.1 ${rejectWithStatus} Proxy Error\r\n\r\n`);
        return;
      }
      if (req.headers["proxy-authorization"] !== expectedAuth) {
        clientSocket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        return;
      }
      const [host, portStr] = (req.url ?? "").split(":");
      const upstream = net.connect({ host: host!, port: Number(portStr), family: 4 }, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const proxyPort = (proxy.address() as { port: number }).port;
    const proxyUrl = `http://proxyuser:supersecretpass@127.0.0.1:${proxyPort}/`;

    try {
      const diagnostics: GeoAttemptDiagnostic[] = [];
      const fetcher = createGeoFetcher(proxyUrl, 2000);
      const geo = await fetchExitGeo(
        fetcher,
        [`http://127.0.0.1:${originPort}/primary`, `http://127.0.0.1:${originPort}/fallback`],
        { routed: true, onDiagnostic: (entry) => diagnostics.push(entry) },
      );
      expect(geo).toEqual({ timezone: "America/New_York", city: "New York", country: "US" });
      expect(connectAuthHeaders).toEqual([expectedAuth, expectedAuth]);
      expect(connectTargets).toEqual([`127.0.0.1:${originPort}`, `127.0.0.1:${originPort}`]);
      expect(diagnostics.map(d => ({ outcome: d.outcome, routed: d.routed, httpStatus: d.httpStatus }))).toEqual([
        { outcome: "http_429", routed: true, httpStatus: 429 },
        { outcome: "ok", routed: true, httpStatus: 200 },
      ]);

      // Proxy destination-specific CONNECT timeout on first host falls back to second host.
      let stallFirstOnly = true;
      rejectWithStatus = null;
      const origConnect = proxy.listeners("connect")[0] as (...args: any[]) => void;
      proxy.removeAllListeners("connect");
      proxy.on("connect", (req, clientSocket, head) => {
        proxySockets.add(clientSocket);
        clientSocket.on("close", () => proxySockets.delete(clientSocket));
        if (stallFirstOnly) {
          stallFirstOnly = false;
          // Hold CONNECT without replying to simulate an unreachable first destination.
          return;
        }
        origConnect(req, clientSocket, head);
      });
      const stallFetcher = createGeoFetcher(proxyUrl, 250);
      const stallDiag: GeoAttemptDiagnostic[] = [];
      const recoveredFromStall = await fetchExitGeo(
        stallFetcher,
        [`http://127.0.0.1:${originPort}/fallback`, `http://127.0.0.1:${originPort}/fallback`],
        { routed: true, onDiagnostic: (entry) => stallDiag.push(entry) },
      );
      expect(recoveredFromStall).toEqual({ timezone: "America/New_York", city: "New York", country: "US" });
      expect(stallDiag.map(d => d.outcome)).toEqual(["proxy_timeout", "ok"]);

      // Proxy 502 on first host falls back to second host through the same proxy.
      let failFirstOnly = true;
      proxy.removeAllListeners("connect");
      proxy.on("connect", (req, clientSocket, head) => {
        if (failFirstOnly) {
          failFirstOnly = false;
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          return;
        }
        origConnect(req, clientSocket, head);
      });
      const transientDiag: GeoAttemptDiagnostic[] = [];
      const recovered = await fetchExitGeo(
        fetcher,
        [`http://127.0.0.1:${originPort}/fallback`, `http://127.0.0.1:${originPort}/fallback`],
        { routed: true, onDiagnostic: (entry) => transientDiag.push(entry) },
      );
      expect(recovered).toEqual({ timezone: "America/New_York", city: "New York", country: "US" });
      expect(transientDiag.map(d => ({ outcome: d.outcome, errorCode: d.errorCode }))).toEqual([
        { outcome: "proxy_connect", errorCode: "PROXY_CONNECT_TRANSIENT" },
        { outcome: "ok", errorCode: undefined },
      ]);

      // Proxy 407 auth rejection fails fast and is classified safely without leaking credentials or proxy host.
      rejectWithStatus = 407;
      const authDiag: GeoAttemptDiagnostic[] = [];
      expect(await fetchExitGeo(
        fetcher,
        [`http://127.0.0.1:${originPort}/fallback`, `http://127.0.0.1:${originPort}/primary`],
        { routed: true, onDiagnostic: (entry) => authDiag.push(entry) },
      )).toBeNull();
      expect(authDiag).toHaveLength(1);
      expect(authDiag[0]?.outcome).toBe("proxy_connect");
      expect(authDiag[0]?.errorCode).toBe("PROXY_CONNECT_AUTH");
      const serialized = JSON.stringify(authDiag);
      expect(serialized).not.toContain("proxyuser");
      expect(serialized).not.toContain("supersecretpass");
      expect(serialized).not.toContain("127.0.0.1");
      expect(serialized).not.toContain(String(proxyPort));
    } finally {
      for (const s of proxySockets) s.destroy();
      proxy.closeAllConnections();
      origin.closeAllConnections();
      await Promise.all([
        new Promise<void>(resolve => proxy.close(() => resolve())),
        new Promise<void>(resolve => origin.close(() => resolve())),
      ]);
    }
  });
  it("tries all DEFAULT_GEO_SOURCES in order and uses fixed source labels", async () => {
    const called: string[] = [];
    const diagnostics: GeoAttemptDiagnostic[] = [];
    const geo = await fetchExitGeo(
      async (url) => {
        called.push(url);
        if (url === DEFAULT_GEO_SOURCES[2]!.url) return { timezone: "Asia/Tokyo", city: "Tokyo", country_code: "JP" };
        return null;
      },
      undefined,
      { routed: true, onDiagnostic: (entry) => diagnostics.push(entry) },
    );
    expect(geo).toEqual({ timezone: "Asia/Tokyo", city: "Tokyo", country: "JP" });
    expect(called).toEqual(DEFAULT_GEO_SOURCES.slice(0, 3).map(s => s.url));
    expect(diagnostics.map(d => d.source)).toEqual(["ipinfo", "ipwhois", "geojs"]);
    expect(diagnostics.map(d => d.outcome)).toEqual(["invalid_timezone", "invalid_timezone", "ok"]);
  });
});

describe("profile naming and allocation", () => {
  it("takes its lease on a port that no system hands out to outgoing connections", () => {
    const ports = Array.from({ length: 2000 }, (_, i) => profileStorePort(`/synthetic/${i}/helium`));
    expect(Math.min(...ports)).toBeGreaterThanOrEqual(20000);
    expect(Math.max(...ports)).toBeLessThan(32768);
    expect(new Set(ports).size).toBeGreaterThan(1500);
  });
  it("chooses another synthetic root when its real lease port is occupied", async () => {
    const busy = await browserFixture();
    const server=createLeaseServer();
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen({host:'127.0.0.1',port:profileStorePort(busy.heliumRoot),exclusive:true},resolve);});
    let calls=0;
    try{
      const replacement=await browserFixture();
      const box=await browserFixture(()=>++calls===1?busy:replacement);
      expect(box).toEqual(replacement);expect(calls).toBe(2);
      await ensureProfile(ACCOUNTS[0]!,{heliumRoot:box.heliumRoot,registryFile:path.join(box.dataDir,'registry.json')});
      expect(server.listening).toBe(true);
    }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
  });
  it("allocates distinct profiles and retains both accounts on concurrent first use", async () => {
    const box = await sandbox();
    const registryFile = path.join(box.dataDir, "registry.json");
    const entries = await Promise.all(ACCOUNTS.slice(0, 2).map(account =>
      ensureProfile(account, { heliumRoot: box.heliumRoot, registryFile })));
    expect(new Set(entries.map(entry => entry.profileDirectory)).size).toBe(2);
    const registry = JSON.parse(readFileSync(registryFile, "utf8"));
    expect(Object.keys(registry).sort()).toEqual(ACCOUNTS.slice(0, 2).map(a => a.id).sort());
    for (const entry of entries) {
      const prefs = JSON.parse(readFileSync(path.join(box.heliumRoot, entry.profileDirectory, "Preferences"), "utf8"));
      expect(prefs.profile.name).toBe(entry.profileName);
    }
  });
  it("refuses malformed registry without overwriting it", async () => {
    const box = await sandbox();
    const registryFile = path.join(box.dataDir, "registry.json");
    mkdirSync(box.dataDir, { recursive: true });
    writeFileSync(registryFile, "broken");
    await expect(ensureProfile(ACCOUNTS[0]!, { heliumRoot: box.heliumRoot, registryFile })).rejects.toThrow();
    expect(readFileSync(registryFile, "utf8")).toBe("broken");
  });
  it("serializes independent CLI processes and repeated allocation without lost bindings", async () => {
    const box = await sandbox(); const registryFile = path.join(box.dataDir, "registry.json");
    const script = `import { ensureProfile } from './src/browser-profiles.ts';
      await ensureProfile(JSON.parse(process.argv[1]), JSON.parse(process.argv[2]));`;
    const run = promisify(execFile);
    await Promise.all([ACCOUNTS[0]!, ACCOUNTS[1]!, ACCOUNTS[0]!].map(a => run(process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script, JSON.stringify(a), JSON.stringify({ heliumRoot: box.heliumRoot, registryFile })], { timeout: 15000 })));
    const registry = JSON.parse(readFileSync(registryFile, "utf8"));
    expect(Object.keys(registry).length).toBe(2);
    expect(new Set(Object.values(registry).map((e: any) => e.profileDirectory)).size).toBe(2);
  }, 20000);
  it("names profiles '<Provider> · <email>'", () => {
    expect(profileNameFor(ACCOUNTS[0]!)).toBe("Claude · a@example.test");
    expect(profileNameFor(ACCOUNTS[2]!)).toBe("Kimi · Kimi");
  });
  it("allocates the next free Profile N", () => {
    expect(nextProfileDirectory([])).toBe("Profile 1");
    expect(nextProfileDirectory(["Default"])).toBe("Profile 1");
    expect(nextProfileDirectory(["Default", "Profile 1", "Profile 3"])).toBe("Profile 4");
  });
  it("creates Preferences and registers the native picker on first use", async () => {
    const box = await sandbox();
    const registryFile = path.join(box.dataDir, "plugins", "account-pool-balanced", "browser-profiles", "registry.json");
    const entry = await ensureProfile(ACCOUNTS[0]!, {
      heliumRoot: box.heliumRoot,
      registryFile,
    });
    expect(entry.profileDirectory).toBe("Profile 1");
    expect(entry.profileName).toBe("Claude · a@example.test");
    const prefs = JSON.parse(readFileSync(path.join(box.heliumRoot, "Profile 1", "Preferences"), "utf8"));
    expect(prefs.profile.name).toBe("Claude · a@example.test");
    // Native picker registration is written together with profile creation.
    expect(existsSync(path.join(box.heliumRoot, "Local State"))).toBe(true);
    const second = await ensureProfile(ACCOUNTS[1]!, {
      heliumRoot: box.heliumRoot,
      registryFile,
    });
    await syncLocalStateProfiles(box.heliumRoot, [entry, second]);
    const localState = JSON.parse(readFileSync(path.join(box.heliumRoot, "Local State"), "utf8"));
    expect(localState.profile.info_cache["Profile 1"].name).toBe("Claude · a@example.test");
    expect(localState.profile.info_cache["Profile 2"].name).toBe("Claude · b@example.test");
    // A repeated call is idempotent.
    const again = await ensureProfile(ACCOUNTS[0]!, {
      heliumRoot: box.heliumRoot,
      registryFile,
    });
    expect(again.profileDirectory).toBe("Profile 1");
  });
});

describe("browserExecutableCandidates", () => {
  it('ignores only managed routed roots while protecting shared and unmanaged browsers',()=>{
    const root='/fixture/Helium User Data';
    const routed=root+'/Pool Routed Accounts/11111111-1111-4111-8111-111111111111';
    expect(browserProcessUsesRoot('Helium --user-data-dir='+routed+' --profile-directory=Profile 1',root,true)).toBe(false);
    expect(browserProcessUsesRoot('Helium --user-data-dir='+routed,routed)).toBe(true);
    expect(browserProcessUsesRoot('Helium --user-data-dir='+root+' --profile-directory=Profile 1',root,true)).toBe(true);
    expect(browserProcessUsesRoot('Helium --profile-directory=Profile 1',root,true)).toBe(true);
    expect(browserProcessUsesRoot('Helium --user-data-dir=/unknown/custom-root',root,true)).toBe(true);
    expect(browserProcessUsesRoot('Helium --user-data-dir='+routed+'-suffix',root,true)).toBe(true);
    expect(browserProcessUsesRoot('Helium --user-data-dir='+routed+'-suffix',routed)).toBe(false);
  });
  it('permits a shared launch while a real routed browser process is alive, retaining unmanaged protection',async()=>{
    const executable=path.join(tmpdir(),'pool-browser-process-'+Date.now());
    const root='/fixture/Helium User Data',routed=root+'/Pool Routed Accounts/11111111-1111-4111-8111-111111111111';
    const children:ReturnType<typeof spawnProcess>[]=[];
    const launch=async(args:string[])=>{
      const child=spawnProcess(process.execPath,['-e','setInterval(()=>{},1000)','--',...args],{argv0:executable,stdio:'ignore'});children.push(child);
      await new Promise<void>((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});return child;
    };
    try{
      const selected=await launch(['--user-data-dir='+routed]);
      expect(await listRunningHelium(executable)).toContain(selected.pid);
      expect(await listRunningHelium(executable,root,true)).not.toContain(selected.pid);
      expect(await listRunningHelium(executable,routed)).toContain(selected.pid);
      const unmanaged=await launch([]);
      expect(await listRunningHelium(executable,root,true)).toContain(unmanaged.pid);
    }finally{await Promise.all(children.map(child=>new Promise<void>(resolve=>{if(child.exitCode!==null)return resolve();child.once('exit',()=>resolve());child.kill();})));}
  });
  it("matches the browser main process with arguments and escapes the executable", () => {
    const executable = "/fixture/Helium.app/Contents/MacOS/Helium";
    const pattern = new RegExp(browserProcessPattern(executable).replace("[[:space:]]", "\\s"));
    expect(pattern.test(executable + " --profile-directory=Profile 1")).toBe(true);
    expect(pattern.test(executable)).toBe(true);
    expect(pattern.test(executable.replace("Helium.app", "HeliumXapp"))).toBe(false);
    expect(pattern.test("/fixture/Helium Helper.app/Contents/MacOS/Helium Helper --type=renderer")).toBe(false);
  });
  it("puts the POOL_BROWSER_EXECUTABLE override first", () => {
    const candidates = browserExecutableCandidates("darwin", "/nonexistent/fake-home", {
      POOL_BROWSER_EXECUTABLE: "/opt/helium/Helium",
    });
    expect(candidates[0]).toBe("/opt/helium/Helium");
  });
  it("uses the bundle-id data dir on macOS", () => {
    expect(heliumDataRoot("darwin", "/tmp/pool-fake-home")).toBe(
      "/tmp/pool-fake-home/Library/Application Support/net.imput.helium",
    );
  });
});

describe("openAccountBrowser", () => {
  it('excludes assigned accounts from shared registration and retained native picker without deleting their data',async()=>{
    const box=await sandbox();const launches:any[]=[];
    const options={...baseOptions(box),query:ACCOUNTS[0]!.id,fetcher:geoFetcher,transportImpl:async(value:any)=>{launches.push(value);}};
    const retained=await openAccountBrowser(options);
    writeFileSync(path.join(retained.profileDir,'retained-session'),'synthetic-session');
    const other=ACCOUNTS[1]!;
    await openAccountBrowser({...options,query:other.id,routedAccountIds:[ACCOUNTS[0]!.id]});
    expect(launches[1].profileDirectories).not.toContain(launches[0].profileDirectory);
    expect(launches[1].routeKey).not.toBe(launches[0].routeKey);
    const state=JSON.parse(readFileSync(path.join(box.heliumRoot,'Local State'),'utf8'));
    expect(state.profile.info_cache[launches[0].profileDirectory]).toBeUndefined();
    expect(readFileSync(path.join(retained.profileDir,'retained-session'),'utf8')).toBe('synthetic-session');
    const registry=JSON.parse(readFileSync(path.join(box.dataDir,'plugins/account-pool-balanced/browser-profiles/registry.json'),'utf8'));
    expect(registry[ACCOUNTS[0]!.id]).toBeTruthy();
    await expect(openAccountBrowser({...options,routedAccountIds:[ACCOUNTS[0]!.id]})).rejects.toThrow('proxy is required');
    const fresh=await sandbox();let freshLaunch:any;
    await openAccountBrowser({...baseOptions(fresh),query:other.id,routedAccountIds:[ACCOUNTS[0]!.id],fetcher:geoFetcher,transportImpl:async(value:any)=>{freshLaunch=value;}});
    expect(freshLaunch.profileDirectories).toHaveLength(ACCOUNTS.length-1);
  });

  it('allocates only the selected account in a separate root for a bound proxy, without changing shared profiles',async()=>{
    const box=await sandbox();let launch:any;
    const options={...baseOptions(box),query:ACCOUNTS[0]!.id,proxyUrl:'http://fixture:synthetic@proxy.example:18444/',signInHosts:[],fetcher:geoFetcher,transportImpl:async(value:any)=>{launch=value;}};
    const first=await openAccountBrowser(options);
    expect(first.profileDir).toContain('Pool Routed Accounts/'+ACCOUNTS[0]!.id);
    expect(launch.profileDirectories).toHaveLength(1);expect(launch.proxyUrl).toBe(options.proxyUrl);
    expect(launch.routeKey).toMatch(/^[a-f0-9]{64}$/);
    const listed=await listBrowserProfiles({...options,routedAccountIds:[ACCOUNTS[0]!.id]});
    expect(listed[0]?.profileDir).toBe(first.profileDir);expect(listed[0]?.exists).toBe(true);
    expect(existsSync(path.join(box.dataDir,'plugins/account-pool-balanced/browser-profiles/registry.json'))).toBe(false);
  });

  it.each(["claude", "codex", "kimi", "zai", "opencode-go", "cursor", "devin"] as const)("uses the default destination for %s and reuses its profile", async (provider) => {
    const box = await sandbox();
    const selected = account({ id: ACCOUNTS[0]!.id, provider, label: "Synthetic", email: "person@example.test" });
    const options = { ...baseOptions(box), accounts: [selected], query: selected.id, readVpn: verifiedVpn, fetcher: geoFetcher, spawnImpl: fakeSpawn().spawnImpl };
    const first = await openAccountBrowser(options);
    expect(first.url).toBe("about:blank");
    const second = await openAccountBrowser(options);
    expect(second.profileDir).toBe(first.profileDir);
  });
  it("enables native restore once for every managed profile before launch", async () => {
    const box = await sandbox();
    const registryFile = path.join(box.dataDir, "plugins/account-pool-balanced/browser-profiles/registry.json");
    for (const selected of ACCOUNTS) {
      const entry = await ensureProfile(selected, { heliumRoot: box.heliumRoot, registryFile });
      writeFileSync(path.join(box.heliumRoot, entry.profileDirectory, "Preferences"), JSON.stringify({ session: { restore_on_startup: 5, startup_urls: ["https://example.test/start"] }, unrelated: { keep: true } }));
    }
    const prefs = () => Object.values(JSON.parse(readFileSync(registryFile, "utf8")) as Record<string, {profileDirectory:string}>).map(entry => path.join(box.heliumRoot, entry.profileDirectory, "Preferences"));
    const options = { ...baseOptions(box), query: ACCOUNTS[0]!.id, fetcher: geoFetcher, transportImpl: async () => {
      for (const file of prefs()) expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ session: { restore_on_startup: 1, startup_urls: ["https://example.test/start"] }, unrelated: { keep: true } });
    }};
    await openAccountBrowser(options);
    const first = prefs()[0]!;
    writeFileSync(first, JSON.stringify({ session: { restore_on_startup: 5 }, userChanged: true }));
    await openAccountBrowser({ ...options, transportImpl: async () => {} });
    expect(JSON.parse(readFileSync(first, "utf8"))).toEqual({ session: { restore_on_startup: 5 }, userChanged: true });
  });
  it("leaves malformed startup preferences untouched and does not launch", async () => {
    const box = await sandbox();
    const registryFile = path.join(box.dataDir, "plugins/account-pool-balanced/browser-profiles/registry.json");
    const entry = await ensureProfile(ACCOUNTS[0]!, { heliumRoot: box.heliumRoot, registryFile });
    const file = path.join(box.heliumRoot, entry.profileDirectory, "Preferences");
    const bytes = JSON.stringify({ session: ["invalid"], unrelated: true });
    writeFileSync(file, bytes);
    const transportImpl = vi.fn();
    await expect(openAccountBrowser({ ...baseOptions(box), query: ACCOUNTS[0]!.id, fetcher: geoFetcher, transportImpl })).rejects.toThrow("Invalid browser session preferences");
    expect(readFileSync(file, "utf8")).toBe(bytes);
    expect(JSON.parse(readFileSync(registryFile, "utf8"))[ACCOUNTS[0]!.id].sessionRestoreConfigured).toBeUndefined();
    expect(transportImpl).not.toHaveBeenCalled();
  });
  it("preserves saved browsing data and startup preferences on repeated opens", async () => {
    const box = await sandbox();
    const options = { ...baseOptions(box), query: ACCOUNTS[0]!.id, readVpn: verifiedVpn, fetcher: geoFetcher, spawnImpl: fakeSpawn().spawnImpl };
    const first = await openAccountBrowser(options);
    mkdirSync(path.join(first.profileDir, "Sessions"), { recursive: true });
    const saved = {
      History: "synthetic-history-bytes",
      Cookies: "synthetic-cookie-bytes",
      "Sessions/Session_1": "synthetic-session-bytes",
      Preferences: JSON.stringify({ profile: { name: first.profileName }, session: { restore_on_startup: 1 } }),
    };
    for (const [name, bytes] of Object.entries(saved)) writeFileSync(path.join(first.profileDir, name), bytes);
    await openAccountBrowser(options);
    await openAccountBrowser({ ...options, url: "https://example.test/login" });
    for (const [name, bytes] of Object.entries(saved)) expect(readFileSync(path.join(first.profileDir, name), "utf8")).toBe(bytes);
  });
  it("refuses guarded providers without verified VPN evidence", async () => {
    const box = await sandbox();
    await expect(
      openAccountBrowser({
        ...baseOptions(box),
        query: "a@example.test",
        readVpn: () => Promise.resolve(UNVERIFIED),
        fetcher: geoFetcher,
        spawnImpl: fakeSpawn().spawnImpl,
      }),
    ).rejects.toThrow(/verified_ipv4/);
  });
  it("fails closed when the exit timezone is unknown for a guarded account", async () => {
    const box = await sandbox();
    const logs: string[] = [];
    const err = await openAccountBrowser({
      ...baseOptions(box),
      query: "a@example.test",
      proxyUrl: "http://secretuser:secretpass@proxy.example:18444/",
      signInHosts: [],
      readVpn: verifiedVpn,
      fetcher: () => Promise.resolve(null),
      logGeo: (line) => logs.push(line),
      spawnImpl: fakeSpawn().spawnImpl,
    }).catch(e => e as Error);
    if (!(err instanceof Error)) throw Error("Expected browser failure");
    expect(err).toBeInstanceOf(BrowserLaunchError);
    expect(err.message).toMatch(/timezone/);
    expect(extractBrowserLaunchErrorCode(err)).toBe("exit_geo_unavailable");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("[account-pool:browser-geo]");
    expect(logs[0]).toContain('"routed":true');
    expect(logs[0]).not.toContain("secretuser");
    expect(logs[0]).not.toContain("secretpass");
    expect(logs[0]).not.toContain("proxy.example");
    expect(logs[0]).not.toContain("https://");
  });
  it("opens routed browser when primary geo fails and fallback geo succeeds", async () => {
    const box = await sandbox();
    const { spawnImpl, captured } = fakeSpawn();
    const logs: string[] = [];
    let calls = 0;
    const result = await openAccountBrowser({
      ...baseOptions(box),
      query: "a@example.test",
      proxyUrl: "http://secretuser:secretpass@proxy.example:18444/",
      signInHosts: [],
      readVpn: verifiedVpn,
      fetcher: async () => (++calls === 1 ? null : { success: true, timezone: { id: "Europe/Berlin" }, city: "Berlin", country_code: "DE" }),
      logGeo: (line) => logs.push(line),
      spawnImpl,
    });
    expect(result.timezone).toBe("Europe/Berlin");
    expect(captured[0]?.env?.TZ).toBe("Europe/Berlin");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('"ok":true');
    expect(logs[0]).not.toContain("secretpass");
    expect(logs[0]).not.toContain("proxy.example");
  });
  it("fails fast with proxy_connect_timeout and zero Helium launches when assigned proxy hangs", async () => {
    const box = await sandbox();
    const openSockets = new Set<net.Socket>();
    const blackhole = net.createServer((socket) => {
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
      // Accept TCP but never reply to CONNECT (emulates hung proxy / ConnectTimeout).
    });
    await new Promise<void>(resolve => blackhole.listen(0, "127.0.0.1", resolve));
    const port = (blackhole.address() as { port: number }).port;
    const proxyUrl = `http://hanguser:hangpass@127.0.0.1:${port}/`;
    const { spawnImpl, captured } = fakeSpawn();
    const diagnostics: GeoAttemptDiagnostic[] = [];
    const logs: string[] = [];
    const started = Date.now();
    try {
      const err = await openAccountBrowser({
        ...baseOptions(box),
        query: "a@example.test",
        proxyUrl,
        readVpn: verifiedVpn,
        geoTimeoutMs: 250,
        onGeoDiagnostic: (entry) => diagnostics.push(entry),
        logGeo: (line) => logs.push(line),
        spawnImpl,
      }).catch(e => e as unknown);
      const elapsedMs = Date.now() - started;
      if (!(err instanceof Error)) throw Error("Expected proxy timeout failure");
      expect(err).toBeInstanceOf(BrowserLaunchError);
      expect(extractBrowserLaunchErrorCode(err)).toBe("proxy_connect_timeout");
      expect(elapsedMs).toBeLessThan(2500);
      expect(diagnostics.length).toBeGreaterThanOrEqual(1);
      expect(diagnostics.every(d => d.outcome === "proxy_timeout" && d.routed === true)).toBe(true);
      expect(captured).toHaveLength(0);
      expect(logs).toHaveLength(1);
      expect(logs[0]).not.toContain("hanguser");
      expect(logs[0]).not.toContain("hangpass");
      expect(logs[0]).not.toContain("127.0.0.1");
    } finally {
      for (const s of openSockets) s.destroy();
      await new Promise<void>(resolve => blackhole.close(() => resolve()));
    }
  });
  it("fails fast with proxy_unreachable and zero Helium launches when assigned proxy refuses connections", async () => {
    const box = await sandbox();
    const probe = net.createServer();
    await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
    const closedPort = (probe.address() as { port: number }).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const proxyUrl = `http://refuseuser:refusepass@127.0.0.1:${closedPort}/`;
    const { spawnImpl, captured } = fakeSpawn();
    const diagnostics: GeoAttemptDiagnostic[] = [];
    const logs: string[] = [];
    const err = await openAccountBrowser({
      ...baseOptions(box),
      query: "a@example.test",
      proxyUrl,
      readVpn: verifiedVpn,
      fetcher: createGeoFetcher(proxyUrl, 1000),
      onGeoDiagnostic: (entry) => diagnostics.push(entry),
      logGeo: (line) => logs.push(line),
      spawnImpl,
    }).catch(e => e as unknown);
    if (!(err instanceof Error)) throw Error("Expected proxy unreachable failure");
    expect(err).toBeInstanceOf(BrowserLaunchError);
    expect(extractBrowserLaunchErrorCode(err)).toBe("proxy_unreachable");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.outcome).toBe("proxy_connect");
    expect(diagnostics[0]?.errorCode).toBe("ECONNREFUSED");
    expect(captured).toHaveLength(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain("refuseuser");
    expect(logs[0]).not.toContain("refusepass");
    expect(logs[0]).not.toContain("127.0.0.1");
  });
  it("refuses an isolated browser without a live supervisor", async () => {
    const box = await sandbox();
    await expect(openAccountBrowser({
      ...baseOptions(box), query: "a@example.test", readVpn: verifiedVpn,
      fetcher: geoFetcher, listRunning: async () => [42], spawnImpl: fakeSpawn().spawnImpl,
    })).rejects.toThrow(/without a live transport supervisor/);
  });
  it("reuses existing native profile data without making another copy", async () => {
    const box = await sandbox();
    const registryFile = path.join(box.dataDir, "plugins", "account-pool-balanced", "browser-profiles", "registry.json");
    const entry = { profileDirectory: "Profile 1", profileName: "Claude · a@example.test", createdAt: 1 };
    const source = path.join(box.heliumRoot, entry.profileDirectory);
    mkdirSync(source, { recursive: true }); mkdirSync(path.dirname(registryFile), { recursive: true });
    writeFileSync(registryFile, JSON.stringify({ [ACCOUNTS[0]!.id]: entry }));
    writeFileSync(path.join(source, "fixture-state"), "synthetic opaque state");
    writeFileSync(path.join(source, "Preferences"), JSON.stringify({ profile: { name: "saved email" }, custom: true }));
    const opts = { ...baseOptions(box), query: "a@example.test", readVpn: verifiedVpn, fetcher: geoFetcher, spawnImpl: fakeSpawn().spawnImpl };
    const result = await openAccountBrowser(opts);
    expect(result.profileDir).toBe(realpathSync(source));
    expect(readFileSync(path.join(result.profileDir, "fixture-state"), "utf8")).toBe("synthetic opaque state");
    expect(JSON.parse(readFileSync(path.join(result.profileDir, "Preferences"), "utf8")).custom).toBe(true);
    writeFileSync(path.join(result.profileDir, "fixture-state"), "new settings");
    await openAccountBrowser(opts);
    expect(readFileSync(path.join(result.profileDir, "fixture-state"), "utf8")).toBe("new settings");
    expect(readFileSync(path.join(source, "fixture-state"), "utf8")).toBe("new settings");
  });
  it.each(["final", "alias", "isolated"])("checks real native processes before migration (%s)", async mode => {
    const box = await sandbox(); const registryFile = path.join(box.dataDir, "plugins", "account-pool-balanced", "browser-profiles", "registry.json");
    mkdirSync(path.join(box.heliumRoot, "Profile 1"), { recursive: true });
    mkdirSync(path.dirname(registryFile), { recursive: true });
    writeFileSync(path.join(box.heliumRoot, "Profile 1", "Preferences"), JSON.stringify({ custom: true }));
    writeFileSync(registryFile, JSON.stringify({ [ACCOUNTS[0]!.id]: { profileDirectory: "Profile 1", profileName: "saved", createdAt: 1 } }));
    const executable = path.join(box.dataDir, "synthetic-native-browser");
    writeFileSync(executable, `#!${process.execPath}\nsetInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000);`, { mode: 0o700 });
    const dataRootArg = mode === "isolated" ? path.join(realpathSync(box.heliumRoot), "Pool Accounts", "Profile 99")
      : mode === "final" ? realpathSync(box.heliumRoot) : box.heliumRoot + "/.";
    const native = spawnProcess(executable, [`--user-data-dir=${dataRootArg}`, ...(mode === "alias" ? ["about:blank"] : [])], { stdio: "ignore" });
    await new Promise<void>((resolve, reject) => { native.once("spawn", resolve); native.once("error", reject); });
    let launched = false;
    try {
      const opening = openAccountBrowser({ accounts: ACCOUNTS, dataDir: box.dataDir, heliumRoot: box.heliumRoot,
        pluginId: "account-pool-balanced", query: "a@example.test", readVpn: verifiedVpn, fetcher: geoFetcher,
        env: { PATH: process.env.PATH, POOL_BROWSER_EXECUTABLE: executable },
        transportImpl: async () => { launched = true; },
      });
      await expect(opening).rejects.toThrow(/Close Helium once/);
      expect(launched).toBe(false);
      expect(JSON.parse(readFileSync(registryFile, "utf8"))[ACCOUNTS[0]!.id].isolated).toBeUndefined();
    } finally { native.kill(); await new Promise(resolve => native.once("exit", resolve)); }
  });
  it("launches Helium with the native profile and the exit timezone", async () => {
    const box = await sandbox();
    const { spawnImpl, captured } = fakeSpawn();
    const result = await openAccountBrowser({
      ...baseOptions(box),
      query: "a@example.test",
      readVpn: verifiedVpn,
      fetcher: geoFetcher,
      spawnImpl,
    });
    expect(result.timezone).toBe("Europe/Amsterdam");
    expect(result.url).toBe("about:blank");
    expect(result.profileName).toBe("Claude · a@example.test");
    expect(result.profileDirectory).toBe("Profile 1");
    expect(captured).toHaveLength(1);
    const launch = captured[0]!;
    expect(launch.env?.TZ).toBe("Europe/Amsterdam");
    expect(launch.args.join(" ")).toContain("--profile-directory=Profile 1");
    expect(launch.args).toContain("--user-data-dir=" + realpathSync(box.heliumRoot));
  });
  it("requires verified VPN for the shared browser even when selecting Kimi", async () => {
    const box = await sandbox();
    await expect(openAccountBrowser({ ...baseOptions(box), query: "kimi",
      readVpn: () => Promise.resolve(UNVERIFIED), fetcher: geoFetcher, spawnImpl: fakeSpawn().spawnImpl,
    })).rejects.toThrow(/verified_ipv4/);
  });
  it("honours an explicit --url", async () => {
    const box = await sandbox();
    const { spawnImpl, captured } = fakeSpawn();
    await openAccountBrowser({
      ...baseOptions(box),
      query: "kimi",
      url: "https://example.test/settings",
      fetcher: geoFetcher,
      spawnImpl,
    });
    expect(captured[0]?.args.at(-1)).toBe("https://example.test/settings");
  });
  it("throws when no Helium executable exists", async () => {
    const box = await sandbox();
    await expect(
      openAccountBrowser({
        ...baseOptions(box),
        query: "kimi",
        exists: () => false,
        fetcher: geoFetcher,
        spawnImpl: fakeSpawn().spawnImpl,
      }),
    ).rejects.toThrow(/Helium executable not found/);
  });
  it("throws when the browser exits during launch", async () => {
    const box = await sandbox();
    const impl = () => {
      const child = new FakeChild();
      queueMicrotask(() => child.emit("exit", 1));
      return child;
    };
    await expect(
      openAccountBrowser({
        ...baseOptions(box),
        query: "kimi",
        fetcher: geoFetcher,
        spawnImpl: impl as never,
      }),
    ).rejects.toThrow(/exited during launch/);
  });
});

describe("listBrowserProfiles", () => {
  it("joins accounts with the registry", async () => {
    const box = await sandbox();
    const { spawnImpl } = fakeSpawn();
    await openAccountBrowser({
      ...baseOptions(box),
      query: "kimi",
      fetcher: geoFetcher,
      spawnImpl,
    });
    const rows = await listBrowserProfiles({
      accounts: ACCOUNTS,
      dataDir: box.dataDir,
      pluginId: "account-pool-balanced",
      heliumRoot: box.heliumRoot,
    });
    const kimi = rows.find((row) => row.provider === "kimi")!;
    expect(kimi.profileName).toBe("Kimi · Kimi");
    expect(kimi.exists).toBe(true);
    expect(kimi.updatedAt).not.toBeNull();
    const primary = rows.find((row) => row.label === "Primary")!;
    expect(primary.exists).toBe(true);
    expect(primary.profileDirectory).toBe("Profile 1");
  });
});

describe("Codex account awaiting sign-in", () => {
  const draft = account({ id: "66666666-6666-4666-8666-666666666666", provider: "codex", label: "Prepared Codex", email: "same@example.test", draft: true, enabled: false });
  const claude = account({ id: "77777777-7777-4777-8777-777777777777", provider: "claude", label: "Same mailbox", email: "same@example.test" });
  it("opens its own named profile before sign-in, separate from a same-email Claude account", async () => {
    const box = await sandbox();
    const { spawnImpl, captured } = fakeSpawn();
    const options = { ...baseOptions(box), accounts: [claude, draft], readVpn: verifiedVpn, fetcher: geoFetcher, spawnImpl };
    const codex = await openAccountBrowser({ ...options, query: draft.id });
    expect(codex.profileName).toBe("Codex · same@example.test");
    const other = await openAccountBrowser({ ...options, query: claude.id });
    expect(other.profileName).toBe("Claude · same@example.test");
    expect(other.profileDirectory).not.toBe(codex.profileDirectory);
    expect(captured[0]!.args.join(" ")).toContain(`--profile-directory=${codex.profileDirectory}`);
    const rows = await listBrowserProfiles({ accounts: [claude, draft], dataDir: box.dataDir, pluginId: "account-pool-balanced", heliumRoot: box.heliumRoot });
    expect(rows.find(row => row.accountId === draft.id)).toMatchObject({ provider: "codex", profileName: "Codex · same@example.test", exists: true });
  });
});
