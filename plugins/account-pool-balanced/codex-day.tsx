import type { AccountSummary } from "./src/contracts.js";
import { useCopy } from "./use-copy";

type Day = NonNullable<AccountSummary["codexDay"]>;
type Figures = Day["total"];

/** How much of the input came from the prompt cache, for the account and for each key on it. */
export function CodexDay({ day }: { day: Day | undefined }) {
  const { codexDay: t, locale } = useCopy();
  if (!day) return null;
  const number = (value: number, digits: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value);
  const text = (row: Figures) => row.cachedShare === null || row.averageInputTokens === null ? t.unmeasured
    : [t.measured(number(row.cachedShare * 100, 1), number(row.averageInputTokens, 0)),
      ...(row.withUsage < row.responses ? [t.partly(row.withUsage, row.responses)] : [])].join(" · ");
  const rows: [string, string, Figures][] = [["total", t.total, day.total], ...(day.bb ? [["bb", "BB", day.bb] as [string, string, Figures]] : []),
    ...day.keys.map(key => [`key:${key.name}`, t.key(key.name), key] as [string, string, Figures])];
  return (
    <section aria-label={t.title} className="grid gap-1">
      <p className="text-sm font-medium">{t.title}</p>
      <dl className="grid gap-1 text-sm">
        {rows.map(([id, label, row]) => (
          <div key={id} className="flex flex-wrap justify-between gap-x-3">
            <dt className="[overflow-wrap:anywhere]">{label}</dt>
            <dd className="text-muted-foreground">{text(row)}</dd>
          </div>
        ))}
      </dl>
      {day.moreKeys > 0 && <p className="pool-settings-help">{t.more(day.moreKeys)}</p>}
    </section>
  );
}
