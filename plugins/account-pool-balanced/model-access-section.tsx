import { useState } from "react";
import { Button } from "./ui/components/ui/button";
import { MODEL_ID, type PoolProvider } from "./src/contracts.js";
import { MODEL_GRANT_HOURS, type ModelAccessView, type ModelGrantHours, type ModelGrantInput, type ModelPair, type OpenModelsInput } from "./src/model-access-wire.js";
import { useCopy } from "./use-copy";

export interface ModelAccessActions {
  setOpen: (input: OpenModelsInput) => Promise<void>;
  grant: (input: ModelGrantInput) => Promise<void>;
  revoke: (pair: ModelPair) => Promise<void>;
}

/** Shown before "Show all". */
const SHORT_LIST = 5;
const pairOf = ({ provider, model, threadId, client, projectId }: ModelPair): ModelPair => ({ provider, model, threadId, client, projectId });
const keyOf = (pair: ModelPair) => JSON.stringify([pair.model, pair.threadId, pair.client, pair.projectId]);

/** The models of one provider that need no approval, and what the owner opens beyond them. */
export function ModelAccessSection({ provider, title, view, actions, errorText, exactTime, relative }: {
  provider: PoolProvider; title: string; view: ModelAccessView; actions: ModelAccessActions;
  errorText: (error: unknown) => string; exactTime: (at: number) => string; relative: (at: number) => string;
}) {
  const copy = useCopy(), t = copy.modelAccess;
  const open = view.providers.find(row => row.provider === provider)?.models ?? [];
  const grants = view.grants.filter(row => row.provider === provider), refusals = view.refusals.filter(row => row.provider === provider);
  /** The text being edited and the list it began with: a save must not overwrite a change made elsewhere. */
  const [draft, setDraft] = useState<{ text: string; expected: string[] } | null>(null);
  const [hours, setHours] = useState<ModelGrantHours>(1);
  const [all, setAll] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = async (action: () => Promise<void>) => {
    setPending(true); setError(null);
    try { await action(); return true; }
    catch (cause) { setError(cause); return false; }
    finally { setPending(false); }
  };
  const listed = draft === null ? [] : draft.text.split(/[\s,]+/u).filter(Boolean);
  const wrong = listed.find(model => !MODEL_ID.test(model));
  const save = async () => { if (await run(() => actions.setOpen({ provider, models: listed, expected: draft!.expected }))) setDraft(null); };
  const who = ({ threadId, client, projectId }: ModelPair) => threadId !== null ? view.titles[threadId] ?? threadId
    : [t.key((client ?? "").replace(/^external_/u, "")), projectId && (view.titles[projectId] ?? projectId)].filter(Boolean).join(" · ");

  return <section aria-label={`${t.title}: ${title}`} className="min-w-0 space-y-3 border-t border-border py-3 text-sm">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 flex-1 basis-48">
        <h3 className="font-medium text-foreground">{t.title}</h3>
        {draft === null && <p className="text-muted-foreground [overflow-wrap:anywhere]">{open.length ? open.join(", ") : t.all}</p>}
      </div>
      {draft === null && <Button size="sm" variant="outline" aria-label={t.changeAria(title)} onClick={() => { setError(null); setDraft({ text: open.join(", "), expected: open }); }}>{t.change}</Button>}
    </div>
    {draft !== null && <form className="space-y-2" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label className="pool-settings-field"><span>{t.label}</span>
        <input className="pool-settings-control" value={draft.text} disabled={pending} spellCheck={false} autoCapitalize="none" autoComplete="off" autoFocus
          onChange={event => setDraft({ ...draft, text: event.target.value })} /></label>
      <p className="pool-settings-help">{t.help}</p>
      {wrong !== undefined && <p role="alert" className="pool-settings-error [overflow-wrap:anywhere]">{t.invalid(wrong)}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="submit" disabled={pending || wrong !== undefined || listed.length > 64}>{pending ? copy.common.saving : copy.common.save}</Button>
        <Button size="sm" type="button" variant="outline" disabled={pending} onClick={() => { setDraft(null); setError(null); }}>{copy.common.cancel}</Button>
      </div>
    </form>}
    {error !== null && <p role="alert" className="text-destructive-text [overflow-wrap:anywhere]">{errorText(error)}</p>}
    {grants.length > 0 && <div>
      <h4 className="text-muted-foreground">{t.opened}</h4>
      <ul aria-label={t.opened}>{grants.map(grant => <li key={keyOf(grant)} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
        <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
          <p>{grant.model}</p>
          <p className="text-muted-foreground">{who(grant)} · {t.until(exactTime(grant.expiresAt))}</p>
        </div>
        <Button size="sm" variant="outline" disabled={pending} aria-label={t.closeAria(grant.model, who(grant))} onClick={() => void run(() => actions.revoke(pairOf(grant)))}>{t.close}</Button>
      </li>)}</ul>
    </div>}
    {refusals.length > 0 && <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-muted-foreground">{t.refused}</h4>
        <label className="flex items-center gap-2 text-muted-foreground">{t.term}
          <select className="h-8 rounded-md border border-input bg-background px-2 text-foreground" value={hours} disabled={pending} onChange={event => setHours(Number(event.target.value) as ModelGrantHours)}>
            {MODEL_GRANT_HOURS.map(value => <option key={value} value={value}>{copy.time.hours(value)}</option>)}
          </select></label>
      </div>
      <ul aria-label={t.refused}>{(all ? refusals : refusals.slice(0, SHORT_LIST)).map(refusal => <li key={keyOf(refusal)} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
        <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
          <p>{refusal.model}</p>
          <p className="text-muted-foreground">{[who(refusal), relative(refusal.lastAt), refusal.count > 1 ? t.times(refusal.count) : null].filter(Boolean).join(" · ")}</p>
        </div>
        <Button size="sm" variant="outline" disabled={pending} aria-label={t.allowAria(refusal.model, who(refusal))} onClick={() => void run(() => actions.grant({ ...pairOf(refusal), hours }))}>{refusal.threadId === null ? t.allowKey : t.allow}</Button>
      </li>)}</ul>
      {!all && refusals.length > SHORT_LIST && <Button size="sm" variant="ghost" onClick={() => setAll(true)}>{t.showAll(refusals.length)}</Button>}
    </div>}
  </section>;
}
