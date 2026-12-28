import { unlink } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";
import { CATALOG_MAX_BYTES, codexRelay, readBounded, type ReadyOptions, type RelayContext, type RelayTarget } from "./codex-relay.js";
import type { PoolProvider } from "./contracts.js";
import { withSignals } from "./linked-signal.js";
import { PoolMaintenanceError, type PoolMaintenance } from "./maintenance.js";
import { GuardRequiredError, VpnRequiredError } from "./network-errors.js";
import { readPrivateJson, writePrivateJson } from "./private-file.js";
import type { AccountStore } from "./store.js";
import {
  CODEX_CATALOG_CLIENT_VERSION, SUBSCRIPTION_PROVIDERS, codexCatalogModels, subscriptionManifestSchema,
  type RemoteSubscriptionInput, type RemoteSubscriptionStatus, type SubscriptionManifest,
} from "./subscription-wire.js";

const FILE = "remote-subscription.json";
const FILE_SCHEMA = "bb-account-pool/remote-subscription/1";
const FILE_MAX_BYTES = 8192;
const MANIFEST_MAX_BYTES = 64 * 1024;
const CHECK_TIMEOUT_MS = 5000;
/** Pauses between background checks of an unavailable pool. The last one repeats. */
const RECOVERY_DELAYS_MS = [10_000, 20_000, 30_000] as const;
const RECOVERY_BUDGET_MS = 8000;

// The page shows these as they are. No address, key or server reply may appear in them.
const TEXT = {
  url: "Укажите адрес внешнего пула в виде https://pool.example или https://pool.example/v1.",
  token: "Клиентский токен пула — это 43 символа: латинские буквы, цифры, «-» и «_».",
  accounts: "На этом BB есть локальные аккаунты Codex. Сначала удалите их, затем подключите внешний пул.",
  occupied: "Codex подключается через внешний пул. Чтобы добавить локальный аккаунт Codex, сначала отключите подписку.",
  rejected: "Внешний пул не принял токен. Проверьте его или запросите новый у владельца пула.",
  forbidden: "Внешний пул запретил доступ этому токену.",
  missing: "По этому адресу не найден пул аккаунтов. Проверьте адрес.",
  malformed: "Ответ сервера не похож на пул аккаунтов. Проверьте адрес.",
  unreachable: "Не удалось связаться с внешним пулом. Проверьте адрес и сеть, затем повторите.",
  vpn: "Для Codex на этом BB включено «Только VPN», а подтверждённого VPN сейчас нет. Подключите VPN или снимите «Только VPN» в разделе Codex, затем повторите.",
  guarded: "Соединение остановил VPN Guard на этом BB. Проверьте его состояние и повторите.",
  maintenance: "Pooler на обслуживании. Повторите, когда оно закончится.",
  codex: "Этот токен не даёт доступа к Codex во внешнем пуле.",
  absent: "Подписка на внешний пул не подключена.",
  damaged: "Файл подписки повреждён или открыт другим пользователям. Подключите внешний пул заново или отключите подписку.",
  save: "Не удалось сохранить подписку. Проверьте хранилище BB.",
  remove: "Не удалось удалить подписку, она остаётся в силе. Проверьте хранилище BB.",
  cancelled: "Проверка отменена.",
  refusedKey: "Внешний пул Codex не принимает токен. Обновите его в настройках Pooler.",
  unavailable: "Внешний пул Codex недоступен. Проверьте подписку в настройках Pooler.",
};
export const PINNED_SUBSCRIPTION = "Внешний пул Codex закреплён администратором сервера BB. Подписка на этой странице не применяется.";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
// Rules out user info, query, fragment, dots and escapes in the path before the URL parser can rewrite them.
const ADDRESS = /^https:\/\/[^/?#@%\\\s]+(?:\/[A-Za-z0-9_-]+)*\/?$/i;

/**
 * One canonical form for both spellings of a pool address: `https://pool.example` and
 * `https://pool.example/v1` become `https://pool.example/v1`. A gateway prefix before `/v1` is kept.
 */
export function normalizePoolUrl(raw: string): string | null {
  const input = raw.trim();
  if (input.length > 512 || !ADDRESS.test(input) || input.includes("..") || !URL.canParse(input)) return null;
  const { origin, hostname, pathname } = new URL(input);
  if (!hostname.includes(".") || hostname.endsWith(".") || isIP(hostname) || hostname.endsWith(".localhost")) return null;
  return origin + pathname.replace(/\/$/, "").replace(/\/v1$/, "") + "/v1";
}

type Condition = "active" | "unavailable" | "unauthorized";
/** `verdict` is the condition that a failed check reveals; null when it says nothing about this connection. */
class CheckFailed extends Error {
  constructor(message: string, readonly verdict: Exclude<Condition, "active"> | null) { super(message); }
}

/** A pool may describe more than this version can use. Keep the rest out of the file and the page. */
const usable = (providers: SubscriptionManifest["providers"]) => SUBSCRIPTION_PROVIDERS.flatMap(id => {
  const row = providers.find(entry => entry.id === id);
  return row ? [{ id, available: row.available, models: [...new Set(row.models)] }] : [];
});
const storedSchema = z.object({
  schema: z.literal(FILE_SCHEMA),
  url: z.string().refine(value => normalizePoolUrl(value) === value),
  token: z.string().regex(TOKEN),
  // The last verified description, for the page only. Access is always checked with the pool itself.
  snapshot: z.object({
    checkedAt: z.number().int().nonnegative(),
    providers: subscriptionManifestSchema.shape.providers.transform(usable),
  }),
});
type Stored = z.infer<typeof storedSchema>;

/** The reader refuses a larger file, so a very long model list is cut before it is saved. */
function fitted(record: Stored): Stored {
  const next = structuredClone(record);
  const { providers } = next.snapshot;
  while (Buffer.byteLength(JSON.stringify(next)) > FILE_MAX_BYTES)
    providers.reduce((a, b) => b.models.length > a.models.length ? b : a).models.pop();
  return next;
}

/**
 * The owner connects this BB to someone else's pool on the settings page. While a subscription is saved,
 * Codex on every local machine and project goes only to that pool: a rejected key, an unreachable pool or a
 * damaged file closes Codex instead of returning it to a local login.
 */
export async function remoteSubscriptionClient({ directory, base, send, now, maintenance, accounts, changed }: {
  directory: string; base: string; send: typeof fetch; now: () => number; maintenance: PoolMaintenance;
  accounts: Pick<AccountStore, "list" | "withSnapshot">;
  changed: (state: RemoteSubscriptionStatus["state"]) => void;
}) {
  const file = path.join(directory, FILE);
  const isLocal = (account: { provider: PoolProvider }) => account.provider === "codex";
  let saved: Stored | null = null;
  let damaged = false;
  try { saved = storedSchema.parse(await readPrivateJson(file, FILE_MAX_BYTES)); }
  catch (error) { damaged = (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  // A file that appears next to local accounts must not redirect a working pool. It stays out of force
  // until the owner removes the accounts and asks for a check, or disconnects.
  let suspended = (saved !== null || damaged) && (await accounts.list()).some(isLocal);
  let claimed = false;
  let disposed = false;
  const conditionOf = (record: Stored | null): Condition =>
    record?.snapshot.providers.some(row => row.id === "codex" && row.available) ? "active" : "unavailable";
  let condition = conditionOf(saved);

  const engaged = () => (saved !== null || damaged) && !suspended;
  const status = (): RemoteSubscriptionStatus => ({
    state: suspended ? "conflict" : damaged ? "damaged" : saved ? condition : "none",
    url: saved?.url ?? null,
    checkedAt: saved?.snapshot.checkedAt ?? null,
    providers: saved?.snapshot.providers ?? [],
  });
  function adopt(record: Stored | null) {
    saved = record;
    damaged = suspended = false;
    condition = conditionOf(record);
    clearTimeout(recovery?.timer);
    recovery = null;
    followUp();
  }
  function observe(next: Condition) {
    // A failed connection proves nothing about a key that the pool has already refused.
    if (next === condition || (next === "unavailable" && condition === "unauthorized")) return;
    condition = next;
    followUp();
    changed(status().state);
  }

  /** The pool is only out of reach: a good answer is enough to use it again. A refused key is not such a case. */
  const recoverable = () => condition === "unavailable" && saved !== null && !damaged && !suspended && !disposed;
  type Recovery = { attempts: number; timer?: ReturnType<typeof setTimeout> };
  let recovery: Recovery | null = null;
  /** Call after every change of the state: keeps one background check going while it can help, and none otherwise. */
  function followUp() {
    if (!recoverable()) {
      clearTimeout(recovery?.timer);
      recovery = null;
    } else if (!recovery) schedule(recovery = { attempts: 0 });
  }
  function schedule(own: Recovery) {
    own.timer = setTimeout(async () => {
      // A pause for maintenance says nothing about the pool, so it does not lengthen the wait.
      if (maintenance.nativeAdmission === "open") {
        own.attempts++;
        // Success arrives through `accepted`, a refused key through `rejected`.
        await relay.check({ hostId: "" }, { budgetMs: RECOVERY_BUDGET_MS });
      }
      if (recovery === own) schedule(own);
    }, RECOVERY_DELAYS_MS[Math.min(own.attempts, RECOVERY_DELAYS_MS.length - 1)]);
    own.timer.unref();
  }

  const target = (): RelayTarget | null =>
    !disposed && engaged() && saved ? { url: saved.url, token: saved.token } : null;
  const relay = codexRelay({
    base, send, now, maintenance, target, catalogVersion: CODEX_CATALOG_CLIENT_VERSION,
    permits: () => target() !== null,
    rejected: () => observe("unauthorized"),
    accepted: () => { if (recoverable()) observe("active"); },
  });
  followUp(); // The saved description may already say that Codex was unavailable.

  /** One bounded request with the key. Undefined means that the server has no such route. */
  function read(target: RelayTarget, route: string, maxBytes: number, cancelled: AbortSignal): Promise<unknown> {
    return withSignals([cancelled, AbortSignal.timeout(CHECK_TIMEOUT_MS)], signal => exchanged(target, route, maxBytes, cancelled, signal));
  }
  async function exchanged({ url, token }: RelayTarget, route: string, maxBytes: number, cancelled: AbortSignal, signal: AbortSignal): Promise<unknown> {
    cancelled.throwIfAborted();
    if (maintenance.nativeAdmission !== "open") throw new CheckFailed(TEXT.maintenance, null);
    const exchange = async () => {
      const response = await send(`${url}${route}?client_version=${relay.catalogVersion()}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal, redirect: "error", credentials: "omit",
      });
      const type = response.headers.get("content-type")?.split(";", 1)[0]!.trim().toLowerCase();
      if (response.ok && type === "application/json") return { response, body: await readBounded(response, maxBytes) };
      void response.body?.cancel().catch(() => {});
      return { response, body: null };
    };
    // The local network check inside `send` does not take the signal, so the deadline is raced as well.
    const expired = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    let result: Awaited<ReturnType<typeof exchange>>;
    try { result = await Promise.race([exchange(), expired]); }
    catch (error) {
      cancelled.throwIfAborted();
      if (error instanceof PoolMaintenanceError) throw new CheckFailed(TEXT.maintenance, null);
      throw new CheckFailed(error instanceof GuardRequiredError ? TEXT.guarded
        : error instanceof VpnRequiredError ? TEXT.vpn : TEXT.unreachable, "unavailable");
    }
    const { ok, status: code } = result.response;
    if (code === 401) {
      // Also for a candidate key: replacing a key ends the current connections either way.
      relay.invalidate();
      throw new CheckFailed(TEXT.rejected, "unauthorized");
    }
    if (code === 404) return undefined;
    if (!ok) throw new CheckFailed(code === 403 ? TEXT.forbidden : `Внешний пул ответил ошибкой ${code}. Повторите позже.`, "unavailable");
    try { return JSON.parse(result.body ?? ""); }
    catch { throw new CheckFailed(TEXT.malformed, "unavailable"); }
  }

  async function check(target: RelayTarget, cancelled: AbortSignal): Promise<Stored["snapshot"]> {
    const described = await read(target, "/subscription", MANIFEST_MAX_BYTES, cancelled);
    if (described !== undefined) {
      const manifest = subscriptionManifestSchema.safeParse(described);
      if (!manifest.success) throw new CheckFailed(TEXT.malformed, "unavailable");
      return { checkedAt: now(), providers: usable(manifest.data.providers) };
    }
    // A Codex-only gateway or an earlier pool has no manifest. Its native catalog proves the same access.
    const catalog = await read(target, "/models", CATALOG_MAX_BYTES, cancelled);
    if (catalog === undefined) throw new CheckFailed(TEXT.missing, "unavailable");
    const models = codexCatalogModels(catalog);
    if (!models?.length) throw new CheckFailed(TEXT.malformed, "unavailable");
    return { checkedAt: now(), providers: [{ id: "codex", available: true, models }] };
  }

  let tail: Promise<unknown> = Promise.resolve();
  let round = new AbortController();
  let working = 0;
  const cancel = () => round.abort(new CheckFailed(TEXT.cancelled, null));
  /** Owner actions run one at a time. Disconnecting cancels everything asked before it. */
  function serialized<T>(action: (cancelled: AbortSignal) => Promise<T>): Promise<T> {
    const { signal } = round;
    working++;
    const result = tail.then(() => action(signal)).finally(() => { working--; });
    tail = result.catch(() => {});
    return result;
  }
  /** The account store applies the claim under its own lock, so no Codex account can appear during the action. */
  async function withoutLocalAccounts<T>(action: () => Promise<T>): Promise<T> {
    const { value: free } = await accounts.withSnapshot(rows => claimed = !rows.some(isLocal));
    if (!free) throw Error(TEXT.accounts);
    try { return await action(); }
    finally { claimed = false; }
  }
  async function persist(record: Stored): Promise<Stored> {
    const next = fitted(record);
    try { await writePrivateJson(file, next); }
    catch { throw Error(TEXT.save); }
    return next;
  }

  return {
    engaged, status,
    env: relay.env, relay: relay.relay,
    admitting: () => relay.admitting() + working,
    /** Why a new Codex turn cannot start, for the thread that asked. */
    refusal: () => maintenance.nativeAdmission !== "open" ? TEXT.maintenance
      : damaged ? TEXT.damaged : condition === "unauthorized" ? TEXT.refusedKey : TEXT.unavailable,
    /** The account store asks before it saves a new account. */
    assertAccountAllowed(provider: PoolProvider) {
      if (isLocal({ provider }) && (claimed || engaged())) throw Error(TEXT.occupied);
    },
    async ready(ctx: RelayContext, options?: ReadyOptions) {
      const checked = saved;
      const result = await relay.check(ctx, options);
      // A check that crossed a replacement or a maintenance pause says nothing about this subscription.
      // A tolerated interruption is no news either.
      if (checked && checked === saved && result !== "tolerated" && (result === "ready" || maintenance.nativeAdmission === "open"))
        observe(result === "ready" ? "active" : "unavailable");
      return result !== "refused";
    },
    async set(input: RemoteSubscriptionInput) {
      const url = normalizePoolUrl(input.url);
      const token = input.token.trim();
      if (!url) throw Error(TEXT.url);
      if (!TOKEN.test(token)) throw Error(TEXT.token);
      return serialized(cancelled => withoutLocalAccounts(async () => {
        const snapshot = await check({ url, token }, cancelled);
        if (!snapshot.providers.length) throw Error(TEXT.codex);
        adopt(await persist({ schema: FILE_SCHEMA, url, token, snapshot }));
        // Nothing admitted with the previous key or address may continue.
        relay.invalidate();
        changed(status().state);
        return status();
      }));
    },
    refresh: () => serialized(async cancelled => {
      if (!saved && !damaged) throw Error(TEXT.absent);
      return withoutLocalAccounts(async () => {
        // The owner asked for it and no local account is in the way: from here the saved subscription is in force.
        if (suspended) { suspended = false; followUp(); changed(status().state); }
        const current = saved;
        if (!current) throw Error(TEXT.damaged);
        let snapshot: Stored["snapshot"];
        try { snapshot = await check(current, cancelled); }
        catch (error) {
          if (error instanceof CheckFailed && error.verdict) observe(error.verdict);
          throw error;
        }
        adopt(await persist({ ...current, snapshot }));
        changed(status().state);
        if (!snapshot.providers.length) throw Error(TEXT.codex);
        return status();
      });
    }),
    clear() {
      cancel();
      round = new AbortController();
      return serialized(async () => {
        try { await unlink(file); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw Error(TEXT.remove); }
        adopt(null);
        relay.invalidate();
        changed(status().state);
        return status();
      });
    },
    dispose() {
      cancel();
      // Still engaged: a launch that is already on its way gets a refused handle, not a local login.
      disposed = true;
      followUp();
      relay.close();
    },
  };
}
export type RemoteSubscriptionClient = Awaited<ReturnType<typeof remoteSubscriptionClient>>;
