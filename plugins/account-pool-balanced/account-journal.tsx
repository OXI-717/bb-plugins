import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AdminJournalAction, AdminJournalEntry, AdminJournalListInput, AdminJournalPage, AdminJournalState } from "./src/admin-journal.js";
import type { AccountProjects, PoolProvider, WeeklyRule } from "./src/contracts.js";
import { Button } from "./ui/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/components/ui/collapsible";
import { Icon } from "./ui/components/ui/icon";
import { copy } from "./copy";
import type { UiLanguage } from "./ui-language";
import { useUiLanguage } from "./use-copy";

type JournalLocale = UiLanguage;

const JOURNAL_TEXTS = { ru: copy.ru.journal, en: copy.en.journal };

const PROVIDERS: Record<PoolProvider, string> = {
  claude: "Claude", codex: "Codex", kimi: "Kimi", zai: "Z.ai", "opencode-go": "OpenCode Go",
  neuraldeep: "NeuralDeep", agy: "Antigravity", cursor: "Cursor", devin: "Devin", grok: "Grok",
};

export interface JournalNamedAccount { id: string; label?: string; email?: string | null; provider?: PoolProvider }
/** The name the card of the account has: the address, or the name given by hand. */
const accountName = (account: JournalNamedAccount) => account.email?.trim() || account.label?.trim() || account.id;
export interface JournalNamedProject { id: string; name: string }
export interface JournalNameLookup { accounts: ReadonlyMap<string, string>; projects: ReadonlyMap<string, string> }

const SKIP_KEYS = new Set<keyof AdminJournalState>(["kind", "sourceKind", "label", "executorId", "hostId", "threadId"]);

function formatValue(key: keyof AdminJournalState, value: unknown, names: JournalNameLookup, lang: JournalLocale): string {
  const t = JOURNAL_TEXTS[lang];
  if (value === null || value === undefined) return t.none;
  if (typeof value === "boolean") return value ? t.on : t.off;
  if (key === "role" && (value === "primary" || value === "reserve")) return t.roles[value];
  if (key === "projects") {
    const p = value as AccountProjects;
    if (!p.onlySelected && p.rules.length === 0) return t.allProjects;
    const list = p.rules.map(r => `${names.projects.get(r.projectId) ?? r.projectId}${r.role === "inherit" ? "" : ` (${t.roles[r.role]})`}`);
    return p.onlySelected ? `${t.selectedProjects}: ${list.join(", ")}` : `${t.allProjects}; ${list.join(", ")}`;
  }
  if (key === "cap") { const c = value as { early: number; late: number }; return `${Math.round(c.early * 100)}%–${Math.round(c.late * 100)}%`; }
  if (key === "weeklyRule" || key === "weeklyBudget") {
    const rule = (key === "weeklyBudget" ? (value as { rule: WeeklyRule }).rule : value as WeeklyRule);
    return rule.mode === "fixed" ? `${rule.ceiling}%` : `${rule.ceiling}% (${rule.steps.length})`;
  }
  if (key === "order" && Array.isArray(value)) return (value as string[]).map(id => names.accounts.get(id) ?? id).join(" → ");
  if (key === "selectedAccountId" && typeof value === "string") return names.accounts.get(value) ?? value;
  if (key === "egressRef" && typeof value === "object") { const r = value as { id: string; version: number }; return `${r.id} v${r.version}`; }
  if (key === "vpnOnlyProviders" && Array.isArray(value)) return (value as PoolProvider[]).map(p => PROVIDERS[p] ?? p).join(", ") || t.none;
  if (Array.isArray(value)) return value.length ? value.map(String).join(", ") : t.none;
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** Formats one journal entry in plain words using the action table and account/project names. */
export function describeJournalEntry(entry: AdminJournalEntry, names: JournalNameLookup, lang: JournalLocale = "ru"): string {
  const t = JOURNAL_TEXTS[lang], actions: Record<AdminJournalAction, string> = t.actions, reasons: Record<string, string> = t.reasons;
  const label = actions[entry.action] ?? entry.action;
  const target = entry.targetId ? (names.accounts.get(entry.targetId) ?? entry.after?.label ?? entry.before?.label ?? entry.targetId) : "";
  const provider = entry.provider ? PROVIDERS[entry.provider] : "";
  const subject = target || (label.includes(provider) ? "" : provider);
  const header = subject ? `${label} ${subject}` : label;
  if (entry.outcome === "refused") {
    const reason = (entry.reasonCode && reasons[entry.reasonCode]) || entry.reasonCode || t.reasons["action-failed"];
    return `${header} — ${t.refusedPrefix}: ${reason}`;
  }
  const keys = new Set([...Object.keys(entry.before ?? {}), ...Object.keys(entry.after ?? {})] as Array<keyof AdminJournalState>);
  const parts: string[] = [];
  for (const key of keys) {
    if (SKIP_KEYS.has(key)) continue;
    const prev = entry.before?.[key], next = entry.after?.[key];
    if (JSON.stringify(prev) === JSON.stringify(next)) continue;
    parts.push(entry.before && prev !== undefined ? `${formatValue(key, prev, names, lang)} → ${formatValue(key, next, names, lang)}` : formatValue(key, next, names, lang));
  }
  return parts.length ? `${header}: ${parts.join("; ")}` : header;
}

export function formatJournalSource(entry: AdminJournalEntry, lang: JournalLocale = "ru"): string {
  const origin = entry.origin === "bb-client" ? JOURNAL_TEXTS[lang].sourceClient : JOURNAL_TEXTS[lang].sourceCli;
  return entry.threadId ? `${origin} · ${entry.threadId}` : origin;
}

export function formatJournalTime(at: number, lang: JournalLocale = "ru"): string {
  try { return new Intl.DateTimeFormat(copy[lang].locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(at)); }
  catch { return new Date(at).toISOString().slice(5, 16).replace("T", " "); }
}

export interface AccountJournalProps {
  load: (query: AdminJournalListInput) => Promise<AdminJournalPage>;
  loadProjects?: () => Promise<readonly JournalNamedProject[]>;
  accounts?: readonly JournalNamedAccount[];
  projects?: readonly JournalNamedProject[];
  provider?: PoolProvider;
  accountId?: string;
  pageSize?: number;
  defaultOpen?: boolean;
}

export function AccountJournal({ load, loadProjects, accounts = [], projects = [], provider, accountId, pageSize = 30, defaultOpen = false }: AccountJournalProps) {
  const lang = useUiLanguage(), t = JOURNAL_TEXTS[lang];
  const [open, setOpen] = useState(defaultOpen);
  const [providerFilter, setProviderFilter] = useState<PoolProvider | "">(provider ?? "");
  const [accountFilter, setAccountFilter] = useState(accountId ?? "");
  const [entries, setEntries] = useState<AdminJournalEntry[]>([]);
  const [loadedProjects, setLoadedProjects] = useState<readonly JournalNamedProject[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const loadedOnce = useRef(false), projectsLoaded = useRef(false), seqRef = useRef(0);
  // The page builds these calls anew at every refresh; only a changed filter asks for the journal again.
  const loadRef = useRef(load); loadRef.current = load;
  const loadProjectsRef = useRef(loadProjects); loadProjectsRef.current = loadProjects;
  const effectiveProvider = provider ?? (providerFilter || undefined);
  const effectiveAccount = accountId ?? (accountFilter || undefined);

  const names = useMemo<JournalNameLookup>(() => ({
    accounts: new Map(accounts.map(a => [a.id, accountName(a)])),
    projects: new Map([...loadedProjects, ...projects].map(p => [p.id, p.name])),
  }), [accounts, loadedProjects, projects]);

  useEffect(() => {
    if (!open || projectsLoaded.current || !loadProjectsRef.current) return;
    let live = true; projectsLoaded.current = true;
    void loadProjectsRef.current().then(list => { if (live && Array.isArray(list)) setLoadedProjects(list); }).catch(() => { projectsLoaded.current = false; });
    return () => { live = false; };
  }, [open]);

  const fetchPage = useCallback(async (offset: number, append: boolean) => {
    const seq = ++seqRef.current; setLoading(true); setError(false);
    try {
      const page = await loadRef.current({ ...(effectiveProvider ? { provider: effectiveProvider } : {}), ...(effectiveAccount ? { accountId: effectiveAccount } : {}), limit: pageSize, offset });
      if (seq !== seqRef.current) return;
      setEntries(prev => (append ? [...prev, ...page.entries] : page.entries)); setHasMore(page.hasMore); loadedOnce.current = true;
    } catch { if (seq === seqRef.current) setError(true); }
    finally { if (seq === seqRef.current) setLoading(false); }
  }, [effectiveAccount, effectiveProvider, pageSize]);

  useEffect(() => { if (open) void fetchPage(0, false); }, [open, fetchPage]);

  const providersInList = useMemo(() => {
    const seen = new Set(accounts.flatMap(a => a.provider ? [a.provider] : []));
    return (Object.keys(PROVIDERS) as PoolProvider[]).filter(p => seen.size === 0 || seen.has(p));
  }, [accounts]);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-lg border border-border px-4">
      <CollapsibleTrigger className="flex w-full items-center gap-2 py-2.5 text-sm font-medium text-foreground">
        <Icon name="ChevronRight" className="size-4 transition-transform [[data-state=open]>&]:rotate-90" />
        {t.title}
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-border py-3 space-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {!provider && (
            <select aria-label={t.providerFilterLabel} className="h-7 rounded border border-input bg-background px-2 text-xs text-foreground" value={providerFilter}
              onChange={e => { setProviderFilter(e.target.value as PoolProvider | ""); setAccountFilter(""); }}>
              <option value="">{t.allProviders}</option>
              {providersInList.map(p => <option key={p} value={p}>{PROVIDERS[p]}</option>)}
            </select>
          )}
          {!accountId && accounts.length > 0 && (
            <select aria-label={t.accountFilterLabel} className="h-7 rounded border border-input bg-background px-2 text-xs text-foreground" value={accountFilter}
              onChange={e => setAccountFilter(e.target.value)}>
              <option value="">{t.allAccounts}</option>
              {accounts.filter(a => !effectiveProvider || a.provider === effectiveProvider).map(a => <option key={a.id} value={a.id}>{accountName(a)}</option>)}
            </select>
          )}
          <Button type="button" size="sm" variant="ghost" disabled={loading} onClick={() => void fetchPage(0, false)}>{t.refresh}</Button>
        </div>
        {error && <div role="alert" className="flex items-center gap-2 text-xs text-destructive"><span>{t.loadError}</span><Button type="button" size="sm" variant="ghost" onClick={() => void fetchPage(0, false)}>{t.retry}</Button></div>}
        {!error && loading && entries.length === 0 && <p className="text-xs text-muted-foreground">{t.loading}</p>}
        {!error && !loading && loadedOnce.current && entries.length === 0 && <p className="text-xs text-muted-foreground">{t.empty}</p>}
        {entries.length > 0 && (
          <ul className="divide-y divide-border text-xs">
            {entries.map(entry => (
              <li key={entry.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="shrink-0 tabular-nums text-muted-foreground">{formatJournalTime(entry.at, lang)}</span>
                  <span className={entry.outcome === "refused" ? "text-destructive" : "text-foreground"}>{describeJournalEntry(entry, names, lang)}</span>
                </div>
                <span className="shrink-0 text-muted-foreground">{formatJournalSource(entry, lang)}</span>
              </li>
            ))}
          </ul>
        )}
        {hasMore && <div><Button type="button" size="sm" variant="outline" disabled={loading} onClick={() => void fetchPage(entries.length, true)}>{t.loadMore}</Button></div>}
      </CollapsibleContent>
    </Collapsible>
  );
}
