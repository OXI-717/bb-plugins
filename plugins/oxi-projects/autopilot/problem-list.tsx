import {isFreshProjectDetail,freshProjectSignals} from "./work";
import {ProjectAnalysis} from "./project-analysis";
import {WorkActions} from '../work-actions';
import {useRpc} from "./rpc";
import { useEffect, useState } from "react";
import {  useRealtime, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./contract";
import type { Link } from "./dispatch";
import { presentProblem, formatProblemContext } from "./problems";
import { copy, type Copy } from "../copy";
import { serverText } from "../server-text";
import { useCopy } from "../use-copy";
import { Button } from "./components/ui/button";
import { readableTimes, date, type Row, type DetailState } from "./view";
const statusLabel = (t: Copy, status: string) =>
  (t.problems.status as Record<string, string>)[status] ?? status;
export function ProblemList({
  row,
  bbProjectId,
  detail,
}: {
  row: Row;
  bbProjectId?:string;
  detail: DetailState | null;
}) {
  const t = useCopy();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [links, setLinks] = useState<Link[]>([]),
    [revision, setRevision] = useState(0),
    [message, setMessage] = useState<{ problem: string; text: "copied" | "copyFailed" } | null>(
      null,
    );
  const sourceId = row.snapshot.source.id,
    project = row.project.name;
  useRealtime("changed", () => setRevision((v) => v + 1));
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const value = await rpc.call("links", { sourceId, project });
        if (alive) setLinks(value);
      } catch {}
    };
    void load();
    return () => {
      alive = false;
    };
  }, [rpc, sourceId, project, revision]);
  const alerts =
    row.snapshot.data?.status.alerts.filter((a) =>
      a.startsWith(`${project}:`),
    ) ?? [];
  const freshDetail=isFreshProjectDetail(detail?.data)?{...detail!.data!,signals:freshProjectSignals(detail!.data)}:null;
  const observations = [
    ...(row.project.engineControls?.error?[copy.ru.server.enginePauses(row.project.host)+row.project.engineControls.error]:[]),
    ...(row.project.countsError?[copy.ru.server.counts+row.project.countsError]:[]),
    ...alerts,
    ...(freshDetail?.signals.flatMap((s) => s.rows) ?? []),
    ...(freshDetail?.errors ?? []),
  ];
  const unique = [...new Set(observations)];
  async function copyContext(problem: string) {
    try {
      await navigator.clipboard.writeText(
        formatProblemContext(row.snapshot, project, problem, freshDetail),
      );
      setMessage({ problem, text: "copied" });
    } catch {
      setMessage({
        problem,
        text: "copyFailed",
      });
    }
  }
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">{t.problems.title}</h3>
        {detail?.data && (
          <span className="text-xs text-muted-foreground">
            {t.problems.checkedAt(date(t, detail.data.observedAt))}
          </span>
        )}
      </div>
      {detail?.loading && (
        <p role="status" className="text-sm text-muted-foreground">
          {t.autopilot.checking}
        </p>
      )}
      {detail?.error && (
        <p role="alert" className="text-sm text-destructive">
          {serverText(t, detail.error)}
        </p>
      )}
      {unique.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {t.problems.draftHelp}
        </p>
      )}
      {(unique.length>0 || row.summary?.tone==="error" || row.summary?.tone==="warning")&&<ProjectAnalysis key={`${sourceId}/${project}`} sourceId={sourceId} project={project} bbProjectId={bbProjectId}/>}
      {unique.map((raw) => {
        const problem = presentProblem(t, raw),
          linked = links.find((l) => l.problem === raw);
        return (
          <section
            key={raw}
            className={`rounded-lg border p-4 ${problem.kind === "error" ? "border-destructive/40" : "border-border"} bg-card`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold">{problem.title}</p>
                <p className="text-sm text-muted-foreground leading-relaxed mt-1">
                  {readableTimes(t, serverText(t, problem.description))}
                </p>
              </div>
              <span className="text-xs text-muted-foreground">
                {t.problems.kind[problem.kind]}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 mt-3">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void copyContext(raw)}
              >
                {t.problems.copy}
              </Button>
              {linked ? (
                <>
                  <Button
                    size="sm"
                    onClick={() => navigate.toThread(linked.threadId)}
                  >
                    {t.problems.openThread}
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    {statusLabel(t, linked.status)}
                  </span>
                </>
              ) : null}
            </div>
            {message?.problem === raw && (
              <p role="status" className="text-xs mt-2">
                {t.problems[message.text]}
              </p>
            )}
            {linked?.error && (
              <p className="text-xs text-destructive mt-2">{serverText(t, linked.error)}</p>
            )}
          </section>
        );
      })}
      {!unique.length && !detail?.loading && (
        <p className="text-sm text-muted-foreground">
          {t.problems.none}
        </p>
      )}
      {links.length > 0 && (
        <section className="rounded-lg border border-border p-4">
          <h3 className="text-sm font-semibold mb-3">{t.problems.linked}</h3>
          <div className="space-y-2">
            {links.map((l) => (
              <div
                key={l.key}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <button
                  className="text-sm text-left hover:underline"
                  onClick={() => navigate.toThread(l.threadId)}
                >
                  {presentProblem(t, l.problem).title}
                </button>
                <span className="text-xs text-muted-foreground">
                  {statusLabel(t, l.status)} · {date(t, l.createdAt)}
                </span>
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground mt-3">
            {t.problems.linkedHelp}
          </p>
        </section>
      )}
    </div>
  );
}
