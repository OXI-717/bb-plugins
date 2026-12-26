import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AdminJournalAction, AdminJournalEntry, AdminJournalListInput, AdminJournalPage, AdminJournalState } from "./src/admin-journal.js";
import type { AccountProjects, PoolProvider, WeeklyRule } from "./src/contracts.js";
import { Button } from "./ui/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/components/ui/collapsible";
import { Icon } from "./ui/components/ui/icon";
import { useUiLanguage } from "./use-copy";

export type JournalLocale = "ru" | "en";

const ACTION_LABELS: Record<AdminJournalAction, readonly [ru: string, en: string]> = {
  "account.add": ["Добавлен аккаунт", "Added account"], "account.remove": ["Удалён аккаунт", "Removed account"],
  "account.enable": ["Включён аккаунт", "Enabled account"], "account.disable": ["Выключен аккаунт", "Disabled account"],
  "account.role": ["Роль", "Role"], "account.priority": ["Приоритет", "Priority"],
  "account.reorder": ["Порядок аккаунтов", "Account order"], "account.projects": ["Проекты", "Projects"],
  "account.cap": ["Потолок", "Cap"], "account.weekly-budget": ["Недельное правило", "Weekly rule"],
  "account.policy": ["Личные лимиты и расписание", "Personal limits & schedule"], "account.model-rules": ["Правила моделей", "Model rules"],
  "account.drain": ["До исчерпания", "Drain once"], "account.autopilot": ["Автопилот", "Autopilot"],
  "account.email": ["Почта", "Email"], "routing.set": ["Маршрутизация", "Routing"],
  "config.set": ["Настройки пула", "Pool settings"], "config.vpn-only": ["Только VPN", "VPN-only"],
  "config.weekly-rule": ["Общее недельное правило", "Shared weekly rule"], "egress.configure": ["Профиль выхода", "Exit profile"],
  "egress.register-proxy": ["Регистрация прокси", "Registered proxy"], "egress.proxy": ["Прокси аккаунта", "Account proxy"],
  "egress.bind": ["Привязка выхода", "Exit binding"], "egress.retire": ["Статус выхода", "Exit availability"],
  "egress.display-name": ["Название выхода", "Exit display name"], "egress.timezone": ["Часовой пояс выхода", "Exit timezone"],
  "egress.scope-accept": ["Подтверждение выхода", "Exit scope accepted"], "egress.scope-revoke": ["Отзыв подтверждения", "Exit scope revoked"],
  "token.rotate": ["Обновлён машинный ключ", "Rotated machine token"], "bypass.set": ["Обход пула", "Pool bypass"],
  "thread.switch-account": ["Аккаунт треда", "Thread account"], "client.add": ["Создан внешний ключ", "Created external key"],
  "client.revoke": ["Отозван внешний ключ", "Revoked external key"], "client.quota-policy": ["Порог внешнего ключа", "External key threshold"],
  "client.scope-policy": ["Состав аккаунтов ключа", "External key accounts"], "client.limits-policy": ["Лимиты внешнего ключа", "External key limits"],
  "maintenance.acquire": ["Пауза обслуживания", "Maintenance pause"], "maintenance.acquire-graceful": ["Плавная пауза", "Graceful pause"],
  "maintenance.acquire-upgrade": ["Обслуживание обновления", "Upgrade drain"], "maintenance.seal-upgrade": ["Запечатано обновление", "Upgrade sealed"],
  "maintenance.interrupt": ["Прерывание потоков", "Interrupted requests"], "maintenance.release": ["Снято обслуживание", "Maintenance released"],
  "remote.codex-set": ["Внешний пул Codex", "External Codex pool"], "remote.subscription-set": ["Подписка внешнего пула", "External pool connected"],
  "remote.subscription-clear": ["Отключён внешний пул", "External pool disconnected"],
  "native.add-account": ["Добавлен аккаунт Antigravity", "Added Antigravity account"], "native.update-account": ["Настройки Antigravity", "Antigravity settings"],
  "native.set-projects": ["Проекты Antigravity", "Antigravity projects"], "native.prefer": ["Предпочтительный исполнитель", "Preferred executor"],
  "native.configure": ["Исполнитель Antigravity", "Antigravity executor"], "native.mode": ["Режим Antigravity", "Antigravity mode"],
  "native.work-gateway": ["Шлюз Antigravity", "Antigravity gateway"], "native.attest-stopped": ["Подтверждена остановка", "Attested slot stopped"],
  "native.release-uncertain": ["Освобождён слот Antigravity", "Released Antigravity slot"], "native.update-callers": ["Машины исполнителя", "Executor machines"],
  "native.update-priority-reserve": ["Резерв слотов", "Slot reserve"], "native.set-egress": ["Выход Antigravity", "Antigravity exit"],
  "native.move-thread": ["Перенос треда Antigravity", "Moved Antigravity thread"],
  "native.executor-enabled": ["Исполнитель Antigravity", "Antigravity executor"], "native.executor-autopilot": ["Автопилот исполнителя", "Executor autopilot"],
};

const REASON_LABELS: Record<string, readonly [ru: string, en: string]> = {
  "not-found": ["не найден", "not found"], conflict: ["данные изменились", "changed concurrently"],
  "already-exists": ["уже существует", "already exists"], "invalid-input": ["неверные данные", "invalid input"],
  "profile-retired": ["выход скрыт", "exit retired"], "host-not-enrolled": ["машина не подключена", "machine not enrolled"],
  busy: ["занято", "busy"], unsupported: ["недоступно", "unavailable"], "pool-management-locked": ["нет доступа", "access denied"],
  "label-exists": ["имя уже занято", "name already exists"], "account-not-found": ["аккаунт не найден", "account not found"],
  "account-busy": ["аккаунт занят", "account busy"], "executor-busy": ["исполнитель занят", "executor busy"],
  "executor-changed": ["данные изменились", "changed concurrently"], "reserve-changed": ["резерв изменился", "reserve changed"],
  "reserve-exceeds-capacity": ["резерв больше слотов", "reserve exceeds capacity"], unchanged: ["без изменений", "unchanged"],
  "lease-gone": ["слот уже свободен", "lease already released"], "process-alive": ["процесс ещё работает", "process still running"],
  "action-failed": ["ошибка", "failed"],
};

export const JOURNAL_TEXTS = {
  ru: {
    title: "Журнал изменений", loading: "Загрузка…", empty: "Записей пока нет.",
    loadError: "Не удалось загрузить журнал изменений.", retry: "Повторить", refresh: "Обновить",
    loadMore: "Показать ещё", allProviders: "Все провайдеры", allAccounts: "Все аккаунты",
    providerFilterLabel: "Провайдер", accountFilterLabel: "Аккаунт",
    sourceClient: "Страница BB", sourceCli: "Команда", refusedPrefix: "Отказ",
    on: "вкл", off: "выкл", none: "нет", allProjects: "все проекты", selectedProjects: "выбранные",
    roles: { primary: "основной", reserve: "резерв", inherit: "по умолчанию" },
  },
  en: {
    title: "Change journal", loading: "Loading…", empty: "No changes recorded yet.",
    loadError: "Could not load the change journal.", retry: "Retry", refresh: "Refresh",
    loadMore: "Load more", allProviders: "All providers", allAccounts: "All accounts",
    providerFilterLabel: "Provider", accountFilterLabel: "Account",
    sourceClient: "BB page", sourceCli: "CLI", refusedPrefix: "Refused",
    on: "on", off: "off", none: "none", allProjects: "all projects", selectedProjects: "selected",
    roles: { primary: "primary", reserve: "reserve", inherit: "default" },
  },
} as const;

const PROVIDERS: Record<PoolProvider, string> = {
  claude: "Claude", codex: "Codex", kimi: "Kimi", zai: "Z.ai", "opencode-go": "OpenCode Go",
  neuraldeep: "NeuralDeep", agy: "Antigravity", cursor: "Cursor", devin: "Devin", grok: "Grok",
};

export interface JournalNamedAccount { id: string; label?: string; email?: string | null; provider?: PoolProvider }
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
  const t = JOURNAL_TEXTS[lang], idx = lang === "ru" ? 0 : 1;
  const label = ACTION_LABELS[entry.action]?.[idx] ?? entry.action;
  const target = entry.targetId ? (names.accounts.get(entry.targetId) ?? entry.after?.label ?? entry.before?.label ?? entry.targetId) : "";
  const subject = target || (entry.provider ? PROVIDERS[entry.provider] : "");
  const header = subject ? `${label} ${subject}` : label;
  if (entry.outcome === "refused") {
    const reason = (entry.reasonCode && REASON_LABELS[entry.reasonCode]?.[idx]) || entry.reasonCode || REASON_LABELS["action-failed"]![idx];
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
  try { return new Intl.DateTimeFormat(lang === "ru" ? "ru-RU" : "en-GB", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(at)); }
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
    accounts: new Map(accounts.map(a => [a.id, a.label || a.email || a.id])),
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
              {accounts.filter(a => !effectiveProvider || a.provider === effectiveProvider).map(a => <option key={a.id} value={a.id}>{a.label || a.email || a.id}</option>)}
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
