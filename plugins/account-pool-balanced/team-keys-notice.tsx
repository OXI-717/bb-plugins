import { policyThresholds, scheduleAllows, type PoolThresholdConfig } from "./src/account-policy.js";
import { modelFamilySchema, type AccountSummary } from "./src/contracts.js";
import { isQuotaExhausted } from "./src/quota.js";
import { copy } from "./copy";
import type { UiLanguage } from "./ui-language";
import { useUiLanguage } from "./use-copy";

/** A pool threshold stops BB on this account while the provider still serves it. */
function onlyPoolThresholdReached(account: AccountSummary, config: PoolThresholdConfig, now: number): boolean {
  if (!account.enabled || account.draft || account.error !== null || (account.heldUntil ?? 0) > now ||
      (!account.drainOnce && !scheduleAllows(account.policy, now))) return false;
  const quota = { ...account, accountId: account.id };
  const thresholds = policyThresholds(account, config, account, now);
  const open = modelFamilySchema.options.filter(family => !isQuotaExhausted(quota, family, 1, now));
  return open.length > 0 && (account.capReached || open.some(family => isQuotaExhausted(quota, family, thresholds, now)));
}

/** Says in the account card what a reached pool threshold means for the team keys of the account. */
export function TeamKeysNotice({ account, threshold, locale }: {
  account: AccountSummary; threshold: PoolThresholdConfig; locale?: UiLanguage;
}) {
  const uiLanguage = useUiLanguage();
  const keys = account.teamKeys;
  if (!keys || !onlyPoolThresholdReached(account, threshold, Date.now())) return null;
  const t = copy[locale ?? uiLanguage].teamKeys;
  return (
    <div role="note" aria-label={t.title} className="grid gap-1 border-l-2 border-warning pl-3">
      <p className="text-sm font-medium">{t.title}</p>
      {keys.unaffected > 0 && <p className="pool-settings-help">{t.unaffected(keys.unaffected)}</p>}
      {keys.withReserve > 0 && <p className="pool-settings-help">{t.withReserve(keys.withReserve)}</p>}
      {keys.limited > 0 && <p className="pool-settings-help">{t.limited(keys.limited)}</p>}
    </div>
  );
}
