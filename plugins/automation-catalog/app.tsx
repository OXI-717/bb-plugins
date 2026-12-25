import { modelLabel, unlinkedProject } from "./lib/execution";
import { AutomationComposer, type ComposeIntent } from "./compose";
import { ParentNotice } from "./parent-notice";
import { triageCandidates, triageIntent } from "./lib/triage";
import { category } from "./lib/overview";
import { createPresentation, type DisplayNames } from "./lib/presentation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { definePluginApp, experimental_Icon as Icon, useRealtime, useRpc, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { catalogRpcContract } from "./src/catalog";
import type { CatalogList, CatalogTask } from "./src/catalog-types";
import { machineName, matchText, serverText } from "./lib/server-text";
import { saveUiLanguage } from "./ui-language";
import { useCopy, useUiLanguage } from "./use-copy";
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
  const t = useCopy();
  const language = useUiLanguage();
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
  const [error, setError] = useState<{ step: "list" | "refresh" | "reload"; cause: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshed, setRefreshed] = useState<"refreshed" | "refreshedPartly" | null>(null);
  const [filters, setFilters] = useState(readFilters);
  const [selected, setSelected] = useState<string | null>(() => /^\/?ext_[a-zA-Z0-9_-]+$/.test(subPath) ? subPath.replace(/^\//, "") : null);
  useEffect(() => { setSelected(/^\/?ext_[a-zA-Z0-9_-]+$/.test(subPath) ? subPath.replace(/^\//, "") : null); }, [subPath]);
  const [discovered, setDiscovered] = useState<{ query: string; matches: { key: string; excerpt: string }[]; unavailable: number } | null>(null);
  const [searchFailed, setSearchFailed] = useState(false);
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
        setError({ step: "list", cause: String(cause) });
        return false;
      },
    );
  }, [rpc]);
  useEffect(() => { void refresh(); }, [refresh]);
  useRealtime("automation-catalog", () => { void refresh(); });
  useEffect(() => {
    let cancelled = false;
    setSearchFailed(false); setDiscovered(null);
    if (filters.query.trim().length < 2) { setSearching(false); return; }
    setSearching(true);
    const timer = setTimeout(() => {
      rpc.call("catalog_search", { query: filters.query.trim() }).then(result => {
        if (!cancelled) setDiscovered({ query: filters.query, ...result });
      }, () => { if (!cancelled) setSearchFailed(true); })
        .finally(() => { if (!cancelled) setSearching(false); });
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [rpc, filters.query, data]);
  async function refreshSources() {
    if (!canRefreshBb) return;
    setRefreshing(true);
    setRefreshed(null);
    try {
      const result = await rpc.call("catalog_refresh");
      if (await refresh()) setRefreshed(result.deferred.length ? "refreshedPartly" : "refreshed");
      else setError({ step: "reload", cause: "" });
    } catch (cause) {
      setError({ step: "refresh", cause: cause instanceof Error ? cause.message : String(cause) });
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
    const task = data?.tasks.find(item => item.key === key);
    return task ? present(t, task).title : undefined;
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
  const display = new Map(tasks.map(task => [task.key, present(t, task)]));
  const restoredHost = tasks.find(task => task.host === filters.host || task.hostLabel === filters.host);
  const selectedHost = (restoredHost ? display.get(restoredHost.key)?.host : null) ?? filters.host;
  const states = new Map(
    tasks.map((task) => [
      task.key,
      health(
        t,
        task,
        data?.sources.find((s) => s.id === task.sourceId),
        now,
      ),
    ]),
  );
  const isReviewed = (task: CatalogTask) => ["reviewed", "resolved"].includes(states.get(task.key)!.mark ?? "");
  const discoveredMatches = discovered?.query === filters.query ? discovered.matches : [];
  const discoveredKeys = new Set(discoveredMatches.map(m => m.key));
  const archivedSourceIds = new Set(data?.sources.filter(source => source.archivedAt !== undefined).map(source => source.id));
  const matchingTasks = tasks.filter((task) => matchesFilters(task, { ...filters, state: "" }, discoveredKeys, display.get(task.key)));
  const archiveTasks = matchingTasks.filter(task => archivedSourceIds.has(task.sourceId));
  const filteredTasks = matchingTasks.filter(task => !archivedSourceIds.has(task.sourceId));
  const views = [
    { id: "current", label: t.list.views.current, count: filteredTasks.filter(task => category(task) === "current").length },
    { id: "registry", label: t.list.views.registry, count: filteredTasks.filter(task => category(task) === "registry" && task.state === "blocked").length },
    {
      id: "attention",
      label: t.list.views.attention,
      count: filteredTasks.filter(task => states.get(task.key)!.attention).length,
    },
    {
      id: "running",
      label: t.list.views.running,
      count: filteredTasks.filter(hasCurrentRun).length,
    },
    {
      id: "paused",
      label: t.list.views.paused,
      count: filteredTasks.filter(task => states.get(task.key)!.paused).length,
    },
    {
      id: "unmonitored",
      label: t.list.views.unmonitored,
      count: filteredTasks.filter(task => category(task) === "unmonitored").length,
    },
    {
      id: "missing",
      label: t.list.views.missing,
      count: filteredTasks.filter(task => task.missing).length,
    },
    { id: "executions", label: t.list.views.executions, count: filteredTasks.filter(task => category(task) === "executions").length },
    { id: "completed", label: t.list.views.completed, count: filteredTasks.filter(task => category(task) === "completed").length },
    { id: "reviewed", label: t.list.views.reviewed, count: filteredTasks.filter(task => isReviewed(task)).length },
    { id: "archive", label: t.list.views.archive, count: archiveTasks.length },
    { id: "", label: t.list.views.all, count: matchingTasks.length },
  ];
  const matched = (filters.state === "archive" ? archiveTasks : filters.state === "" ? matchingTasks : filteredTasks)
    .filter(
      (task) =>
        !filters.state || filters.state === "archive" ||
        (["current", "completed", "executions", "registry"].includes(filters.state)
          ? category(task) === filters.state && (filters.state !== "registry" || task.state === "blocked")
          : filters.state === "reviewed"
          ? isReviewed(task)
          : filters.state === "attention"
          ? states.get(task.key)!.attention
          : filters.state === "paused"
            ? states.get(task.key)!.paused
            : filters.state === "unmonitored"
              ? category(task) === "unmonitored"
            : filters.state === "missing"
              ? task.missing
            : filters.state === "running"
              ? hasCurrentRun(task)
              : task.state === filters.state),
    )
    .sort(
      (a, b) =>
        Number(states.get(b.key)!.attention) -
          Number(states.get(a.key)!.attention) ||
        states.get(a.key)!.rank - states.get(b.key)!.rank ||
        display.get(a.key)!.title.localeCompare(display.get(b.key)!.title),
    );
  const triage = data ? triageCandidates(t, data, filters, now, discoveredKeys, present) : [];
  const unavailableSources = data?.sources.filter(s => s.archivedAt === undefined &&
    (s.error || s.lastSuccessAt === null || now - s.lastSuccessAt > s.staleAfterMs)) ?? [];
  const lastPage = Math.max(0, Math.ceil(matched.length / 50) - 1);
  const currentPage = Math.min(page, lastPage);
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <main lang={language} className="mx-auto max-w-7xl space-y-4 p-3 sm:p-4">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold">{t.list.title}</h1>
            <div role="group" aria-label={t.language} className="flex">
              {(["ru", "en"] as const).map(value => <Button key={value} size="sm" variant="ghost" className="px-2"
                aria-pressed={language === value} onClick={() => saveUiLanguage(value)}>{value.toUpperCase()}</Button>)}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => navigate.toPluginPanel("catalog", { subPath: "audits" })}>{t.list.audits}</Button>
            <span title={t.list.triageHint}>
            <Button size="sm" variant="outline" disabled={!data || triage.length === 0}
              onClick={() => { if (data) setCompose(triageIntent(data, triage, filters, Date.now())); }}>
              {t.list.triage(triage.length)}
            </Button></span>
            <Button size="sm" variant="outline" disabled={refreshing || !canRefreshBb}
              aria-describedby={data && !canRefreshBb ? "catalog-refresh-unavailable" : undefined}
              onClick={() => void refreshSources()}>
              {refreshing ? t.list.refreshing : t.list.refresh}
            </Button>
            <Button
              size="sm"
              onClick={() => setCreating(!creating)}
              aria-expanded={creating}
              aria-label={t.list.create}
            >
              <span className="sm:hidden">{t.list.createShort}</span><span className="hidden sm:inline">{t.list.create}</span>
            </Button>
          </div>
        </header>
        <ParentNotice />
        {data && !canRefreshBb && <p id="catalog-refresh-unavailable" className="text-sm text-muted-foreground">{t.list.refreshUnavailable}</p>}
        {data && <section className="rounded-md border bg-card p-3 space-y-1" aria-label={t.list.summary}>
          <div className="hidden flex-wrap gap-x-4 gap-y-1 text-sm font-medium sm:flex">
            <button className="hover:underline" onClick={() => setFilters(f => ({ ...f, state: "current" }))}>{t.list.currentCount(filteredTasks.filter(task => category(task) === "current").length)}</button>
            <button className="hover:underline" onClick={() => setFilters(f => ({ ...f, state: "attention" }))}>{t.list.attentionCount(filteredTasks.filter(task => states.get(task.key)?.attention).length)}</button>
          </div>
          <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">{t.list.statesHelp}</summary>
            <p className="mt-2">{t.list.statesHelpText}</p>
          </details>
          {unavailableSources.map(s => <p className="text-sm text-destructive" key={s.id}>{t.list.checkSource(sourceLabel(t, s.name))}</p>)}
        </section>}
        <p className="text-sm text-muted-foreground"><span className="mr-1">{t.list.intro[Object.hasOwn(t.list.intro, filters.state) ? filters.state as keyof typeof t.list.intro : "other"]}</span>{" "}
          <a
            href="https://github.com/OXI-717/bb-plugins"
            target="_blank"
            rel="noopener noreferrer"
            className="whitespace-nowrap rounded-sm text-xs leading-[24px] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <Icon name="GithubLogo" aria-hidden className="mr-1.5 inline-block size-3.5 align-[-0.25em] fill-current [&_*]:stroke-0" />
            <span className="underline underline-offset-2">{t.list.starOnGitHub}</span>
            <Icon name="ExternalLink" aria-hidden className="ml-1.5 inline-block size-3 align-[-0.1em]" />
          </a>
        </p>
        {refreshed && <p role="status" className="text-xs text-muted-foreground">{t.list[refreshed]}</p>}
        {creating && (
          <section
            aria-label={t.list.create}
            className="rounded-md border bg-card p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-medium">{t.list.where}</h2>
              <select
                aria-label={t.list.creationScope}
                className="rounded-md border bg-background px-2 py-1 text-sm"
                value={creationScope}
                onChange={(e) => setCreationScope(e.target.value)}
              >
                <option value="personal">{t.scopes.personal}</option>
                <option value="team">{t.scopes.team}</option>
              </select>
            </div>
            <div className="grid gap-2 sm:grid-cols-3">
              {creationTypes.map((type) => (
                <button
                  key={type.id}
                  className="rounded-md border p-3 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() =>
                    setCompose({
                      title: t => t.list.createTitle(creationScope === "team", t.creation[type.id].label),
                      prompt: creationPrompt(type.id, creationScope),
                      draftKey: `catalog:create:${type.id}:${creationScope}`,
                    })
                  }
                >
                  <span className="block text-sm font-medium">
                    {t.creation[type.id].label} →
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t.creation[type.id].description}
                  </span>
                </button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              {t.list.createHelp}
            </p>
          </section>
        )}
        <select aria-label={t.list.section}
          className="h-11 w-full rounded-md border bg-background px-3 text-sm md:hidden"
          value={filters.state}
          onChange={e => setFilters({ ...filters, state: e.target.value })}>
          {views.map(view => <option key={view.id} value={view.id}>{view.label} ({view.count})</option>)}
        </select>
        <nav
          aria-label={t.list.sections}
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
            aria-label={t.list.search}
            placeholder={t.list.searchPlaceholder}
            maxLength={2000}
            value={filters.query}
            onChange={(e) => setFilters({ ...filters, query: e.target.value, state: "" })}
          />
          <Button className="sm:hidden" size="sm" variant="outline" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(value => !value)}>{t.list.filters}{[filters.source, filters.scope, filters.host, filters.project].filter(Boolean).length ? ` (${[filters.source, filters.scope, filters.host, filters.project].filter(Boolean).length})` : ""}</Button>
          <div className={`${filtersOpen ? "flex" : "hidden"} flex-wrap gap-2 sm:flex`}>
          {(["source", "scope", "host", "project"] as const).map((field) => {
            const values = [
              ...new Set(
                tasks
                  .map((task) =>
                    field === "source"
                      ? task.sourceId
                      : field === "project"
                        ? (display.get(task.key)!.projectId || unlinkedProject)
                        : field === "host" ? display.get(task.key)!.host
                        : task[field],
                  )
                  .filter((v): v is string => !!v),
              ),
            ];
            return (
              <select
                key={field}
                aria-label={t.list.filterNames[field]}
                className="h-11 min-w-0 max-w-full rounded-md border bg-background px-2 text-xs"
                value={field === "host" ? selectedHost : filters[field]}
                onChange={(e) =>
                  setFilters({ ...filters, [field]: e.target.value })
                }
              >
                <option value="">
                  {t.list.filterAll[field]}
                </option>
                {field === "source" && filters.source === "bb" && (
                  <option value="bb">BB</option>
                )}
                {values.map((v) => (
                  <option key={v} value={v}>
                    {field === "source"
                      ? sourceLabel(t, data?.sources.find((s) => s.id === v)?.name ?? v)
                      : field === "scope"
                        ? scopeLabel(t, v)
                        : field === "project"
                          ? (v === unlinkedProject ? t.project.none : [...display.values()].find(item => item.projectId === v)?.project ?? t.project.unavailable)
                          : machineName(t, v)}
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
            {t.list.reset}
          </Button>
          </div>
        </div>
        {error && (
          <div role="alert" className="rounded-md border p-3 text-sm">
            <p>
              {t.list.loadFailed}
            </p>
            <details className="text-xs text-muted-foreground">
              <summary>{t.connectionDetails}</summary>
              {error.step === "reload" ? t.list.refreshFailed(t.list.reloadFailed)
                : error.step === "refresh" ? t.list.refreshFailed(serverText(t, error.cause)) : serverText(t, error.cause)}
            </details>
          </div>
        )}
        {data === null && !error && <p role="status">{t.list.loading}</p>}
        {filters.query.trim().length >= 2 && <div className="text-xs text-muted-foreground space-y-1">
          <p>{t.list.searchHelp}</p>
          {searching && <p role="status">{t.list.searching}</p>}
          {searchFailed && <p role="alert">{t.list.searchFailed}</p>}
          {discovered?.query === filters.query && discovered.unavailable > 0 && <p>{t.list.promptsUnavailable(discovered.unavailable)}</p>}
          {[filters.source, filters.scope, filters.host, filters.project, filters.state].some(Boolean) && <button className="underline" onClick={() => setFilters({ ...emptyFilters, query: filters.query })}>{t.list.searchEverywhere}</button>}
        </div>}
        {data && (
          <p className="text-xs text-muted-foreground">
            {t.list.shown(matched.length, filteredTasks.length)}
          </p>
        )}
        {data && matched.length === 0 && (
          <div className="py-8 text-center text-sm text-muted-foreground">
            <p>
            {tasks.length
              ? filteredTasks.length
                ? t.list.emptySection
                : t.list.emptyFilters
              : t.list.emptyCatalog}
            </p>
            {filteredTasks.length > 0 && (
              <Button size="sm" variant="outline" className="mt-3"
                onClick={() => setFilters({ ...filters, state: "" })}>
                {t.list.showAll(filteredTasks.length)}
              </Button>
            )}
          </div>
        )}
        {matched.length > 0 && (
          <div className="overflow-x-auto rounded-md border">
            <table className="block w-full text-left text-sm md:table" aria-label={t.list.table}>
              <thead className="hidden border-b bg-muted/40 text-xs text-muted-foreground md:table-header-group">
                <tr>
                  <th className="px-3 py-2 font-medium">{t.list.columnName}</th>
                  <th className="px-3 py-2 font-medium">{t.list.columnState}</th>
                  <th className="hidden px-3 py-2 font-medium md:table-cell">
                    {t.list.columnSchedule}
                  </th>
                  <th className="hidden px-3 py-2 font-medium lg:table-cell">
                    {filters.state === "registry" ? t.observed : t.list.columnLastRun}
                  </th>
                </tr>
              </thead>
              <tbody className="block md:table-row-group">
                {matched
                  .slice(currentPage * 50, currentPage * 50 + 50)
                  .map((task) => {
                    const state = states.get(task.key)!;
                    const { title, project, projectId, host, finding } = display.get(task.key)!;
                    const status = <span className={`inline-flex rounded border px-2 py-0.5 text-xs font-medium ${state.tone === "danger" ? "border-destructive/40 text-destructive" : state.attention ? "border-foreground/40" : "border-border text-muted-foreground"}`}>{state.label}</span>;
                    const runTime = task.lastRun?.startedAt ?? task.lastRun?.finishedAt;
                    return (
                      <tr
                        key={task.key}
                        className="block border-b last:border-0 hover:bg-muted/40 md:table-row"
                      >
                        <td className="block min-w-0 px-3 py-2 align-top md:table-cell md:max-w-72 md:py-3">
                          <button
                            className="min-h-11 w-full break-words text-left font-semibold hover:underline focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                            onClick={() => { setSelected(task.key); navigate.toPluginPanel("catalog", { subPath: task.key }); }}
                          >
                            {title}
                          </button>
                          {discoveredMatches.find(m => m.key === task.key) && <p className="mt-1 text-xs text-muted-foreground">{matchText(t, discoveredMatches.find(m => m.key === task.key)!.excerpt)}</p>}
                          <p className="mb-2 break-words text-xs text-muted-foreground">
                            {projectId || task.projectName ? project + " · " : ""}
                            {host ? machineName(t, host) : t.machineMissing}
                            {!finding && !projectId && !task.projectName ? ` · ${sourceLabel(t, data?.sources.find(s => s.id === task.sourceId)?.name ?? t.list.catalog)}` : ""}
                          </p>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 md:hidden">
                            {status}
                            {runTime != null && <span className="text-xs text-muted-foreground">{finding ? t.observed : lastRunLabel(t, task)} · {timestamp(t, runTime)}</span>}
                          </div>
                          {!finding && task.agent && <p className="mt-1 hidden text-xs text-muted-foreground lg:block">{modelLabel(t, task)}</p>}
                          {!finding && task.schedule && <p className="mt-2 text-xs text-muted-foreground md:hidden">{catalogSchedule(t, task.schedule)}</p>}
                        </td>
                        <td className="hidden max-w-48 px-3 py-3 align-top md:table-cell">
                          {status}
                          {!finding && state.mark !== "scheduled" && <p className="mt-1 text-xs text-muted-foreground">{state.reason}</p>}
                        </td>
                        <td className="hidden max-w-64 px-3 py-3 align-top text-xs md:table-cell">
                          {finding ? "—" : catalogSchedule(t, task.schedule)}
                          {!finding && !task.missing && task.nextRunAt != null && (
                            <p className="mt-1 text-muted-foreground">
                              {t.nextRun(timestamp(t, task.nextRunAt))}
                            </p>
                          )}
                        </td>
                        <td className="hidden px-3 py-3 align-top text-xs lg:table-cell">
                          {finding ? (runTime == null ? "—" : `${t.observed} · ${timestamp(t, runTime)}`) : task.lastRun ? (
                            <>
                              <span
                                className={
                                  task.lastRun.status === "failed"
                                    ? "font-medium text-destructive"
                                    : ""
                                }
                              >
                                {lastRunLabel(t, task)}
                              </span>
                              <p className="mt-1 text-muted-foreground">
                                {timestamp(t,
                                  task.lastRun.startedAt ?? task.lastRun.finishedAt,
                                )}
                              </p>
                              {task.lastRun.startedAt === null &&
                                task.lastRun.finishedAt === null && (
                                  <p className="text-muted-foreground">
                                    {t.list.timeNotSaved}
                                  </p>
                                )}
                            </>
                          ) : (
                            <span className="text-muted-foreground">
                              {task.history === "not-connected" ? t.historyNotConnected : t.noRunData}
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
              {t.previous}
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
              {t.next}
            </Button>
          </div>
        )}
        <details open={unavailableSources.length > 0} className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">
            {t.list.sources(data?.sources.length ?? 0)}
            {unavailableSources.length > 0 ? t.list.sourcesUnavailable(unavailableSources.length) : ""}
          </summary>
          <div className="mt-2 space-y-2">
            {data?.sources.map((s) => (
              <p key={s.id}>
                {t.list.sourceUpdated(sourceLabel(t, s.name), timestamp(t, s.lastSuccessAt))}
                {s.archivedAt !== undefined
                  ? t.list.sourceArchived
                  : s.error
                  ? t.list.sourceError
                  : s.lastSuccessAt === null ||
                      now - s.lastSuccessAt > s.staleAfterMs
                    ? t.list.sourceStale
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
