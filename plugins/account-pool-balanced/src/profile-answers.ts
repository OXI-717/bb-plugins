import type { PoolProvider } from "./contracts.js";
import { CURSOR_RPC_PATH_HEADER } from "./cursor-rpc.js";
import { concat, readVarint, skipVarint, text, varint } from "./devin-adapter.js";
import { mountedPathSuffix } from "./provider-adapter.js";

/*
 * Some clients ask the provider who is signed in. The holder of an issued key works on an account of
 * the pool, not on their own, so they get an answer of the same shape without the person: no name, no
 * address, no organization. Plan, quotas and settings stay, because clients work with them.
 */

const NAME = "account-pooler";
type Json = Record<string, unknown>;
type Rewrite = { proto?: (bytes: Uint8Array) => Uint8Array; json: (value: Json) => unknown };
/** `refuse`: only the account itself has a use for this method. */
export type ProfileRule = Rewrite | "refuse" | null;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const pick = (value: unknown, keep: (item: unknown, key: string) => boolean): Json =>
  isObject(value) ? Object.fromEntries(Object.entries(value).filter(([key, item]) => keep(item, key))) : {};

type Field = { field: number; wire: number; raw: Uint8Array; content: Uint8Array };
function protoFields(message: Uint8Array): Field[] {
  const found: Field[] = [];
  let offset = 0;
  while (offset < message.length) {
    const start = offset;
    const [tag, afterTag] = readVarint(message, offset);
    const wire = tag % 8;
    let from = afterTag;
    if (wire === 0) offset = skipVarint(message, afterTag);
    else if (wire === 1 || wire === 5) offset = afterTag + (wire === 1 ? 8 : 4);
    else if (wire === 2) { const [length, after] = readVarint(message, afterTag); from = after; offset = after + length; }
    else throw new Error("Unsupported protobuf wire type.");
    if (offset > message.length) throw new Error("Truncated protobuf field.");
    found.push({ field: Math.floor(tag / 8), wire, raw: message.subarray(start, offset), content: message.subarray(from, offset) });
  }
  return found;
}
const nested = (field: number, content: Uint8Array) => concat([varint(field * 8 + 2), varint(content.length), content]);
/** Numbers and switches only: names, addresses and nested records are of the other wire types. */
const scalars = (fields: Field[], keep: (field: number) => boolean = () => true) =>
  fields.filter(({ field, wire }) => wire === 0 && keep(field)).map(({ raw }) => raw);
const only = (message: Uint8Array, field: number) => protoFields(message).filter(item => item.field === field && item.wire === 2);

const EMPTY: Rewrite = { proto: () => new Uint8Array(), json: () => ({}) };

// GetMeResponse: 1 auth_id, 9 is_enterprise_user, 20 scm_only_restricted. The rest describes the person and the team.
const CURSOR_ME: Rewrite = {
  proto: bytes => concat([text(1, NAME), ...scalars(protoFields(bytes), field => field === 9 || field === 20)]),
  json: value => ({ authId: NAME, ...pick(value, (item, key) => typeof item === "boolean" && ["isEnterpriseUser", "scmOnlyRestricted"].includes(key)) }),
};

/** The switches of the client. They come together with the person for whom they were computed. */
function statsigConfig(config: string): string {
  const parsed: unknown = JSON.parse(config);
  if (!isObject(parsed)) throw new Error("Invalid client configuration.");
  return JSON.stringify(Object.fromEntries(Object.entries(parsed).map(([key, value]) =>
    [key, ["user", "evaluated_keys", "derived_fields"].includes(key) ? {} : value])));
}
// BootstrapStatsigResponse: 1 config, a JSON text, 2 generated_at_ms.
const CURSOR_SWITCHES: Rewrite = {
  proto: bytes => concat([...only(bytes, 1).map(({ content }) => text(1, statsigConfig(new TextDecoder("utf-8", { fatal: true }).decode(content)))),
    ...scalars(protoFields(bytes), field => field === 2)]),
  json: value => ({ ...pick(value, (_, key) => key === "generatedAtMs"), ...(typeof value.config === "string" && value.config ? { config: statsigConfig(value.config) } : {}) }),
};

/** What the Cursor client asks its dashboard for: plan, quotas, plugins, settings. */
const CURSOR_DASHBOARD = new Set([
  "GetHardLimit", "GetCliDownloadUrl", "GetGlobalCommands", "GetTeamAdminSettingsOrEmptyIfNotInTeam", "GetCurrentPeriodUsage",
  "GetPlanInfo", "GetMonthlyBillingCycle", "GetAggregatedUsageEvents", "GetUserPrivacyMode", "ListMarketplacePlugins",
  "InstallUserPlugin", "UpdateUserPluginInstall", "UninstallUserPlugin", "GetEffectiveUserPlugins", "ResolvePluginsByRef",
  "ListMarketplaces", "RemoveMarketplace", "RefreshMarketplace", "RegisterMarketplaceAndPlugins", "GetManagedSkills",
]);
const CURSOR_TEAM = new Set(["GetTeams", "GetUserOrganizations", "GetTeamReposOrEmptyIfNotInTeam", "GetTeamHooks", "GetTeamCommands"]);

function cursorRule(path: string): ProfileRule {
  const [, service, method] = /^aiserver\.v\d+\.(\w+)\/(\w+)$/.exec(path) ?? [];
  if (!service || !method) return null;
  if (service === "AnalyticsService" && method === "BootstrapStatsig") return CURSOR_SWITCHES;
  if (service === "DashboardService") return method === "GetMe" ? CURSOR_ME : CURSOR_TEAM.has(method) ? EMPTY
    : CURSOR_DASHBOARD.has(method) ? null : "refuse";
  return service === "AuthService" || method === "GetUserInfo" || method.startsWith("Admin") ? "refuse" : null;
}

// GetUserStatusResponse: 1 user_status, in it 13 plan_status with the quotas.
const DEVIN_STATUS: Rewrite = {
  proto: bytes => concat(only(bytes, 1).map(({ content }) => nested(1, concat([
    ...scalars(protoFields(content)),
    ...only(content, 13).map(plan => nested(13, concat(scalars(protoFields(plan.content))))),
  ])))),
  json: value => {
    const simple = (item: unknown) => typeof item === "boolean" || typeof item === "number";
    const status = isObject(value.userStatus) ? value.userStatus : {};
    return { userStatus: { ...pick(status, simple), ...(isObject(status.planStatus) ? { planStatus: pick(status.planStatus, simple) } : {}) } };
  },
};
const DEVIN: Readonly<Record<string, ProfileRule>> = {
  GetUserStatus: DEVIN_STATUS,
  GetAccountManagedPlugins: EMPTY,
  // A pass of the account itself, signed by the provider. It cannot be given out without the person.
  GetUserJwt: "refuse",
};

const PERSON_ID = /(?:^|_)(?:user|team|org|organi[sz]ation|principal|account)_?ids?$/i;
const PERSON_TEXT = /(?:^|_)(?:e_?mail|(?:first|last|full|given|family|user|team|org|organi[sz]ation|account)_?name|(?:profile_?)?(?:image|picture|avatar)(?:_?(?:url|asset_?id))?)s?$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Takes the person out of an answer that has more than the person in it. */
function withoutPerson(value: unknown): unknown {
  if (typeof value === "string") return EMAIL.test(value) ? "" : value;
  if (Array.isArray(value)) return value.map(withoutPerson);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const name = key.replace(/([a-z\d])([A-Z])/g, "$1_$2").replaceAll("-", "_");
    if (PERSON_ID.test(name)) return [key, typeof item === "string" && item !== "" ? NAME : null];
    return [key, PERSON_TEXT.test(name) ? (typeof item === "string" ? "" : null) : withoutPerson(item)];
  }));
}
const GROK_SETTINGS: Rewrite = { json: withoutPerson };
const GROK_USER: Rewrite = {
  json: value => Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (typeof item === "boolean" || item === null || ["principalType", "userBlockedReason", "teamBlockedReasons"].includes(key)) return [key, item];
    if (typeof item !== "string") return [key, null];
    return [key, /^(?:user|principal)Id$/.test(key) ? NAME : ""];
  })),
};
const GROK: Readonly<Record<string, ProfileRule>> = { user: GROK_USER, settings: GROK_SETTINGS, "feedback/config": GROK_SETTINGS };

/** What an issued key gets instead of the provider's answer to this request. Null: the answer itself. */
export function profileRule(provider: PoolProvider, request: Request): ProfileRule {
  if (provider !== "cursor" && provider !== "devin" && provider !== "grok") return null;
  const path = (provider === "cursor" ? request.headers.get(CURSOR_RPC_PATH_HEADER) : null) ??
    mountedPathSuffix(request, provider === "grok" ? "grok/v1/" : `${provider}/`);
  // The provider would read an escaped name in its own way.
  if (path.includes("%")) return "refuse";
  if (provider === "cursor") return cursorRule(path);
  const table = provider === "grok" ? GROK : DEVIN, name = provider === "grok" ? path : path.slice(path.lastIndexOf("/") + 1);
  return Object.hasOwn(table, name) ? table[name]! : null;
}

/** The answer without the person, or null when it is none that Pooler can read. */
export async function anonymousAnswer(rule: Rewrite, response: Response): Promise<Response | null> {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  try {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!response.ok) return null;
    let body: Uint8Array | string;
    if (type === "application/json") {
      const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!isObject(value)) return null;
      body = JSON.stringify(rule.json(value));
    } else if (type === "application/proto" && rule.proto) body = rule.proto(bytes);
    else return null;
    const headers = new Headers(response.headers);
    // They describe the answer of the provider.
    for (const name of ["content-length", "etag", "content-md5", "digest", "content-digest", "repr-digest"]) headers.delete(name);
    return new Response(body as BodyInit, { status: response.status, headers });
  } catch { return null; }
}
