import { useEffect, useId, useRef, useState } from "react";
import {Button} from './ui/components/ui/button';
import type { NativeMoveBlock, NativeMoveThreadInput, NativeThreadAccount, NativeThreadChoices } from "./src/native-accounts.js";
import { admissionText } from "./native-account-view";
import type { Copy } from "./copy";
import { useCopy } from "./use-copy";

type MoveError = "accountChanged" | "withoutAccount" | NativeMoveBlock | "executorDenied" | "generic";
function moveErrorCode(cause: unknown): MoveError {
  const text = cause instanceof Error ? cause.message : "";
  if (text.includes("native-chat-account-changed")) return "accountChanged";
  if (text.includes("native-chat-without-account")) return "withoutAccount";
  if (text.includes("native-chat-launcher-outdated")) return "launcher";
  if (text.includes("native-chat-process-unconfirmed")) return "unconfirmed";
  if (text.includes("native-executor-denied")) return "executorDenied";
  return "generic";
}

export function moveErrorText(cause: unknown, tm: Copy["nativeThreadMove"]) {
  const error = moveErrorCode(cause);
  return error === "launcher" || error === "unconfirmed" ? tm.blocked[error] : tm.errors[error];
}

/** Asks only where a turn is waiting to be repeated: the work may have been done elsewhere by now. */
export function RepeatField({ count, of, checked, disabled, onChange }: { count: number; of: number; checked: boolean; disabled: boolean; onChange: (repeat: boolean) => void }) {
  const tm = useCopy().nativeThreadMove, id = useId();
  return count === 0 ? null : <div>
    <label className="pool-settings-toggle flex min-h-11 items-center gap-2"><input type="checkbox" className="h-4 w-4 shrink-0" aria-describedby={id} checked={checked} disabled={disabled}
      onChange={event => onChange(event.target.checked)} />{tm.repeat}</label>
    <p id={id} className="text-muted-foreground">{tm.repeatHelp(count, of === 1)}</p>
  </div>;
}

/** Only the owner moves a begun chat: the history stays with the old account, so it takes two steps. */
export function NativeThreadMove({ threadId, phase, choices: { currentAccountId, accounts, refusedTurn }, move, moved }: {
  threadId: string;
  phase: NativeThreadAccount["phase"];
  choices: NativeThreadChoices;
  move: (input: NativeMoveThreadInput) => Promise<NativeThreadChoices>;
  moved: (choices: NativeThreadChoices) => void;
}) {
  const t = useCopy();
  const tm = t.nativeThreadMove;
  const [targetId, setTargetId] = useState<string | null>(null);
  const [repeat, setRepeat] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ cause: unknown } | null>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  // On a phone the confirmation opens below the visible part of the window.
  useEffect(() => { if (targetId !== null) confirmation.current?.scrollIntoView?.({ block: "nearest" }); }, [targetId]);
  const others = accounts.filter(account => account.accountId !== currentAccountId);
  if (currentAccountId === null || others.length === 0) return null;
  const target = others.find(account => account.accountId === targetId && !account.blocked);
  const reasons = [...new Set(others.flatMap(account => account.blocked ?? []))];
  const confirm = async (accountId: string) => {
    setPending(true); setError(null);
    try {
      const result = await move({ threadId, accountId, expectedAccountId: currentAccountId, historyLoss: "accepted",
        ...(refusedTurn && !repeat ? { repeatFailedTurn: false } : {}) });
      setTargetId(null);
      moved(result);
    } catch (cause) { setError({ cause }); }
    finally { setPending(false); }
  };
  const whenText = phase === "active" ? tm.when.active : phase === "queued" ? tm.when.queued : tm.when.default;
  const errorText = error && moveErrorText(error.cause, tm);
  return <section aria-label={tm.sectionAria} className="min-w-0 space-y-2 text-sm">
    <p>{tm.heading}</p>
    <div className="max-h-[35dvh] space-y-1 overflow-y-auto" role="group" aria-label={tm.groupAria}>
      {accounts.map(account => <button type="button" key={account.accountId} disabled={pending || account.blocked !== undefined} aria-pressed={account.accountId === (target?.accountId ?? currentAccountId)}
        className="min-h-11 w-full break-words rounded-md border p-3 text-left text-sm disabled:opacity-50 aria-pressed:bg-accent aria-pressed:font-medium"
        onClick={() => { setTargetId(account.accountId); setRepeat(true); setError(null); }}>
        {account.label ?? t.common.googleAccount} · {admissionText(account.admission, undefined, t)}
      </button>)}
    </div>
    {reasons.map(reason => <p key={reason} className="text-muted-foreground">{tm.blocked[reason]}</p>)}
    {target && <div ref={confirmation} role="group" aria-label={tm.confirmAria} className="space-y-2 rounded-md border border-warning/40 p-3">
      {target.keepsHistory ? <p>{tm.keepsHistory}</p> : <>
        <p>{tm.losesHistory}</p>
        <p className="text-muted-foreground">{whenText}</p>
      </>}
      <RepeatField count={refusedTurn ? 1 : 0} of={1} checked={repeat} disabled={pending} onChange={setRepeat} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={pending} onClick={() => void confirm(target.accountId)}>{pending ? tm.moving : tm.moveButton}</Button>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => setTargetId(null)}>{t.common.cancel}</Button>
      </div>
    </div>}
    {errorText && <p role="alert" className="text-destructive-text">{errorText}</p>}
  </section>;
}
