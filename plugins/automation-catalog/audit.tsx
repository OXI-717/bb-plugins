import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc, useRealtime, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { catalogRpcContract } from "./src/catalog";
import type { AuditList, AuditRecord } from "./src/audit-types";
import { Button } from "./components/ui/button";
import { timestamp } from "./lib/operations";
import { journalText, serverText, taskName } from "./lib/server-text";
import { useCopy, useUiLanguage } from "./use-copy";

function evidenceUrl(value: string) {
  if (value.startsWith("/plugins/")) return value;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
export function AuditCard({ record, presentInCatalog = true, taskTitle, onSelect }: { record: AuditRecord; presentInCatalog?: boolean; taskTitle?: string; onSelect?: () => void }) {
  const t = useCopy();
  const navigate = useBbNavigate();
  return <article className="rounded-md border p-3 space-y-2 text-sm">
    <header className="flex flex-wrap justify-between gap-2">
      {onSelect ? <button className="font-semibold text-left underline" onClick={onSelect}>{taskTitle ?? (/^OXI · \w[\w-]* · host_/.test(record.task.name) ? t.registryWarning : taskName(t, record.task.name))}</button> : <h4 className="font-semibold">{journalText(t, record.summary)}</h4>}
      <span className="text-xs text-muted-foreground">{record.kind === "action" ? t.audit.action : t.audit.audit} · {timestamp(t, record.checkedAt)}</span>
    </header>
    {onSelect && <p>{journalText(t, record.summary)}</p>}
    <p>{t.audit.outcomes[record.outcome]} · {t.audit.decisions[record.decision]}</p>
    {!presentInCatalog && <p className="text-xs text-muted-foreground">{t.audit.cardDeleted}</p>}
    <dl className="space-y-2">
      <div><dt className="font-medium">{t.audit.checked}</dt><dd className="whitespace-pre-wrap break-words">{journalText(t, record.checks)}</dd></div>
      {record.changes && <div><dt className="font-medium">{t.audit.changed}</dt><dd className="whitespace-pre-wrap break-words">{journalText(t, record.changes)}</dd></div>}
      {record.remaining && <div><dt className="font-medium">{t.audit.remaining}</dt><dd className="whitespace-pre-wrap break-words">{record.remaining}</dd></div>}
      {!!record.evidence.length && <div><dt className="font-medium">{t.audit.evidence}</dt><dd><ul className="list-disc pl-5">{record.evidence.map((value, index) => {
        const url = evidenceUrl(value);
        return <li key={index} className="break-words">{url ? <a href={url} target="_blank" rel="noreferrer" className="underline">{value}</a> : value}</li>;
      })}</ul></dd></div>}
    </dl>
    <footer className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span>{t.audit.recorded(timestamp(t, record.recordedAt))}</span>
      {record.authorThreadId && <Button size="sm" variant="outline" onClick={() => navigate.toThread(record.authorThreadId!)}>{t.audit.openThread}</Button>}
    </footer>
  </article>;
}

export function AuditPanel({ taskKey, archive = false, taskTitle }: { taskKey?: string; archive?: boolean; taskTitle?: (key: string) => string | undefined }) {
  const t = useCopy();
  const rpc = useRpc<typeof catalogRpcContract>();
  const navigate = useBbNavigate();
  const [data, setData] = useState<AuditList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [form, setForm] = useState({ outcome: "not-run" as AuditRecord["outcome"], decision: "undecided" as AuditRecord["decision"], summary: "", checks: "", changes: "", remaining: "", evidence: "" });
  function edit(update: (value: typeof form) => typeof form) { setRequestKey(crypto.randomUUID()); setForm(update); }
  const pageSize = archive ? 20 : 5;
  const generation = useRef(0);
  const load = useCallback(async (pageOffset = offset) => {
    const request = ++generation.current;
    try {
      const result = await rpc.call("catalog_audit_list", { ...(taskKey ? { key: taskKey } : {}), query, offset: pageOffset, limit: pageSize });
      if (request === generation.current) { setData(result); setError(null); }
    } catch (cause) { if (request === generation.current) setError(cause instanceof Error ? cause.message : String(cause)); }
  }, [rpc, taskKey, query, offset, pageSize]);
  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);
  useRealtime("automation-catalog", () => { void load(); });
  async function save() {
    if (!taskKey) return;
    setPending(true); setError(null);
    try {
      await rpc.call("catalog_audit_append", { ...form, key: taskKey, idempotencyKey: requestKey, evidence: form.evidence.split("\n").map(s => s.trim()).filter(Boolean) });
      setEditing(false); setRequestKey(crypto.randomUUID()); setOffset(0); await load(0);
      setForm({ outcome: "not-run", decision: "undecided", summary: "", checks: "", changes: "", remaining: "", evidence: "" });
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPending(false); }
  }
  return <section aria-label={t.audit.history} className="space-y-3 rounded-md border p-3">
    <header className="flex flex-wrap justify-between gap-2">
      <h3 className="font-semibold">{t.audit.history}</h3>
      <div className="flex flex-wrap gap-2">
        {!archive && <Button size="sm" variant="outline" onClick={() => navigate.toPluginPanel("catalog", { subPath: `audits/${taskKey}` })}>{t.audit.openJournal}</Button>}
        {taskKey && <Button size="sm" variant="outline" onClick={() => setEditing(v => !v)} aria-expanded={editing}>{t.audit.add}</Button>}
      </div>
    </header>
    {archive && <label className="block text-sm">{t.audit.search}<input className="mt-1 w-full rounded-md border bg-background p-2" value={query} onChange={e => { setQuery(e.target.value); setOffset(0); }} maxLength={300} /></label>}
    {error && <p role="alert" className="text-sm text-destructive">{serverText(t, error)}</p>}
    {editing && <form className="rounded-md border p-3" onSubmit={e => { e.preventDefault(); void save(); }}><fieldset disabled={pending} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm">{t.audit.outcome}<select className="mt-1 w-full rounded-md border bg-background p-2" value={form.outcome} onChange={e => edit(f => ({ ...f, outcome: e.target.value as AuditRecord["outcome"] }))}>{Object.entries(t.audit.outcomes).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
        <label className="text-sm">{t.audit.decision}<select className="mt-1 w-full rounded-md border bg-background p-2" value={form.decision} onChange={e => edit(f => ({ ...f, decision: e.target.value as AuditRecord["decision"] }))}>{Object.entries(t.audit.decisions).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      </div>
      {([ ["summary", 2000], ["checks", 4000], ["changes", 4000], ["remaining", 4000], ["evidence", 16000] ] as const).map(([key, maxLength]) => <label className="block text-sm" key={key}>{t.audit.fields[key]}<textarea className="mt-1 min-h-20 w-full rounded-md border bg-background p-2" value={form[key]} required={key === "summary" || key === "checks"} maxLength={maxLength} onChange={e => edit(f => ({ ...f, [key]: e.target.value }))} /></label>)}
      <p className="text-xs text-muted-foreground">{t.audit.appendOnly}</p>
      <Button type="submit" size="sm" disabled={pending}>{pending ? t.audit.saving : t.audit.save}</Button>
    </fieldset></form>}
    {data && !data.total && <p className="text-sm text-muted-foreground">{t.audit.empty}</p>}
    {data?.records.map(record => <AuditCard key={record.id} record={record} taskTitle={taskTitle?.(record.key)} presentInCatalog={record.presentInCatalog} onSelect={!taskKey ? () => navigate.toPluginPanel("catalog", { subPath: `audits/${record.key}` }) : undefined} />)}
    {data && data.total > pageSize && <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={!offset} onClick={() => setOffset(v => Math.max(0, v - pageSize))}>{t.audit.previous}</Button>
      <span className="text-xs">{t.audit.range(offset + 1, Math.min(offset + pageSize, data.total), data.total)}</span>
      <Button size="sm" variant="outline" disabled={offset + pageSize >= data.total} onClick={() => setOffset(v => v + pageSize)}>{t.audit.next}</Button>
    </div>}
  </section>;
}

export function AuditPage({ taskKey, taskTitle }: { taskKey?: string; taskTitle?: (key: string) => string | undefined }) {
  const t = useCopy();
  const language = useUiLanguage();
  const navigate = useBbNavigate();
  return <main lang={language} className="mx-auto max-w-5xl space-y-4 p-4 h-full overflow-y-auto">
    <header className="flex flex-wrap justify-between gap-2"><h1 className="text-xl font-semibold">{t.audit.title}</h1><Button size="sm" variant="outline" onClick={() => navigate.toPluginPanel("catalog")}>{t.audit.toCatalog}</Button></header>
    <p className="text-sm text-muted-foreground">{t.audit.intro}</p>
    <AuditPanel key={taskKey ?? "all"} taskKey={taskKey} taskTitle={taskTitle} archive />
  </main>;
}
