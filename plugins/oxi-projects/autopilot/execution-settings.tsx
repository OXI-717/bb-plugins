import { Section, number, type Row } from "./view";
import { serverText } from "../server-text";
import { useCopy } from "../use-copy";
import {ModelPlanEditor,type ModelPlan} from "./model-plan-editor";
function Model({ value }: { value: string }) {
  const texts = useCopy().execution;
  const cut = value.lastIndexOf(" / ");
  const model = cut >= 0 ? value.slice(0, cut) : value;
  const level = cut >= 0 ? value.slice(cut + 3) : "";
  return (
    <>
      <p className="font-medium break-words">{model || texts.noModel}</p>
      {level && (
        <p className="text-xs text-muted-foreground mt-1">
          {texts.effortLevel((texts.effort as Record<string, string>)[level] ?? level)}
        </p>
      )}
    </>
  );
}
export function ExecutionSettings({ row, onSave }: { row: Row;onSave?:(plan:ModelPlan)=>Promise<void> }) {
  const t = useCopy();
  const texts = t.execution;
  const p = row.project;
  const controls = p.engineControls;
  const stale = !controls || !!controls.error || Date.now()-Date.parse(controls.checkedAt)>300_000 || !!row.snapshot.error || !row.snapshot.updatedAt || Date.now() - Date.parse(row.snapshot.updatedAt) > 300_000;
  const policy = texts.policy as Record<string, string>;
  const records = (p.executionPlan ?? []).map((x) => ({
    engine: x.engine,
    task: `${x.taskModel} / ${x.taskEffort}`,
    review: `${x.reviewModel} / ${x.reviewEffort}`,
  }));
  return (
    <Section title={texts.title}>
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {[
          [texts.state, t.autopilot.modes[p.state]],
          [texts.host, p.host],
          [texts.repositories, number(p.repoCount)],
          [texts.prsPerPass, number(p.maxPrs)],
        ].map(([label, value]) => (
          <div key={label}>
            <p className="text-xs text-muted-foreground">{label}</p>
            <p className="text-sm font-semibold mt-1">{value}</p>
          </div>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">{texts.pauses(controls?.host ?? p.host, controls?.error ? serverText(t, controls.error) : controls?.error ?? (!controls ? texts.pausesUnchecked : stale ? texts.pausesStale : controls.paused.length ? texts.pausesChecked : texts.pausesNone))}</p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm text-left">
          <thead className="text-xs text-muted-foreground border-b border-border">
            <tr>
              <th className="py-3 pr-4 font-normal">{texts.priority}</th>
              <th className="py-3 pr-4 font-normal">{texts.dev}</th>
              <th className="py-3 font-normal">{texts.review}</th>
            </tr>
          </thead>
          <tbody>
            {records.map((r, i) => (
              <tr key={i} className="border-b border-border last:border-0">
                <td className="py-3 pr-4 align-top">
                  <span className="text-muted-foreground mr-2">{i + 1}.</span>
                  {r.engine}
                  {controls?.paused.some(b => b.engine === r.engine) && <p className="mt-1 font-semibold">{stale ? texts.wasPaused : texts.paused}</p>}
                </td>
                <td className="py-3 pr-4 align-top">
                  <Model value={r.task} />
                </td>
                <td className="py-3 align-top">
                  <Model value={r.review} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!records.length && (
        <p className="text-sm text-muted-foreground">
          {texts.noEngines}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        {texts.order(policy[p.policy] ?? p.policy ?? t.noData)}
      </p>
      {!p.local&&<p className="text-xs text-muted-foreground">{texts.remoteSave}</p>}
      {(p.local||p.fleetRevision)?<ModelPlanEditor row={row} onSave={onSave}/>:<p className="text-xs text-muted-foreground">{texts.noRevision}</p>}
    </Section>
  );
}
