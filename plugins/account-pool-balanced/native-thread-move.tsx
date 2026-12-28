import { useEffect, useId, useRef, useState } from "react";
import {Button} from './ui/components/ui/button';
import type { NativeAutoMove, NativeMoveBlock, NativeMoveThreadInput, NativeThreadAccount, NativeThreadChoices } from "./src/native-accounts.js";
import { admissionText, autoMoveText } from "./native-account-view";
import type { Copy } from "./copy";
import { cn } from "./ui/lib/utils";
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
export function RepeatField({ asks, checked, disabled, onChange }: { asks: boolean; checked: boolean; disabled: boolean; onChange: (repeat: boolean) => void }) {
  const tm = useCopy().nativeThreadMove, id = useId();
  return !asks ? null : <div>
    <label className="pool-settings-toggle flex min-h-11 items-center gap-2"><input type="checkbox" className="h-4 w-4 shrink-0" aria-describedby={id} checked={checked} disabled={disabled}
      onChange={event => onChange(event.target.checked)} />{tm.repeat}</label>
    <p id={id} className="text-muted-foreground">{tm.repeatHelp}</p>
  </div>;
}

/** The history stays with the old account, whoever moves the chat. While that account serves the chat, a move takes
 * two steps. When it does not, the chat stands still, so the move is the one thing this window offers. */
export function NativeThreadMove({ threadId, phase, autoMove, choices: { currentAccountId, closed, accounts, refusedTurn }, move, moved }: {
  threadId: string;
  phase: NativeThreadAccount["phase"];
  /** What Pooler does with the next message of this chat by itself. */
  autoMove?: NativeAutoMove | undefined;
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
  /** What the last move of this window came to. */
  const [done, setDone] = useState<string | null>(null);
  const confirmation = useRef<HTMLDivElement>(null), note = useRef<HTMLParagraphElement>(null);
  // On a phone the confirmation opens below the visible part of the window.
  useEffect(() => { if (targetId !== null) confirmation.current?.scrollIntoView?.({ block: "nearest" }); }, [targetId]);
  // The button was at the bottom, the outcome stands at the top.
  useEffect(() => { if (done !== null) note.current?.scrollIntoView?.({ block: "center" }); }, [done]);
  const doneNote = done && <p ref={note} role="status" className="rounded-md border p-3 font-medium">{done}</p>;
  const others = accounts.filter(account => account.accountId !== currentAccountId);
  if (currentAccountId === null || others.length === 0 && !closed && !autoMove) return doneNote ? <section aria-label={tm.sectionAria} className="min-w-0 space-y-2 text-sm">{doneNote}</section> : null;
  const free = others.filter(account => !account.blocked);
  const target = free.find(account => account.accountId === targetId)
    ?? (closed ? free.find(account => account.admission.state === "open") ?? free[0] : undefined);
  const reasons = [...new Set(others.flatMap(account => account.blocked ?? []))];
  const nameOf = (account: NativeThreadChoices["accounts"][number]) => account.label ?? t.common.googleAccount;
  const confirm = async (accountId: string) => {
    setPending(true); setError(null); setDone(null);
    try {
      const result = await move({ threadId, accountId, expectedAccountId: currentAccountId, historyLoss: "accepted",
        ...(refusedTurn && !repeat ? { repeatFailedTurn: false } : {}) });
      setTargetId(null);
      setDone([phase === "active" ? tm.doneActive : tm.done, ...(refusedTurn && repeat ? [tm.doneRepeat] : [])].join(" "));
      moved(result);
    } catch (cause) { setError({ cause }); }
    finally { setPending(false); }
  };
  const whenText = phase === "active" ? t.nativeWaitingChats.after : phase === "queued" ? tm.queued : null;
  /** The chat goes by itself: that is the news of this window, and a move by hand comes after it. */
  const goes = !done && autoMove?.to ? autoMove.to.label ?? t.common.googleAccount : null;
  const list = closed ? others : accounts;
  return <section aria-label={tm.sectionAria} className="min-w-0 space-y-2 text-sm">
    {doneNote}
    {goes !== null && <><p className="font-medium">{t.nativeView.thread.autoWill(goes)}</p><p>{tm.losesHistory}</p></>}
    {closed && goes === null && <p className="font-medium">{others.length === 0 ? tm.closedAuto[closed] : tm.closed[closed]}</p>}
    {autoMove && !doneNote && goes === null && <p>{autoMoveText(autoMove, t)}</p>}
    {closed && others.length === 0 && !autoMove && <p>{tm.nowhere}</p>}
    {(!closed || others.length > 1) && <>
      <p>{closed ? tm.target : tm.heading}</p>
      <div className={cn("space-y-1 overflow-y-auto", closed ? "max-h-[25dvh]" : "max-h-[35dvh]")} role="group" aria-label={tm.groupAria}>
        {list.map(account => <button type="button" key={account.accountId} disabled={pending || account.blocked !== undefined} aria-pressed={account.accountId === (target?.accountId ?? currentAccountId)}
          className="min-h-11 w-full break-words rounded-md border p-3 text-left text-sm disabled:opacity-50 aria-pressed:bg-accent aria-pressed:font-medium"
          onClick={() => { setTargetId(account.accountId); setRepeat(true); setError(null); setDone(null); }}>
          {nameOf(account)} · {admissionText(account.admission, undefined, t)}{account.accountId === currentAccountId && ` · ${tm.current}`}
        </button>)}
      </div>
    </>}
    {reasons.map(reason => <p key={reason} className="text-muted-foreground">{tm.blocked[reason]}</p>)}
    {target && <div ref={confirmation} role="group" aria-label={tm.confirmAria} className={cn("space-y-2", goes === null && "rounded-md border border-warning/40 p-3 pb-0")}>
      {target.keepsHistory ? <p>{tm.keepsHistory}</p> : <>
        {goes === null && <p>{tm.losesHistory}</p>}
        {whenText && <p className="text-muted-foreground">{whenText}</p>}
      </>}
      <RepeatField asks={!!refusedTurn} checked={repeat} disabled={pending} onChange={setRepeat} />
      {/* However long the text above is, the button and what came of it stay in sight. */}
      <div className="sticky bottom-0 space-y-2 bg-background pb-3 pt-1">
        {error && <p role="alert" className="text-destructive-text">{moveErrorText(error.cause, tm)}</p>}
        {!closed && <p className="font-medium text-warning-text">{tm.notYet}</p>}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant={goes !== null ? "outline" : undefined} className="h-auto min-h-9 max-w-full whitespace-normal text-left [overflow-wrap:anywhere]" disabled={pending} onClick={() => void confirm(target.accountId)}>
            {pending ? tm.moving : closed ? tm.moveTo(nameOf(target)) : tm.moveButton}</Button>
          {!closed && <Button size="sm" variant="outline" className="h-auto min-h-9" disabled={pending} onClick={() => { setTargetId(null); setError(null); }}>{t.common.cancel}</Button>}
        </div>
      </div>
    </div>}
  </section>;
}
