import { useEffect, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { definitionSchema } from "./src/discovery";
import type { catalogRpcContract } from "./src/catalog";
import { Button } from "./components/ui/button";
import { serverText } from "./lib/server-text";
import { useCopy } from "./use-copy";

export function AutomationDefinition({ taskKey, schedulerHost }: { taskKey: string; schedulerHost: string }) {
  const t = useCopy();
  const rpc = useRpc<typeof catalogRpcContract>();
  const navigate = useBbNavigate();
  const [value, setValue] = useState<z.infer<typeof definitionSchema> | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => {
    let cancelled = false; setValue(null); setError(false);
    rpc.call("catalog_definition", { key: taskKey }).then(v => { if (!cancelled) setValue(v); }, () => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [rpc, taskKey, revision]);
  const link = `${window.location.origin}/plugins/automation-catalog/catalog/${encodeURIComponent(taskKey)}`;
  async function copy() {
    try { await navigator.clipboard.writeText(link); setCopied(true); setCopyFailed(false); }
    catch { setCopyFailed(true); }
  }
  return <section className="rounded-md border p-3 space-y-2" aria-label={t.definition.title}>
    <h3 className="text-sm font-medium">{t.definition.title}</h3>
    <p className="text-sm">{t.definition.schedulerHost(schedulerHost)}</p>
    {error ? <p role="alert" className="text-sm">{t.definition.failed} <button className="underline" onClick={() => setRevision(n => n + 1)}>{t.retry}</button></p> : !value ? <p role="status">{t.definition.loading}</p> : <>
      <p className="text-sm">{serverText(t, value.note)}</p>
      {value.targetThreadId && <p className="text-sm">{t.definition.recipient} <button className="underline" onClick={() => navigate.toThread(value.targetThreadId!)}>{value.targetTitle || t.definition.openTarget}</button>{value.targetHost ? t.definition.agentHost(value.targetHost) : t.definition.agentHostUnknown}</p>}
      {value.kind === "agent" && !value.targetThreadId && <p className="text-sm">{t.definition.newThreads}</p>}
      {value.prompt && <details><summary className="cursor-pointer text-sm">{t.definition.prompt}</summary><pre className="mt-2 whitespace-pre-wrap break-words text-xs max-h-72 overflow-y-auto">{value.prompt}</pre></details>}
      <a href={value.nativeUrl} className="text-sm underline">{t.definition.openSchedule}</a>
    </>}
    <div><Button variant="outline" size="sm" onClick={() => void copy()}>{copied ? t.definition.copied : t.definition.copy}</Button></div>
    {copyFailed && <p className="text-xs">{t.definition.copyFailed} <a className="underline break-all" href={link}>{link}</a></p>}
  </section>;
}
