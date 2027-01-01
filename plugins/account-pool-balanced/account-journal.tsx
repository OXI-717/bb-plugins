import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AdminJournalAction, AdminJournalEntry, AdminJournalListInput, AdminJournalPage, AdminJournalState } from "./src/admin-journal.js";
import type { PoolProvider, WeeklyRule } from "./src/contracts.js";
import { Button } from "./ui/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/components/ui/collapsible";
import { Icon } from "./ui/components/ui/icon";
import { copy } from "./copy";
import { cn } from "./ui/lib/utils";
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

const SKIPPED = ["kind", "sourceKind", "label", "executorId", "hostId", "threadId"] as const;
type Field = Exclude<keyof AdminJournalState, (typeof SKIPPED)[number]>;

/** The field that an action is about. Its value needs no name of its own; every other field is named. */
const OWN_FIELD: Partial<Record<AdminJournalAction, Field>> = {
  "account.enable": "enabled", "account.disable": "enabled", "account.role": "role", "account.priority": "priority",
  "account.reorder": "order", "account.projects": "projects", "account.cap": "cap", "account.weekly-budget": "weeklyBudget",
  "account.policy": "policy", "account.model-rules": "modelRules", "account.drain": "drainOnce", "account.autopilot": "autopilotAllowed",
  "account.email": "email", "routing.set": "routingEnabled", "config.weekly-rule": "weeklyRule",
  "egress.register-proxy": "proxyHost", "egress.proxy": "proxyHost", "egress.bind": "egressRef", "egress.display-name": "displayName",
  "egress.timezone": "timezone", "bypass.set": "bypassed", "thread.switch-account": "selectedAccountId",
  "client.quota-policy": "quotaException", "client.scope-policy": "accountScope", "client.limits-policy": "clientLimits", "client.project": "projectId",
  "remote.codex-set": "remoteUrl", "remote.subscription-set": "remoteUrl", "native.set-projects": "projects",
  "native.work-gateway": "workGateway", "native.set-egress": "egressRef", "native.move-thread": "selectedAccountId",
  "native.executor-enabled": "enabled", "native.executor-autopilot": "autopilotAllowed", "native.pause": "pauseMinutes", "google-ultra.project": "projectId",
  "models.open": "openModels", "models.grant": "model", "models.revoke": "model",
};

type Formatters = { [F in Field]?: (value: NonNullable<AdminJournalState[F]>) => string };

/** Fields whose value is not simply a word, a number or a list of them. */
function formatters(names: JournalNameLookup, lang: JournalLocale): Formatters {
  const t = JOURNAL_TEXTS[lang], account = (id: string) => names.accounts.get(id) ?? id, project = (id: string) => names.projects.get(id) ?? id;
  const list = (items: readonly string[]) => items.join(", ") || t.none, percent = (share: number) => `${Math.round(share * 1000) / 10}%`;
  const rule = (value: WeeklyRule) => [`${value.ceiling}%`, ...value.mode === "scheduled" ? value.steps.map(step => t.step(step.hoursBeforeReset, step.ceiling)) : []].join(", ");
  const exit = (ref: { id: string; version: number }) => `${ref.id} v${ref.version}`;
  return {
    role: value => t.roles[value],
    projects: value => {
      const rules = value.rules.map(r => `${project(r.projectId)}${r.role === "inherit" ? "" : ` (${t.roles[r.role]})`}`);
      return value.onlySelected ? `${t.selectedProjects}: ${list(rules)}` : [t.allProjects, ...rules.length ? [list(rules)] : []].join("; ");
    },
    cap: value => `${percent(value.early)}–${percent(value.late)}`,
    weeklyRule: rule,
    weeklyBudget: value => value.override === null ? rule(value.rule)
      : `${rule(value.rule)}, ${t.override(value.override.ceiling, formatJournalTime(value.override.until, lang))}`,
    policy: value => {
      const p = copy[lang].server, days = copy[lang].time.weekdays;
      const parts = [value.fiveHourKeep === null ? [] : p.policyFiveHour(String(value.fiveHourKeep)),
        value.weeklyKeep === null ? [] : p.policyWeek(String(value.weeklyKeep)),
        value.reserveDrainHours === null ? [] : p.policyReserve(String(value.reserveDrainHours)),
        value.schedule === null ? [] : value.schedule.intervals.length === 0 ? p.policyNoIntervals
          : `${value.schedule.intervals.map(part => `${part.days.map(day => days[day]).join(" ")} ${part.start}–${part.end}`).join(", ")} (${value.schedule.timeZone})`].flat();
      return [value.enabled ? t.on : t.off, ...parts].join(", ");
    },
    modelRules: value => list(value.map(r => `${t.modelModes[r.mode]} ${r.pattern}${r.fallback ? ` (${t.modelFallback})` : ""}`)),
    order: value => value.map(account).join(" → "),
    selectedAccountId: account,
    moveReason: value => t.moveReasons[value],
    egressRef: exit,
    vpnOnlyProviders: value => list(value.map(id => PROVIDERS[id])),
    switchThreshold: percent, fiveHourSwitchThreshold: percent, weeklySwitchThreshold: percent,
    restDays: value => list(value.map(day => copy[lang].time.weekdays[day]!)),
    routingStrategy: value => t.strategies[value],
    releaseMode: value => t.releaseModes[value],
    projectId: project, codexScopedReplayProjectId: project,
    codexHostCatalogs: value => list(value.map(row => `${row.hostId}: ${project(row.projectId)}`)),
    accountScope: value => `${list(value.accountIds.map(account))} · ${exit(value.egress)}`,
    clientLimits: value => list((Object.keys(t.limits) as Array<keyof typeof t.limits>).flatMap(key => value[key] == null ? [] : `${t.limits[key]}: ${value[key]}`)),
  };
}

function formatValue(key: Field, value: unknown, texts: Formatters, lang: JournalLocale): string {
  const t = JOURNAL_TEXTS[lang], format = texts[key] as ((value: unknown) => string) | undefined;
  if (value === null || value === undefined) return t.none;
  if (typeof value === "boolean") return value ? t.on : t.off;
  if (format) return format(value);
  return Array.isArray(value) ? value.join(", ") || t.none : String(value);
}

/** Formats one journal entry in plain words using the action table and account/project names. */
export function describeJournalEntry(entry: AdminJournalEntry, names: JournalNameLookup, lang: JournalLocale = "ru"): string {
  const t = JOURNAL_TEXTS[lang], actions: Record<AdminJournalAction, string> = t.actions, reasons: Record<string, string> = t.reasons;
  const fields: Record<Field, string> = t.fields;
  const label = actions[entry.action] ?? entry.action;
  const target = entry.targetId ? (names.accounts.get(entry.targetId) ?? entry.after?.label ?? entry.before?.label ?? entry.targetId) : "";
  const provider = entry.provider ? PROVIDERS[entry.provider] : "";
  const subject = target || (label.includes(provider) ? "" : provider);
  const header = subject ? `${label} ${subject}` : label;
  if (entry.outcome === "refused") {
    const reason = (entry.reasonCode && reasons[entry.reasonCode]) || entry.reasonCode || t.reasons["action-failed"];
    return `${header} — ${t.refusedPrefix}: ${reason}`;
  }
  const texts = formatters(names, lang), parts: string[] = [];
  for (const key of new Set([...Object.keys(entry.before ?? {}), ...Object.keys(entry.after ?? {})]) as Set<Field>) {
    if ((SKIPPED as readonly string[]).includes(key)) continue;
    const prev = entry.before?.[key], next = entry.after?.[key];
    if (JSON.stringify(prev) === JSON.stringify(next)) continue;
    const is = formatValue(key, next, texts, lang), was = prev === undefined ? is : formatValue(key, prev, texts, lang);
    // Entries of older versions do not hold the account that a chat was moved from.
    const change = key === "moveReason" ? is : was !== is ? `${was} → ${is}` : entry.action === "native.move-thread" && prev === undefined ? `→ ${is}` : is;
    parts.push(`${OWN_FIELD[entry.action] === key ? "" : `${fields[key]} `}${change}`);
  }
  // A chat gets an account: the value names it already.
  const named = OWN_FIELD[entry.action] === "selectedAccountId" && entry.targetId !== null && entry.after?.selectedAccountId === entry.targetId;
  return parts.length ? `${named ? label : header}: ${parts.join("; ")}` : header;
}

export function formatJournalSource(entry: AdminJournalEntry, lang: JournalLocale = "ru"): string {
  const t = JOURNAL_TEXTS[lang], origin = { "bb-client": t.sourceClient, "operator-cli": t.sourceCli, pooler: t.sourcePooler }[entry.origin];
  return entry.threadId ? `${origin} · ${entry.threadId}` : origin;
}

/** The zone of the pool, named as everywhere on the page. */
export function formatJournalTime(at: number, lang: JournalLocale = "ru"): string {
  return copy[lang].time.zoned(new Intl.DateTimeFormat(copy[lang].locale, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Moscow",
  }).format(at));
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
            <select aria-label={t.providerFilterLabel} className="h-7 min-w-0 max-w-full rounded border border-input bg-background px-2 text-xs text-foreground sm:max-w-80" value={providerFilter}
              onChange={e => { setProviderFilter(e.target.value as PoolProvider | ""); setAccountFilter(""); }}>
              <option value="">{t.allProviders}</option>
              {providersInList.map(p => <option key={p} value={p}>{PROVIDERS[p]}</option>)}
            </select>
          )}
          {!accountId && accounts.length > 0 && (
            <select aria-label={t.accountFilterLabel} className="h-7 min-w-0 max-w-full rounded border border-input bg-background px-2 text-xs text-foreground sm:max-w-80" value={accountFilter}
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
              <li key={entry.id} className="flex flex-col gap-x-3 gap-y-0.5 py-1.5 sm:flex-row sm:items-baseline sm:justify-between">
                <div className="flex min-w-0 flex-col gap-x-2 sm:flex-row sm:items-baseline">
                  <span className="shrink-0 tabular-nums text-muted-foreground">{formatJournalTime(entry.at, lang)}</span>
                  <span className={cn("min-w-0 [overflow-wrap:anywhere]", entry.outcome === "refused" ? "text-destructive" : "text-foreground")}>{describeJournalEntry(entry, names, lang)}</span>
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
