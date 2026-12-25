import { z } from "zod";
import { providerSchema, type AccountPoolConfig, type PoolProvider } from "./contracts.js";

type Providers = AccountPoolConfig["vpnOnlyProviders"];
/** Versions up to 0.4.169 refuse the whole configuration if it names any other provider here. */
const IN_CONFIG: ReadonlySet<PoolProvider> = new Set(["codex", "claude", "cursor", "devin", "neuraldeep", "agy"]);

/** The other providers have a record of their own, which an older version neither reads nor changes. */
export const VPN_ONLY_KEY = "vpn-only-providers:v1";

export const configVpnOnly = (providers: Providers): Providers => providers.filter(provider => IN_CONFIG.has(provider));
export const separateVpnOnly = (providers: Providers): Providers => providers.filter(provider => !IN_CONFIG.has(provider));

/** Reads the separate record. A provider that this version does not know is skipped. */
export function parseVpnOnly(value: unknown): Providers {
  const known = z.array(z.string()).parse(value ?? []).flatMap(name => providerSchema.safeParse(name).data ?? []);
  return separateVpnOnly([...new Set(known)]);
}
