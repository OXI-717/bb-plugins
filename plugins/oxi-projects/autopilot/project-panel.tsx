import {useRpc} from "./rpc";
import { ProjectPrSections } from "./project-pr-sections";
import { ProblemList } from "./problem-list";
import { ExecutionSettings } from "./execution-settings";
import type {ModelPlan} from "./model-plan-editor";
import { Button } from "./components/ui/button";
import { serverText } from "../server-text";
import { useCopy } from "../use-copy";
import { DEV_PHASE, REVIEW_PHASE, phaseName } from "./work";
import {
  number,
  date,
  readableTimes,
  ago,
  Section,
  Empty,
  Metric,
  type Row,
  type DetailState,
} from "./view";
export function ProjectPanel({
  row,
  bbProjectId,
  detail,
  reload,
  now,
  savePlan,
}: {
  row: Row;
  bbProjectId?: string;
  detail: DetailState | null;
  reload: () => void;
  now: number;
  savePlan?:(plan:ModelPlan)=>Promise<void>;
}) {
  const t = useCopy();
  const texts = t.autopilot;
  const { project: p, snapshot: s, runs, summary } = row;
  const data = s.data!;
  const latestDev = runs.find((r) => r.phase === DEV_PHASE);
  const latestReview = runs.find((r) => r.phase === REVIEW_PHASE);
  const remoteSelection = detail?.data?.signals
    .flatMap((s) => s.rows)
    .find(
      (r) =>
        r.startsWith(`${p.name}:`) &&
        (r.includes("отбор") || r.includes("очередь")),
    );
  const tasks = runs.flatMap((r) =>
    r.tasks.map((task) => ({ ...task, at: r.at, engine: r.engine })),
  );
  const uniqueTasks = tasks.filter(
    (task, i) =>
      tasks.findIndex(
        (x) =>
          x.repo === task.repo &&
          x.issue === task.issue &&
          x.pipelineId === task.pipelineId,
      ) === i,
  );
  const repoPaths = new Set(
    runs.flatMap((r) => [...r.repos, ...r.tasks.map((task) => task.repo)]),
  );
  const pipelineIds = new Set(tasks.map((task) => task.pipelineId).filter(Boolean));
  const pipelines = data.pipelines.filter(
    (x) => pipelineIds.has(x.id) || repoPaths.has(x.repo),
  );
  const alerts = data.status.alerts.filter((a) => a.startsWith(`${p.name}:`));
  return (
    <article
      aria-label={texts.project(p.name)}
      className="space-y-4 border-t border-border pt-5"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs text-muted-foreground uppercase tracking-wide">
            {texts.selected(p.host)}
          </p>
          <h2 className="text-2xl font-semibold mt-1">{p.name}</h2>
          <p className="text-sm mt-2">
            {summary.label}{" "}
            <span className="text-muted-foreground">· {readableTimes(t, serverText(t, summary.reason))}</span>
          </p>
        </div>
        <Button variant="outline" onClick={reload} disabled={detail?.loading}>
          {detail?.loading ? texts.checking : texts.check}
        </Button>
      </header>
      <section className="rounded-lg border border-border p-3 space-y-1 text-sm">
        <p>{texts.snapshot(s.updatedAt ? date(t, s.updatedAt) : null, !!s.error)}</p>
        {s.error&&<p role="alert">{serverText(t, s.error)}</p>}
        <p>{texts.diagnostics(detail?.data?.observedAt ? date(t, detail.data.observedAt) : null, !!detail?.data&&now-Date.parse(detail.data.observedAt)>300_000, !!detail?.loading)}</p>
        {!p.local&&<p>{texts.runsOn(p.host)}</p>}
        {p.issues===null&&p.autoPrs===null&&p.devPrs===null&&<p className="text-muted-foreground">{texts.countsPending}</p>}
      </section>
      <p className="text-xs text-muted-foreground">GitHub: {p.countsAt?date(t, p.countsAt):texts.firstResult}{p.countsError?` · ${serverText(t, p.countsError)}`:""}</p>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric
          value={number(p.issues)}
          label={texts.openIssues}
        />
        <Metric value={number(p.autoPrs)} label={texts.reviewPrs} />
        <Metric value={number(p.devPrs)} label={texts.taskPrs} />
        <Metric
          value={latestDev ? number(latestDev.launched) : "—"}
          label={texts.lastLaunched}
        />
      </div>
      <ProjectPrSections detail={detail} sourceId={s.source.id} project={p.name} bbProjectId={bbProjectId} />
      {p.partial && (
        <p className="text-sm text-muted-foreground">
          {texts.countsPartial}
        </p>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <Section title={texts.lastSelection}>
          {latestDev ? (
            <>
              <p className="text-xs text-muted-foreground">
                {date(t, latestDev.at)} · {ago(t, latestDev.at, now)} ·{" "}
                {latestDev.engine || texts.noEngine}
              </p>
              <p className="text-sm">
                {texts.candidates} <b>{number(latestDev.candidates)}</b> · {texts.launched}{" "}
                <b>{number(latestDev.launched)}</b> ·{" "}
                {latestDev.scanComplete
                  ? texts.scanComplete
                  : texts.scanUnconfirmed}
              </p>
              {latestDev.reason && (
                <p className="text-sm">{serverText(t, latestDev.reason)}</p>
              )}
              {latestDev.filters.length > 0 && (
                <ul className="text-sm space-y-1">
                  {latestDev.filters.map((f, i) => (
                    <li key={i}>• {f}</li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <Empty>
              {(remoteSelection ? readableTimes(t, serverText(t, remoteSelection)) : null) ||
                (p.local
                  ? texts.noSelection
                  : texts.selectionElsewhere)}
            </Empty>
          )}
        </Section>
        <Section title={texts.lastReview}>
          {latestReview ? (
            <>
              <p className="text-xs text-muted-foreground">
                {date(t, latestReview.at)} · {ago(t, latestReview.at, now)} ·{" "}
                {latestReview.engine || texts.noEngine}
              </p>
              {latestReview.reason && (
                <p className="text-sm">{latestReview.reason}</p>
              )}
              <p className="text-sm whitespace-pre-wrap break-words leading-relaxed">
                {latestReview.summary || texts.noReviewText}
              </p>
            </>
          ) : (
            <Empty>{texts.noReview}</Empty>
          )}
        </Section>
      </div>
      <ProblemList key={`${s.source.id}/${p.name}`} row={row} detail={detail} bbProjectId={bbProjectId} />
      <Section title={texts.tasks}>
        {uniqueTasks.length ? (
          <div className="space-y-3">
            {uniqueTasks.map((task, i) => (
              <div
                key={i}
                className="border-b border-border pb-3 last:border-0"
              >
                <div className="flex justify-between gap-3">
                  <p className="text-sm font-medium">
                    #{task.issue ?? "—"} · {task.title || texts.untitled}
                  </p>
                  <span className="text-xs rounded bg-surface-recessed px-2 py-1">
                    {task.status}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  {task.repo.split("/").pop()} · {task.engine} · {date(t, task.at)}
                </p>
                {task.reason && <p className="text-sm mt-2">{task.reason}</p>}
                {task.pipelineId && (
                  <p className="text-xs text-muted-foreground mt-1">
                    {texts.pipeline(task.pipelineId)}
                  </p>
                )}
              </div>
            ))}
          </div>
        ) : (
          <Empty>
            {texts.noTasks}
          </Empty>
        )}
        {pipelines.length > 0 && (
          <div className="space-y-2">
            {pipelines.map((x) => (
              <p key={x.id} className="text-sm">
                {x.id} · {x.status} · {x.engine} · {date(t, x.updatedAt)}
              </p>
            ))}
            <p className="text-xs text-muted-foreground">
              {texts.pipelineHelp}
            </p>
          </div>
        )}
      </Section>
      <Section title={texts.history}>
        {runs.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-muted-foreground">
                <tr>
                  <th className="pb-2">{texts.when}</th>
                  <th>{texts.work}</th>
                  <th>{texts.engine}</th>
                  <th>{texts.result}</th>
                </tr>
              </thead>
              <tbody>
                {runs.slice(0, 20).map((r, i) => (
                  <tr key={i} className="border-t border-border">
                    <td className="py-2 whitespace-nowrap pr-3">
                      {date(t, r.at)}
                    </td>
                    <td className="pr-3">{phaseName(t, r.phase)}</td>
                    <td className="pr-3">{r.engine || "—"}</td>
                    <td className="py-2">
                      {r.reason ||
                        (r.phase === DEV_PHASE
                          ? texts.counts(number(r.candidates), number(r.launched))
                          : r.summary
                              .split("\n")
                              .find((l) => l.includes("итог:")) ||
                            texts.reviewSaved)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>
            {p.local ? texts.noHistory : texts.historyElsewhere}
          </Empty>
        )}
      </Section>
      {detail?.data?.activity && p.local && (
        <Section title={texts.week}>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Metric
              value={number(detail.data.activity.fixed)}
              label={texts.fixed}
            />
            <Metric
              value={number(detail.data.activity.followups)}
              label={texts.followups}
            />
            <Metric
              value={number(detail.data.activity.failed)}
              label={texts.failed}
            />
            <Metric
              value={number(detail.data.activity.budgetStops)}
              label={texts.budgetStops}
            />
          </div>
          <Empty>
            {texts.weekHelp}
          </Empty>
        </Section>
      )}
      <ExecutionSettings row={row} onSave={savePlan} />
    </article>
  );
}
