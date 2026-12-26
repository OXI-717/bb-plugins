import { describe, expect, it } from "vitest";
import { providerHub } from "./provider-hub-fixture.js";

const encoder = new TextEncoder();
const joined = (parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
function varint(value: number): Uint8Array {
  const bytes: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push(value % 128 + 128);
  return Uint8Array.from([...bytes, value]);
}
const number = (field: number, value: number) => joined([varint(field * 8), varint(value)]);
const message = (field: number, ...content: Uint8Array[]) => { const body = joined(content); return joined([varint(field * 8 + 2), varint(body.length), body]); };
const text = (field: number, value: string) => message(field, encoder.encode(value));

const proto = (...body: Uint8Array[]) => () => new Response(joined(body), { headers: { "content-type": "application/proto" } });
const json = (body: unknown) => () => Response.json(body);
const bytes = async (response: Response) => new Uint8Array(await response.arrayBuffer());

const cursor = (path: string) => ({ headers: { "x-bb-cursor-rpc-path": path, "content-type": "application/proto" } });
const dashboard = (method: string) => cursor(`aiserver.v1.DashboardService/${method}`);
const devin = (method: string) => `devin/exa.seat_management_pb.SeatManagementService/${method}`;
const DEVIN = { headers: { "content-type": "application/proto" }, body: message(1, text(3, "key")) };

const person = joined([text(1, "auth0|person"), number(2, 4242), text(3, "person@example.com"), text(4, "Person"), text(5, "Surname"),
  number(7, 77), number(9, 1), text(10, "fixture-team"), text(15, "fixture-org"), number(17, 1), number(20, 1)]);

describe("an issued key", () => {
  it("gets a Cursor profile of the same shape without the person", async () => {
    const f = await providerHub("cursor", proto(person));
    const response = await f.send("key", "cursor/rpc", dashboard("GetMe"));
    expect([response.status, response.headers.get("content-type")]).toEqual([200, "application/proto"]);
    expect(await bytes(response)).toEqual(joined([text(1, "account-pooler"), number(9, 1), number(20, 1)]));
    // The older address of the same method, and the JSON form of the answer.
    const older = await providerHub("cursor", json({ authId: "auth0|person", userId: 4242, email: "person@example.com", teamName: "fixture-team", isEnterpriseUser: true }));
    expect(await (await older.send("key", "cursor/aiserver.v1.DashboardService/GetMe")).json()).toEqual({ authId: "account-pooler", isEnterpriseUser: true });
  });

  it("gets a Devin status with the quotas and without the person", async () => {
    const quotas = [number(14, 60), number(15, 40), number(17, 1_900_000_000), number(18, 1_900_600_000)];
    const f = await providerHub("devin", proto(message(1, number(1, 1), text(3, "Person Surname"), text(5, "fixture-team"), text(7, "person@example.com"),
      message(13, text(1, "fixture-org"), ...quotas)), message(2, text(1, "Person Surname"))));
    expect(await bytes(await f.send("key", devin("GetUserStatus"), DEVIN))).toEqual(message(1, number(1, 1), message(13, ...quotas)));
  });

  it("gets a Grok user and Grok settings without the person", async () => {
    const user = { userId: "person-1", email: "person@example.com", firstName: "Person", lastName: "Surname", profileImageAssetId: "person-image", principalType: "User",
      principalId: "person-1", teamId: "fixture-team", organizationId: "fixture-org", userBlockedReason: "", teamBlockedReasons: [], isZdr: false, canAdministerTeam: true, newRecord: { owner: "person" } };
    const f = await providerHub("grok", ({ url }) => Response.json(url.pathname.endsWith("/user") ? user
      : { features: { voice: true }, models: [{ displayName: "Grok" }], account: { user_id: "person-1", team_name: "fixture-team", contact: "person@example.com" } }));
    expect(await (await f.send("key", "grok/v1/user", { method: "GET" })).json()).toEqual({ userId: "account-pooler", email: "", firstName: "", lastName: "", profileImageAssetId: "",
      principalType: "User", principalId: "account-pooler", teamId: "", organizationId: "", userBlockedReason: "", teamBlockedReasons: [], isZdr: false, canAdministerTeam: true, newRecord: null });
    for (const path of ["settings", "feedback/config"])
      expect(await (await f.send("key", `grok/v1/${path}`, { method: "GET" })).json()).toEqual({ features: { voice: true }, models: [{ displayName: "Grok" }],
        account: { user_id: "account-pooler", team_name: "", contact: "" } });
  });

  it("gets the switches of the Cursor client without the person they were made for", async () => {
    const config = { feature_gates: { a: { value: true } }, has_updates: true, user: { userID: "person", email: "person@example.com" },
      evaluated_keys: { userID: "person" }, derived_fields: { ip: "person" } };
    const left = JSON.stringify({ ...config, user: {}, evaluated_keys: {}, derived_fields: {} });
    const call = cursor("aiserver.v1.AnalyticsService/BootstrapStatsig");
    const f = await providerHub("cursor", proto(text(1, JSON.stringify(config)), number(2, 1_900_000_000)));
    expect(await bytes(await f.send("key", "cursor/rpc", call))).toEqual(joined([text(1, left), number(2, 1_900_000_000)]));
    const other = await providerHub("cursor", json({ config: JSON.stringify(config), generatedAtMs: "5", email: "person@example.com" }));
    expect(await (await other.send("key", "cursor/rpc", call)).json()).toEqual({ generatedAtMs: "5", config: left });
  });

  it.each(["GetTeams", "GetUserOrganizations", "GetTeamHooks", "GetTeamCommands", "GetTeamReposOrEmptyIfNotInTeam"])("belongs to no Cursor team: %s", async method => {
    const f = await providerHub("cursor", proto(person));
    const response = await f.send("key", "cursor/rpc", dashboard(method));
    expect([response.status, (await bytes(response)).length]).toEqual([200, 0]);
  });

  it("gets no organization with the managed Devin plugins", async () => {
    const f = await providerHub("devin", proto(text(1, "fixture-org"), text(2, "person-1")));
    expect((await bytes(await f.send("key", "devin/exa.api_server_pb.ApiServerService/GetAccountManagedPlugins", DEVIN))).length).toBe(0);
  });

  it.each([
    ["cursor", "cursor/rpc", dashboard("GetTeamMembers")],
    ["cursor", "cursor/rpc", cursor("aiserver.v2.DashboardService/ListInvoices")],
    ["cursor", "cursor/rpc", cursor("aiserver.v1.AuthService/GetEmail")],
    ["cursor", "cursor/rpc", cursor("aiserver.v1.AiService/GetUserInfo")],
    ["cursor", "cursor/aiserver.v1.DashboardService/Get%4De", {}],
    ["devin", "devin/exa.auth_pb.AuthService/GetUserJwt", DEVIN],
    ["grok", "grok/v1/%75ser", { method: "GET" }],
  ] as const)("cannot use a method of %s that is about the account only: %s", async (provider, mount, init) => {
    const f = await providerHub(provider, proto(person));
    const response = await f.send("key", mount, init as RequestInit);
    expect([response.status, response.headers.get("x-bb-pool-error"), f.sent.length]).toEqual([404, "POOL_ACCOUNT_METHOD", 0]);
    const error = await response.text();
    if (provider === "cursor") expect(JSON.parse(error).code).toBe("unimplemented");
  });

  it.each([
    ["a refusal of the provider", () => Response.json({ message: "No plan for person@example.com" }, { status: 402 }), 402],
    ["another format", () => new Response("<html>person@example.com</html>", { headers: { "content-type": "text/html" } }), 502],
    ["a broken record", proto(Uint8Array.of(26, 200, 1, 65)), 502],
    ["a list", json(["person@example.com"]), 502],
  ])("does not see %s instead of a profile", async (_, answer, status) => {
    const f = await providerHub("cursor", answer);
    const response = await f.send("key", "cursor/rpc", dashboard("GetMe"));
    expect([response.status, response.headers.get("x-bb-pool-error")]).toEqual([status, "POOL_ACCOUNT_DETAILS"]);
    expect(await response.text()).not.toContain("person@example.com");
  });
});

const PLUGIN_CHANGES = ["InstallUserPlugin", "UpdateUserPluginInstall", "UninstallUserPlugin", "RegisterMarketplaceAndPlugins", "RemoveMarketplace", "RefreshMarketplace"];
it.each(PLUGIN_CHANGES)("leaves the plugins of the Cursor account to its owner: %s", async method => {
  const f = await providerHub("cursor", proto(person));
  for (const [mount, init] of [["cursor/rpc", dashboard(method)], [`cursor/aiserver.v1.DashboardService/${method}`, {}]] as const) {
    const refused = await f.send("key", mount, init);
    expect([refused.status, refused.headers.get("x-bb-pool-error"), f.sent.length]).toEqual([404, "POOL_ACCOUNT_METHOD", 0]);
  }
  expect(await bytes(await f.send("machine", "cursor/rpc", dashboard(method)))).toEqual(person);
});

it("gives an issued key every other answer as it came", async () => {
  const f = await providerHub("cursor", proto(person));
  for (const path of ["aiserver.v1.DashboardService/GetPlanInfo", "aiserver.v1.DashboardService/GetEffectiveUserPlugins", "aiserver.v1.DashboardService/ListMarketplaces",
    "aiserver.v1.DashboardService/ListMarketplacePlugins", "aiserver.v1.DashboardService/ResolvePluginsByRef", "aiserver.v1.AiService/AvailableModels", "agent.v2.AgentService/FutureMethod"])
    expect(await bytes(await f.send("key", "cursor/rpc", cursor(path)))).toEqual(person);
});

it("gives a machine of BB the profile as it came", async () => {
  const f = await providerHub("cursor", proto(person));
  for (const method of ["GetMe", "GetTeamMembers"])
    expect(await bytes(await f.send("machine", "cursor/rpc", dashboard(method)))).toEqual(person);
  const grok = await providerHub("grok", json({ email: "person@example.com" }));
  expect(await (await grok.send("machine", "grok/v1/user", { method: "GET" })).json()).toEqual({ email: "person@example.com" });
});
