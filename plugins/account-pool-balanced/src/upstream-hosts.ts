import type { AccountPoolConfig, PoolProvider } from "./contracts.js";

/*
 * Where Pooler may send the access of an account: the provider's own servers, over https. This is the
 * only list of them. The owner of the BB server can add an address of their own in the environment.
 */

type AddressField = Extract<keyof AccountPoolConfig, `${string}UpstreamBaseUrl`>;
type Address = { field: AddressField; provider: PoolProvider; name: string; hosts: readonly [string, ...string[]] };
const ADDRESSES: readonly Address[] = [
  { field: "anthropicUpstreamBaseUrl", provider: "claude", name: "Claude", hosts: ["api.anthropic.com"] },
  { field: "codexUpstreamBaseUrl", provider: "codex", name: "Codex", hosts: ["chatgpt.com", "api.openai.com"] },
  { field: "kimiUpstreamBaseUrl", provider: "kimi", name: "Kimi", hosts: ["api.kimi.com", "api.moonshot.ai", "api.moonshot.cn"] },
  { field: "zaiUpstreamBaseUrl", provider: "zai", name: "Z.ai", hosts: ["api.z.ai", "open.bigmodel.cn"] },
  { field: "opencodeGoUpstreamBaseUrl", provider: "opencode-go", name: "OpenCode Go", hosts: ["opencode.ai"] },
  { field: "opencodeFreeUpstreamBaseUrl", provider: "opencode-go", name: "OpenCode", hosts: ["opencode.ai"] },
  { field: "neuraldeepUpstreamBaseUrl", provider: "neuraldeep", name: "NeuralDeep", hosts: ["api.neuraldeep.ru"] },
  { field: "cursorUpstreamBaseUrl", provider: "cursor", name: "Cursor", hosts: ["api2.cursor.sh", "api3.cursor.sh"] },
  { field: "devinUpstreamBaseUrl", provider: "devin", name: "Devin", hosts: ["server.codeium.com"] },
  { field: "grokUpstreamBaseUrl", provider: "grok", name: "Grok", hosts: ["api.x.ai", "cli-chat-proxy.grok.com"] },
];

export const UPSTREAM_ORIGINS_ENV = "BB_POOL_UPSTREAM_ORIGINS";

/** Addresses outside the list that were saved before it existed: `field` to origin. They go on working. */
export type KeptOrigins = Partial<Record<AddressField, string>>;
export type CustomUpstream = { provider: PoolProvider; name: string; host: string; allowed: boolean };

export interface UpstreamHosts {
  allows(provider: PoolProvider, url: URL): boolean;
  /** Why the change must not be saved, or null. A field that keeps its value is no change. */
  refusal(current: AccountPoolConfig, next: AccountPoolConfig): string | null;
  /** Addresses in use that are not the provider's own. */
  custom(settings: AccountPoolConfig): CustomUpstream[];
}

const official = (address: Address, url: URL) =>
  url.protocol === "https:" && url.port === "" && address.hosts.includes(url.hostname);

/** `provider=origin`, separated by commas or spaces. What cannot be read allows nothing. */
function ownOrigins(value: string): { provider: string; origin: string }[] {
  return value.split(/[\s,]+/).flatMap(entry => {
    const [, provider, address] = /^([a-z-]+)=(https?:\/\/\S+)$/.exec(entry) ?? [];
    return provider && address && URL.canParse(address) ? [{ provider, origin: new URL(address).origin }] : [];
  });
}

export function createUpstreamHosts(own = "", kept: KeptOrigins = {}): UpstreamHosts {
  const origins = ownOrigins(own);
  const listed = (address: Address, url: URL) => url.username === "" && url.password === "" &&
    (official(address, url) || origins.some(({ provider, origin }) => provider === address.provider && origin === url.origin));
  const allows = (provider: PoolProvider, url: URL) => {
    const addresses = ADDRESSES.filter(address => address.provider === provider);
    // The address of any other provider is fixed in its adapter.
    return addresses.length === 0 || addresses.some(address => listed(address, url) || kept[address.field] === url.origin);
  };
  return {
    allows,
    refusal(current, next) {
      const refused = ADDRESSES.find(address => next[address.field] !== current[address.field] && !listed(address, new URL(next[address.field])));
      if (!refused) return null;
      const list = [...refused.hosts.map(host => `https://${host}`),
        ...origins.filter(({ provider }) => provider === refused.provider).map(({ origin }) => origin)].join(", ");
      return `Этот адрес для ${refused.name} не принят. Разрешены: ${list} / This address for ${refused.name} is not accepted. Allowed: ${list}`;
    },
    custom: settings => ADDRESSES.flatMap(address => {
      const url = new URL(settings[address.field]);
      return official(address, url) ? [] : [{ provider: address.provider, name: address.name, host: url.host, allowed: allows(address.provider, url) }];
    }),
  };
}

/** What to keep for an installation that saved its addresses before the list existed. */
export function keptOrigins(settings: AccountPoolConfig, own = ""): KeptOrigins {
  const hosts = createUpstreamHosts(own);
  return Object.fromEntries(ADDRESSES.flatMap(({ field, provider }) => {
    const url = new URL(settings[field]);
    return hosts.allows(provider, url) ? [] : [[field, url.origin]];
  }));
}
