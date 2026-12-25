import { modelLabel, unlinkedProject } from "./lib/execution";
import { AutomationComposer, type ComposeIntent } from "./compose";
import { ParentNotice } from "./parent-notice";
import { triageCandidates, triageIntent } from "./lib/triage";
import { category } from "./lib/overview";
import { createPresentation, type DisplayNames } from "./lib/presentation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { definePluginApp, experimental_Icon as Icon, useRealtime, useRpc, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { catalogRpcContract } from "./src/catalog";
import type { CatalogList } from "./src/catalog-types";
import { CatalogDetailView } from "./detail";
import { AuditPage } from "./audit";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { catalogSchedule } from "./lib/catalog-schedule";
import {
  emptyFilters,
  readFilters,
  matchesFilters,
  storageKey,
} from "./lib/filters";
import {
  health,
  hasCurrentRun,
  lastRunLabel,
  timestamp,
  scopeLabel,
  sourceLabel,
  creationTypes,
  creationPrompt,
} from "./lib/operations";

export function CatalogPage({ subPath = "" }: { subPath?: string }) {
  const rpc = useRpc<typeof catalogRpcContract>();
  const navigate = useBbNavigate();
  const [compose, setCompose] = useState<ComposeIntent | null>(null);
  const [data, setData] = useState<CatalogList | null>(null);
  const canRefreshBb = data?.sources.some(source => source.managedHere) ?? false;
  const [names, setNames] = useState<DisplayNames | null>(null);
  useEffect(() => {
    let active = true;
    void rpc.call("catalog_display_names").then(value => { if (active) setNames(value); }, () => {});
    return () => { active = false; };
  }, [rpc]);
  const present = useMemo(() => createPresentation(data, names), [data, names]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null);
  const [filters, setFilters] = useState(readFilters);
  const [selected, setSelected] = useState<string | null>(() => /^\/?ext_[a-zA-Z0-9_-]+$/.test(subPath) ? subPath.replace(/^\//, "") : null);
  useEffect(() => { setSelected(/^\/?ext_[a-zA-Z0-9_-]+$/.test(subPath) ? subPath.replace(/^\//, "") : null); }, [subPath]);
  const [discovered, setDiscovered] = useState<{ query: string; matches: { key: string; excerpt: string }[]; unavailable: number } | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [page, setPage] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [creating, setCreating] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [creationScope, setCreationScope] = useState("personal");
  const refresh = useCallback(() => {
    return rpc.call("catalog_list").then(
      (value) => {
        setData(value);
        setError(null);
        return true;
      },
      (cause) => {
        setError(String(cause));
        return false;
      },
    );
  }, [rpc]);
  useEffect(() => { void refresh(); }, [refresh]);
  useRealtime("automation-catalog", () => { void refresh(); });
  useEffect(() => {
    let cancelled = false;
    setSearchError(null); setDiscovered(null);
    if (filters.query.trim().length < 2) { setSearching(false); return; }
    setSearching(true);
    const timer = setTimeout(() => {
      rpc.call("catalog_search", { query: filters.query.trim() }).then(result => {
        if (!cancelled) setDiscovered({ query: filters.query, ...result });
      }, () => { if (!cancelled) setSearchError("Поиск по заданиям BB недоступен. Показаны совпадения по данным каталога."); })
        .finally(() => { if (!cancelled) setSearching(false); });
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [rpc, filters.query, data]);
  async function refreshSources() {
    if (!canRefreshBb) return;
    setRefreshing(true);
    setRefreshMessage(null);
    try {
      const result = await rpc.call("catalog_refresh");
      if (!await refresh()) throw new Error("Не удалось загрузить обновлённый каталог");
      setRefreshMessage(result.deferred.length
        ? "BB обновлён. Остальные источники обновляются по своему расписанию."
        : "Данные BB обновлены.");
    } catch (cause) {
      setError(`Не удалось опросить BB: ${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setRefreshing(false);
    }
  }
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(filters));
    } catch {}
    setPage(0);
  }, [filters]);
  const auditRoute = /^\/?audits(?:\/(ext_[a-zA-Z0-9_-]+))?\/?$/.exec(subPath);
  if (auditRoute) return <AuditPage taskKey={auditRoute[1]} taskTitle={key => {
    const task = data?.tasks.find(t => t.key === key);
    return task ? present(task).title : undefined;
  }} />;
  if (compose)
    return (
      <AutomationComposer intent={compose} onBack={() => setCompose(null)} />
    );
  if (selected)
    return (
      <div className="h-full overflow-y-auto">
        <CatalogDetailView
          key={selected}
          taskKey={selected}
          present={present}
          onBack={() => { setSelected(null); navigate.toPluginPanel("catalog", { replace: true }); void refresh(); }}
        />
      </div>
    );
  const tasks = data?.tasks ?? [];
  const display = new Map(tasks.map(task => [task.key, present(task)]));
  const restoredHost = tasks.find(task => task.host === filters.host || task.hostLabel === filters.host);
  const selectedHost = (restoredHost ? display.get(restoredHost.key)?.host : null) ?? filters.host;
  const states = new Map(
    tasks.map((t) => [
      t.key,
      health(
        t,
        data?.sources.find((s) => s.id === t.sourceId),
        now,
      ),
    ]),
  );
  const discoveredMatches = discovered?.query === filters.query ? discovered.matches : [];
  const discoveredKeys = new Set(discoveredMatches.map(m => m.key));
  const archivedSourceIds = new Set(data?.sources.filter(source => source.archivedAt !== undefined).map(source => source.id));
  const matchingTasks = tasks.filter((task) => matchesFilters(task, { ...filters, state: "" }, discoveredKeys, display.get(task.key)));
  const archiveTasks = matchingTasks.filter(task => archivedSourceIds.has(task.sourceId));
  const filteredTasks = matchingTasks.filter(task => !archivedSourceIds.has(task.sourceId));
  const views = [
    { id: "current", label: "Текущие", count: filteredTasks.filter(t => category(t) === "current").length },
    { id: "registry", label: "Реестр", count: filteredTasks.filter(t => category(t) === "registry" && t.state === "blocked").length },
    {
      id: "attention",
      label: "Требуют внимания",
      count: filteredTasks.filter((t) => states.get(t.key)!.attention).length,
    },
    {
      id: "running",
      label: "Выполняются / в очереди",
      count: filteredTasks.filter(hasCurrentRun).length,
    },
    {
      id: "paused",
      label: "Отключены",
      count: filteredTasks.filter((t) => states.get(t.key)!.paused).length,
    },
    {
      id: "unmonitored",
      label: "Без подтверждения состояния",
      count: filteredTasks.filter((t) => category(t) === "unmonitored").length,
    },
    {
      id: "missing",
      label: "Удалённые из источника",
      count: filteredTasks.filter((t) => t.missing).length,
    },
    { id: "executions", label: "Разовые исполнения", count: filteredTasks.filter(t => category(t) === "executions").length },
    { id: "completed", label: "Завершённые", count: filteredTasks.filter(t => category(t) === "completed").length },
    { id: "reviewed", label: "Разобраны", count: filteredTasks.filter(t => ["Разобрано", "Устранено"].includes(states.get(t.key)!.label)).length },
    { id: "archive", label: "Архив источников", count: archiveTasks.length },
    { id: "", label: "Все записи", count: matchingTasks.length },
  ];
  const matched = (filters.state === "archive" ? archiveTasks : filters.state === "" ? matchingTasks : filteredTasks)
    .filter(
      (t) =>
        !filters.state || filters.state === "archive" ||
        (["current", "completed", "executions", "registry"].includes(filters.state)
          ? category(t) === filters.state && (filters.state !== "registry" || t.state === "blocked")
          : filters.state === "reviewed"
          ? ["Разобрано", "Устранено"].includes(states.get(t.key)!.label)
          : filters.state === "attention"
          ? states.get(t.key)!.attention
          : filters.state === "paused"
            ? states.get(t.key)!.paused
            : filters.state === "unmonitored"
              ? category(t) === "unmonitored"
            : filters.state === "missing"
              ? t.missing
            : filters.state === "running"
              ? hasCurrentRun(t)
              : t.state === filters.state),
    )
    .sort(
      (a, b) =>
        Number(states.get(b.key)!.attention) -
          Number(states.get(a.key)!.attention) ||
        states.get(a.key)!.rank - states.get(b.key)!.rank ||
        display.get(a.key)!.title.localeCompare(display.get(b.key)!.title),
    );
  const triage = data ? triageCandidates(data, filters, now, discoveredKeys, present) : [];
  const unavailableSources = data?.sources.filter(s => s.archivedAt === undefined &&
    (s.error || s.lastSuccessAt === null || now - s.lastSuccessAt > s.staleAfterMs)) ?? [];
  const lastPage = Math.max(0, Math.ceil(matched.length / 50) - 1);
  const currentPage = Math.min(page, lastPage);
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <main className="mx-auto max-w-7xl space-y-4 p-3 sm:p-4">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-semibold">Автоматизации</h1>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => navigate.toPluginPanel("catalog", { subPath: "audits" })}>Журнал аудитов</Button>
            <span title="Черновик разбора по выбранным фильтрам, во всех разделах состояний. Агент запустится только после отправки.">
            <Button size="sm" variant="outline" disabled={!data || triage.length === 0}
              onClick={() => { if (data) setCompose(triageIntent(data, triage, filters, Date.now())); }}>
              Разобрать проблемы ({triage.length})
            </Button></span>
            <Button size="sm" variant="outline" disabled={refreshing || !canRefreshBb}
              aria-describedby={data && !canRefreshBb ? "catalog-refresh-unavailable" : undefined}
              onClick={() => void refreshSources()}>
              {refreshing ? "Обновляем BB…" : "Обновить BB"}
            </Button>
            <Button
              size="sm"
              onClick={() => setCreating(!creating)}
              aria-expanded={creating}
              aria-label="Создать автоматизацию"
            >
              <span className="sm:hidden">Создать</span><span className="hidden sm:inline">Создать автоматизацию</span>
            </Button>
          </div>
        </header>
        <ParentNotice />
        {data && !canRefreshBb && <p id="catalog-refresh-unavailable" className="text-sm text-muted-foreground">Ручное обновление недоступно: источник этого BB не подключён.</p>}
        {data && <section className="rounded-md border bg-card p-3 space-y-1" aria-label="Сводка автоматизаций">
          <div className="hidden flex-wrap gap-x-4 gap-y-1 text-sm font-medium sm:flex">
            <button className="hover:underline" onClick={() => setFilters(f => ({ ...f, state: "current" }))}>Текущие задачи: {filteredTasks.filter(t => category(t) === "current").length}</button>
            <button className="hover:underline" onClick={() => setFilters(f => ({ ...f, state: "attention" }))}>Требуют проверки: {filteredTasks.filter(t => states.get(t.key)?.attention).length}</button>
          </div>
          <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">Как читать состояния</summary>
            <p className="mt-2">Предупреждения в разделе «Реестр» относятся к учёту задач. Отдельно есть результаты запусков. Содержимое результатов автоматически не проверяется. Записи без подтверждения состояния показаны отдельно и не считаются сбоями. Новый сбой снова требует внимания, даже если предыдущий отмечен разобранным. Завершённые, отключённые и удалённые задачи доступны в отдельных разделах.</p>
          </details>
          {unavailableSources.map(s => <p className="text-sm text-destructive" key={s.id}>Проверьте подключение: {sourceLabel(s.name)}. Свежие сведения не получены; статусы ниже могут устареть.</p>)}
        </section>}
        <p className="text-sm text-muted-foreground"><span className="mr-1">{filters.state === "current" ? "Текущие задачи. Откройте название, чтобы посмотреть результаты или выбрать действие." : filters.state === "unmonitored" ? "Источник не подтвердил текущее состояние этих задач. Сохранённая история доступна в карточке; отсутствие живого состояния само по себе не означает сбой." : filters.state === "executions" ? "Разовые запуски systemd и их результаты." : filters.state === "completed" ? "Одноразовые задачи уже выполнены; новые запуски не ожидаются." : filters.state === "registry" ? "Записи, которые нужно добавить или обновить, и источники без свежих данных." : filters.state === "missing" ? "Задачи отсутствуют в последнем списке планировщика. Сохранена только их история." : "Выберите задачу, чтобы посмотреть результаты и доступные действия."}</span>{" "}
          <a
            href="https://github.com/OXI-717/bb-plugins"
            target="_blank"
            rel="noopener noreferrer"
            className="whitespace-nowrap rounded-sm text-xs leading-[24px] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <Icon name="GithubLogo" aria-hidden className="mr-1.5 inline-block size-3.5 align-[-0.25em] fill-current [&_*]:stroke-0" />
            <span className="underline underline-offset-2">Звезда на GitHub</span>
            <Icon name="ExternalLink" aria-hidden className="ml-1.5 inline-block size-3 align-[-0.1em]" />
          </a>
        </p>
        {refreshMessage && <p role="status" className="text-xs text-muted-foreground">{refreshMessage}</p>}
        {creating && (
          <section
            aria-label="Создать автоматизацию"
            className="rounded-md border bg-card p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-medium">Где запускать?</h2>
              <select
                aria-label="Тип автоматизации"
                className="rounded-md border bg-background px-2 py-1 text-sm"
                value={creationScope}
                onChange={(e) => setCreationScope(e.target.value)}
              >
                <option value="personal">Личная</option>
                <option value="team">Командная</option>
              </select>
            </div>
            <div className="grid gap-2 sm:grid-cols-3">
              {creationTypes.map((type) => (
                <button
                  key={type.id}
                  className="rounded-md border p-3 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() =>
                    setCompose({
                      title: `Создать ${creationScope === "team" ? "командную" : "личную"} автоматизацию · ${type.label}`,
                      prompt: creationPrompt(type.id, creationScope),
                      draftKey: `catalog:create:${type.id}:${creationScope}`,
                    })
                  }
                >
                  <span className="block text-sm font-medium">
                    {type.label} →
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {type.description}
                  </span>
                </button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              Откроется подготовленный запрос в BB. Добавьте описание задачи и отправьте
              его, чтобы начать настройку.
            </p>
          </section>
        )}
        <select aria-label="Раздел автоматизаций"
          className="h-11 w-full rounded-md border bg-background px-3 text-sm md:hidden"
          value={filters.state}
          onChange={e => setFilters({ ...filters, state: e.target.value })}>
          {views.map(view => <option key={view.id} value={view.id}>{view.label} ({view.count})</option>)}
        </select>
        <nav
          aria-label="Разделы автоматизаций"
          className="hidden flex-wrap gap-1 border-b pb-2 md:flex"
        >
          {views.map((view) => (
            <Button
              size="sm"
              key={view.id}
              className="shrink-0"
              variant={filters.state === view.id ? "outline" : "ghost"}
              aria-pressed={filters.state === view.id}
              onClick={() => setFilters({ ...filters, state: view.id })}
            >
              {view.label}
              <span
                className={
                  view.id === "attention" && view.count
                    ? "text-destructive"
                    : "text-muted-foreground"
                }
              >
                {view.count}
              </span>
            </Button>
          ))}
        </nav>
        <div className="flex flex-wrap gap-2">
          <Input
            className="h-11 w-full text-base sm:w-64"
            aria-label="Поиск автоматизаций"
            placeholder="Название, проект или машина…"
            maxLength={2000}
            value={filters.query}
            onChange={(e) => setFilters({ ...filters, query: e.target.value, state: "" })}
          />
          <Button className="sm:hidden" size="sm" variant="outline" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(value => !value)}>Фильтры{[filters.source, filters.scope, filters.host, filters.project].filter(Boolean).length ? ` (${[filters.source, filters.scope, filters.host, filters.project].filter(Boolean).length})` : ""}</Button>
          <div className={`${filtersOpen ? "flex" : "hidden"} flex-wrap gap-2 sm:flex`}>
          {(["source", "scope", "host", "project"] as const).map((field) => {
            const values = [
              ...new Set(
                tasks
                  .map((t) =>
                    field === "source"
                      ? t.sourceId
                      : field === "project"
                        ? (display.get(t.key)!.projectId || unlinkedProject)
                        : field === "host" ? display.get(t.key)!.host
                        : t[field],
                  )
                  .filter((v): v is string => !!v),
              ),
            ];
            return (
              <select
                key={field}
                aria-label={{ source: "Источник", scope: "Тип", host: "Машина", project: "Проект" }[field]}
                className="h-11 min-w-0 max-w-full rounded-md border bg-background px-2 text-xs"
                value={field === "host" ? selectedHost : filters[field]}
                onChange={(e) =>
                  setFilters({ ...filters, [field]: e.target.value })
                }
              >
                <option value="">
                  {
                    {
                      source: "Все источники",
                      scope: "Любой тип",
                      host: "Все машины",
                      project: "Все проекты",
                    }[field]
                  }
                </option>
                {field === "source" && filters.source === "bb" && (
                  <option value="bb">BB</option>
                )}
                {values.map((v) => (
                  <option key={v} value={v}>
                    {field === "source"
                      ? sourceLabel(data?.sources.find((s) => s.id === v)?.name ?? v)
                      : field === "scope"
                        ? scopeLabel(v)
                        : field === "project"
                          ? (v === unlinkedProject ? "Без привязки к проекту" : [...display.values()].find(t => t.projectId === v)?.project ?? "Название проекта недоступно")
                          : v}
                  </option>
                ))}
              </select>
            );
          })}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setFilters({ ...emptyFilters, state: "current" })}
          >
            Сбросить
          </Button>
          </div>
        </div>
        {error && (
          <div role="alert" className="rounded-md border p-3 text-sm">
            <p>
              Не удалось обновить каталог. Последние загруженные данные
              сохранены.
            </p>
            <details className="text-xs text-muted-foreground">
              <summary>Подробности соединения</summary>
              {error}
            </details>
          </div>
        )}
        {data === null && !error && <p role="status">Загрузка автоматизаций…</p>}
        {filters.query.trim().length >= 2 && <div className="text-xs text-muted-foreground space-y-1">
          <p>Поиск по названию, описанию, заданию BB и целевому треду. Задания внешних планировщиков не подключены к текстовому поиску.</p>
          {searching && <p role="status">Ищем в заданиях BB…</p>}
          {searchError && <p role="alert">{searchError}</p>}
          {discovered?.query === filters.query && discovered.unavailable > 0 && <p>Текст задания недоступен у {discovered.unavailable} записей BB; они по-прежнему находятся по названию.</p>}
          {[filters.source, filters.scope, filters.host, filters.project, filters.state].some(Boolean) && <button className="underline" onClick={() => setFilters({ ...emptyFilters, query: filters.query })}>Искать во всех разделах и проектах</button>}
        </div>}
        {data && (
          <p className="text-xs text-muted-foreground">
            Показано: {matched.length} из {filteredTasks.length}
          </p>
        )}
        {data && matched.length === 0 && (
          <div className="py-8 text-center text-sm text-muted-foreground">
            <p>
            {tasks.length
              ? filteredTasks.length
                ? "В этом разделе записей нет. По выбранным фильтрам есть записи в других разделах."
                : "По заданным фильтрам автоматизаций нет."
              : "Нет подключённых автоматизаций. Создайте новую или подключите источник."}
            </p>
            {filteredTasks.length > 0 && (
              <Button size="sm" variant="outline" className="mt-3"
                onClick={() => setFilters({ ...filters, state: "" })}>
                Показать все записи по фильтрам ({filteredTasks.length})
              </Button>
            )}
          </div>
        )}
        {matched.length > 0 && (
          <div className="overflow-x-auto rounded-md border">
            <table className="block w-full text-left text-sm md:table" aria-label="Список автоматизаций">
              <thead className="hidden border-b bg-muted/40 text-xs text-muted-foreground md:table-header-group">
                <tr>
                  <th className="px-3 py-2 font-medium">Автоматизация / источник</th>
                  <th className="px-3 py-2 font-medium">Состояние</th>
                  <th className="hidden px-3 py-2 font-medium md:table-cell">
                    Расписание
                  </th>
                  <th className="hidden px-3 py-2 font-medium lg:table-cell">
                    {filters.state === "registry" ? "Обнаружено" : "Последний запуск"}
                  </th>
                </tr>
              </thead>
              <tbody className="block md:table-row-group">
                {matched
                  .slice(currentPage * 50, currentPage * 50 + 50)
                  .map((t) => {
                    const state = states.get(t.key)!;
                    const { title, project, projectId, host, finding } = display.get(t.key)!;
                    const status = <span className={`inline-flex rounded border px-2 py-0.5 text-xs font-medium ${state.tone === "danger" ? "border-destructive/40 text-destructive" : state.attention ? "border-foreground/40" : "border-border text-muted-foreground"}`}>{state.label}</span>;
                    const runTime = t.lastRun?.startedAt ?? t.lastRun?.finishedAt;
                    return (
                      <tr
                        key={t.key}
                        className="block border-b last:border-0 hover:bg-muted/40 md:table-row"
                      >
                        <td className="block min-w-0 px-3 py-2 align-top md:table-cell md:max-w-72 md:py-3">
                          <button
                            className="min-h-11 w-full break-words text-left font-semibold hover:underline focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                            onClick={() => { setSelected(t.key); navigate.toPluginPanel("catalog", { subPath: t.key }); }}
                          >
                            {title}
                          </button>
                          {discoveredMatches.find(m => m.key === t.key) && <p className="mt-1 text-xs text-muted-foreground">{discoveredMatches.find(m => m.key === t.key)!.excerpt}</p>}
                          <p className="mb-2 break-words text-xs text-muted-foreground">
                            {projectId || t.projectName ? project + " · " : ""}
                            {host ?? "Машина не указана"}
                            {!finding && !projectId && !t.projectName ? ` · ${sourceLabel(data?.sources.find(s => s.id === t.sourceId)?.name ?? "Каталог")}` : ""}
                          </p>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 md:hidden">
                            {status}
                            {runTime != null && <span className="text-xs text-muted-foreground">{finding ? "Обнаружено" : lastRunLabel(t)} · {timestamp(runTime)}</span>}
                          </div>
                          {!finding && t.agent && <p className="mt-1 hidden text-xs text-muted-foreground lg:block">{modelLabel(t)}</p>}
                          {!finding && t.schedule && <p className="mt-2 text-xs text-muted-foreground md:hidden">{catalogSchedule(t.schedule)}</p>}
                        </td>
                        <td className="hidden max-w-48 px-3 py-3 align-top md:table-cell">
                          {status}
                          {!finding && state.reason !== "Расписание включено" && <p className="mt-1 text-xs text-muted-foreground">{state.reason}</p>}
                        </td>
                        <td className="hidden max-w-64 px-3 py-3 align-top text-xs md:table-cell">
                          {finding ? "—" : catalogSchedule(t.schedule)}
                          {!finding && !t.missing && t.nextRunAt != null && (
                            <p className="mt-1 text-muted-foreground">
                              Следующий запуск: {timestamp(t.nextRunAt)}
                            </p>
                          )}
                        </td>
                        <td className="hidden px-3 py-3 align-top text-xs lg:table-cell">
                          {finding ? (runTime == null ? "—" : "Обнаружено · " + timestamp(runTime)) : t.lastRun ? (
                            <>
                              <span
                                className={
                                  t.lastRun.status === "failed"
                                    ? "font-medium text-destructive"
                                    : ""
                                }
                              >
                                {lastRunLabel(t)}
                              </span>
                              <p className="mt-1 text-muted-foreground">
                                {timestamp(
                                  t.lastRun.startedAt ?? t.lastRun.finishedAt,
                                )}
                              </p>
                              {t.lastRun.startedAt === null &&
                                t.lastRun.finishedAt === null && (
                                  <p className="text-muted-foreground">
                                    Время не сохранено
                                  </p>
                                )}
                            </>
                          ) : (
                            <span className="text-muted-foreground">
                              {t.history === "not-connected" ? "История не подключена" : "Данных о запусках нет"}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        )}
        {matched.length > 50 && (
          <div className="flex items-center justify-end gap-2 text-xs">
            <Button
              size="sm"
              variant="ghost"
              disabled={currentPage === 0}
              onClick={() => setPage(currentPage - 1)}
            >
              Назад
            </Button>
            <span>
              {currentPage + 1} / {lastPage + 1}
            </span>
            <Button
              size="sm"
              variant="ghost"
              disabled={currentPage === lastPage}
              onClick={() => setPage(currentPage + 1)}
            >
              Далее
            </Button>
          </div>
        )}
        <details open={unavailableSources.length > 0} className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">
            Подключённые источники ({data?.sources.length ?? 0})
            {unavailableSources.length > 0 ? ` · Нет свежих данных: ${unavailableSources.length}` : ""}
          </summary>
          <div className="mt-2 space-y-2">
            {data?.sources.map((s) => (
              <p key={s.id}>
                {sourceLabel(s.name)} · Обновлено {timestamp(s.lastSuccessAt)}
                {s.archivedAt !== undefined
                  ? " · В архиве"
                  : s.error
                  ? " · Ошибка соединения"
                  : s.lastSuccessAt === null ||
                      now - s.lastSuccessAt > s.staleAfterMs
                    ? " · Данные устарели"
                    : ""}
              </p>
            ))}
          </div>
        </details>
      </main>
    </div>
  );
}
export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "catalog",
    title: "OXI Automation Catalog",
    icon: "Repeat",
    path: "catalog",
    component: CatalogPage,
  });
});
