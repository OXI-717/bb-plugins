import {
  experimental_NewThreadComposer as NewThreadComposer,
  useRpc,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";
import { Button } from "./components/ui/button";
import { ParentRecovery } from "./parent-notice";
import type { catalogRpcContract } from "./src/catalog";
import type { Copy } from "./copy";
import { serverText } from "./lib/server-text";
import { useCopy, useUiLanguage } from "./use-copy";
/** The title is for people, so it follows the interface language; the prompt is for an agent. */
export type ComposeIntent = { title: (t: Copy) => string; prompt: string; draftKey: string; taskKey?: string };
export function AutomationComposer({
  intent,
  onBack,
}: {
  intent: ComposeIntent;
  onBack: () => void;
}) {
  const t = useCopy();
  const language = useUiLanguage();
  const rpc = useRpc<typeof catalogRpcContract>();
  const navigate = useBbNavigate();
  const [error, setError] = useState<string | null>(null);
  const suggested = intent.title(t).slice(0, 200);
  const [typed, setTitle] = useState<string | null>(null);
  const title = typed ?? suggested;
  const [context, setContext] = useState<{ parentThreadId: string; parentTitle: string; projectId: string } | null>(null);
  useEffect(() => {
    let active = true;
    rpc.call("catalog_compose_context", intent.taskKey ? { taskKey: intent.taskKey } : {}).then(
      value => { if (active) setContext(value); },
      cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); },
    );
    return () => { active = false; };
  }, [rpc, intent.taskKey]);
  return (
    <main lang={language} className="mx-auto flex h-full w-full max-w-5xl flex-col gap-3 p-4">
      <div>
        <Button size="sm" variant="ghost" onClick={onBack}>
          {t.back}
        </Button>
        <h1 className="mt-3 text-lg font-semibold">{suggested}</h1>
        <label className="mt-3 block text-sm">{t.compose.name}
          <input className="mt-1 block w-full rounded border bg-background p-2" value={title} maxLength={200} onChange={event => setTitle(event.target.value)} />
        </label>
        {context && <p className="mt-2 text-sm">{t.compose.parent(context.parentTitle || t.compose.defaultParent)} <button className="underline" onClick={() => navigate.toThread(context.parentThreadId)}>{t.compose.openParent}</button></p>}
        <p className="text-xs text-muted-foreground">
          {t.compose.help}
        </p>
      </div>
      {error && (
        <>
          <p role="alert" className="text-sm text-destructive">
            {t.compose.failed} {serverText(t, error)}
          </p>
          <ParentRecovery />
        </>
      )}
      {!context && !error && <p role="status">{t.compose.checking}</p>}
      {context && <NewThreadComposer
        key={intent.draftKey}
        draftKey={intent.draftKey}
        initialPrompt={intent.prompt}
        defaultProjectId={context.projectId}
        className="min-h-0 flex-1"
        onSubmit={async (request) => {
          setError(null);
          try {
            const result = await rpc.call("catalog_compose", { request, title: title.trim(), parentThreadId: context.parentThreadId, ...(intent.taskKey ? { taskKey: intent.taskKey } : {}) });
            navigate.toThread(result.threadId);
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
            throw cause;
          }
        }}
      />}
    </main>
  );
}
