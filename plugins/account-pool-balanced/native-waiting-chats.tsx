import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "./ui/components/ui/button";
import { admissionText } from "./native-account-view";
import { moveErrorText } from "./native-thread-move";
import type { NativeMoveThreadInput } from "./src/native-accounts.js";
import type { NativeAccountChat, NativeAccountChats } from "./src/native-chats-wire.js";
import { useCopy } from "./use-copy";

export interface NativeChatsAccess {
  load: (accountId: string) => Promise<NativeAccountChats | null>;
  move: (input: NativeMoveThreadInput) => Promise<unknown>;
}
type Choice = NativeAccountChat["choices"][number];
const choiceFor = (chat: NativeAccountChat, accountId: string | null) => chat.choices.find(choice => choice.accountId === accountId);

/** The chats that stay with an account that is closed to them. They lose nothing by waiting; only the owner moves them.
 * `changed` is any text that differs when the account may serve other chats than before. */
export function NativeWaitingChats({ accountId, changed, access }: { accountId: string; changed: string; access: NativeChatsAccess }) {
  const t = useCopy(), w = t.nativeWaitingChats, tm = t.nativeThreadMove;
  const [chats, setChats] = useState<NativeAccountChat[] | "failed" | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  /** What the owner is asked to confirm: one chat or all that can go. */
  const [asked, setAsked] = useState<string[] | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [errors, setErrors] = useState<ReadonlyMap<string, unknown>>(new Map());
  // The page renders again on every status refresh; a new callback must not read the list again.
  const current = useRef(access);
  current.current = access;
  const loadId = useRef(0);
  const load = useCallback(async () => {
    const id = ++loadId.current;
    const next = await current.current.load(accountId).then(answer => answer?.chats.filter(chat => chat.closed) ?? [], () => "failed" as const);
    if (loadId.current === id) setChats(next);
  }, [accountId]);
  useEffect(() => { void load(); return () => { loadId.current++; }; }, [load, changed]);
  const confirmation = useRef<HTMLDivElement>(null);
  // On a phone the confirmation opens below the visible part of the page.
  useEffect(() => { if (asked) confirmation.current?.scrollIntoView?.({ block: "nearest" }); }, [asked]);

  if (chats === null) return null;
  if (chats === "failed") return <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive-text">
    {w.failed}<Button size="sm" variant="outline" onClick={() => void load()}>{t.common.retry}</Button>
  </p>;
  if (!chats.length) return null;

  const targets = [...new Map(chats.flatMap(chat => chat.choices).map((choice): [string, Choice] => [choice.accountId, choice])).values()];
  const target = targets.find(choice => choice.accountId === chosen) ?? targets.find(choice => choice.admission.state === "open") ?? targets[0];
  const movable = chats.filter(chat => target && choiceFor(chat, target.accountId)?.blocked === undefined && choiceFor(chat, target.accountId));
  const selected = asked === null || !target ? [] : movable.filter(chat => asked.includes(chat.id));
  const moving = progress !== null;
  const name = (choice: Choice) => choice.label ?? t.common.googleAccount;
  const move = async () => {
    const failed = new Map<string, unknown>();
    // One after another: each move may stop a process and start the message that waits.
    for (const [index, chat] of selected.entries()) {
      setProgress({ done: index, total: selected.length });
      try { await current.current.move({ threadId: chat.id, accountId: target!.accountId, expectedAccountId: accountId, historyLoss: "accepted" }); }
      catch (cause) { failed.set(chat.id, cause); }
    }
    setErrors(failed);
    setAsked(null);
    await load();
    setProgress(null);
  };
  /** Why this chat stays when the others go. */
  const obstacle = (chat: NativeAccountChat) => {
    if (errors.has(chat.id)) return moveErrorText(errors.get(chat.id), tm);
    if (!target) return null;
    const choice = choiceFor(chat, target.accountId);
    return choice?.blocked ? tm.blocked[choice.blocked] : choice ? null : tm.errors.executorDenied;
  };
  return <section aria-label={w.sectionAria} className="min-w-0 space-y-3 rounded-md border border-warning/40 p-3 text-sm">
    <p role="status"><strong>{w.count(chats.length)}</strong> {w.help}</p>
    {target ? <label className="pool-settings-field min-w-0"><span>{w.target}</span>
      <select className="pool-settings-control pool-settings-wide min-w-0 max-w-full" value={target.accountId} disabled={moving} onChange={event => { setChosen(event.target.value); setAsked(null); setErrors(new Map()); }}>
        {targets.map(choice => <option key={choice.accountId} value={choice.accountId}>{name(choice)} · {admissionText(choice.admission, undefined, t)}</option>)}
      </select>
    </label> : <p className="text-muted-foreground">{w.noTarget}</p>}
    <ul className="max-h-[50dvh] space-y-2 overflow-y-auto">
      {chats.map(chat => {
        const reason = obstacle(chat), title = chat.title ?? t.nativePriorityThreads.untitled;
        return <li key={chat.id} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
          <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
            <p>{title}</p>
            <p className="text-muted-foreground">{[chat.project, w.state[chat.state], chat.queued ? w.queued(chat.queued) : null].filter(Boolean).join(" · ")}</p>
            {reason && <p role={errors.has(chat.id) ? "alert" : undefined} className={errors.has(chat.id) ? "text-destructive-text" : "text-warning-text"}>{reason}</p>}
          </div>
          {target && <Button size="sm" variant="outline" aria-label={w.moveOneAria(title)} disabled={moving || !movable.includes(chat)} onClick={() => setAsked([chat.id])}>{w.moveOne}</Button>}
        </li>;
      })}
    </ul>
    {target && selected.length > 0 ? <div ref={confirmation} role="group" aria-label={tm.confirmAria} className="space-y-2 rounded-md border border-warning/40 p-3">
      <p>{w.confirm(selected.length, name(target))}</p>
      <p>{selected.every(chat => choiceFor(chat, target.accountId)?.keepsHistory) ? tm.keepsHistory : tm.losesHistory}</p>
      <p className="text-muted-foreground">{w.after}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={moving} onClick={() => void move()}>{progress ? w.progress(progress.done + 1, progress.total) : w.confirmButton(selected.length)}</Button>
        <Button size="sm" variant="outline" disabled={moving} onClick={() => setAsked(null)}>{t.common.cancel}</Button>
      </div>
    </div> : movable.length > 1 && <Button size="sm" variant="outline" onClick={() => setAsked(movable.map(chat => chat.id))}>{w.moveAll(movable.length)}</Button>}
  </section>;
}
