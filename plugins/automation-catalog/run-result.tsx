import { useState } from "react";
import { useRpc, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { catalogRpcContract } from "./src/catalog";
import { runLabel } from "./lib/operations";
import { serverText } from "./lib/server-text";
import { useCopy } from "./use-copy";

export function RunResult({ taskKey, runId }: { taskKey: string; runId: string }) {
  const t = useCopy();
  const rpc = useRpc<typeof catalogRpcContract>();
  const navigate = useBbNavigate();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ status: string; hasOutput: boolean; hasError: boolean; threadId: string | null; nativeUrl: string } | null>(null);
  async function load() {
    setOpen(true); setLoading(true); setError(null);
    try { setResult(await rpc.call("catalog_run_result", { key: taskKey, runId })); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setLoading(false); }
  }
  return <div>
    <button className="underline" onClick={() => open ? setOpen(false) : void load()} aria-expanded={open}>
      {open ? t.result.hide : t.result.open}
    </button>
    {open && <section aria-label={t.result.label} className="mt-2 space-y-2 rounded border p-2">
      {loading ? <p role="status">{t.result.loading}</p> : error ? <p role="alert">{serverText(t, error)} <button className="underline" onClick={() => void load()}>{t.retry}</button></p> : result && <>
        <p className="font-medium">{runLabel(t, result.status)}</p>
        <p>{result.hasOutput || result.hasError ? t.result.available : t.result.none}</p>
        {result.threadId
          ? <button className="underline" onClick={() => navigate.toThread(result.threadId!)}>{t.result.openThread}</button>
          : <><a className="underline" href={result.nativeUrl}>{t.result.openHistory}</a><p className="text-muted-foreground">{t.result.historyHelp}</p></>}
      </>}
    </section>}
  </div>;
}
