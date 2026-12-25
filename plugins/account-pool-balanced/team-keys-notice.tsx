import { policyThresholds, scheduleAllows, type PoolThresholdConfig } from "./src/account-policy.js";
import { modelFamilySchema, type AccountSummary } from "./src/contracts.js";
import { isQuotaExhausted } from "./src/quota.js";

/** A pool threshold stops BB on this account while the provider still serves it. */
function onlyPoolThresholdReached(account: AccountSummary, config: PoolThresholdConfig, now: number): boolean {
  if (!account.enabled || account.draft || account.error !== null || (account.heldUntil ?? 0) > now ||
      (!account.drainOnce && !scheduleAllows(account.policy, now))) return false;
  const quota = { ...account, accountId: account.id };
  const thresholds = policyThresholds(account, config, account, now);
  const open = modelFamilySchema.options.filter(family => !isQuotaExhausted(quota, family, 1, now));
  return open.length > 0 && (account.capReached || open.some(family => isQuotaExhausted(quota, family, thresholds, now)));
}

const texts = {
  ru: {
    title: "Сработал внутренний порог Pooler",
    unaffected: (count: number) => `Он останавливает работу BB и автопилота. Ключи команды (${count}) продолжают работать, пока запросы принимает провайдер.`,
    withReserve: (count: number) => `Со своим пределом остатка: ${count}. Такой ключ остановится раньше, на своём пределе.`,
    limited: (count: number) => `Порог действует и на ключи команды (${count}): так решил оператор.`,
  },
  en: {
    title: "Pooler's internal threshold is reached",
    unaffected: (count: number) => `It stops BB and autopilot work. Team keys (${count}) keep working while the provider accepts requests.`,
    withReserve: (count: number) => `With a remaining limit of their own: ${count}. Such a key stops earlier, at its own limit.`,
    limited: (count: number) => `The threshold also applies to team keys (${count}): an operator decided so.`,
  },
};

/** Says in the account card what a reached pool threshold means for the team keys of the account. */
export function TeamKeysNotice({ account, threshold, locale }: {
  account: AccountSummary; threshold: PoolThresholdConfig; locale: keyof typeof texts;
}) {
  const keys = account.teamKeys;
  if (!keys || !onlyPoolThresholdReached(account, threshold, Date.now())) return null;
  const t = texts[locale];
  return (
    <div role="note" aria-label={t.title} className="grid gap-1 border-l-2 border-warning pl-3">
      <p className="text-sm font-medium">{t.title}</p>
      {keys.unaffected > 0 && <p className="pool-settings-help">{t.unaffected(keys.unaffected)}</p>}
      {keys.withReserve > 0 && <p className="pool-settings-help">{t.withReserve(keys.withReserve)}</p>}
      {keys.limited > 0 && <p className="pool-settings-help">{t.limited(keys.limited)}</p>}
    </div>
  );
}
