import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "./ui/components/ui/button";
import { StaleNote, useKeptData } from "./kept-data";
import { admissionText, autoMoveText } from "./native-account-view";
import { moveErrorText, RepeatField } from "./native-thread-move";
import type { NativeMoveThreadInput } from "./src/native-accounts.js";
import type { NativeAccountChat, NativeAccountChats } from "./src/native-chats-wire.js";
import { cn } from "./ui/lib/utils";
import { useCopy } from "./use-copy";

export interface NativeChatsAccess {
  load: (accountId: string) => Promise<NativeAccountChats | null>;
  move: (input: NativeMoveThreadInput) => Promise<unknown>;
  /** Chats have been moved from the card. */
  moved?: () => void;
}
type Choice = NativeAccountChat["choices"][number];
const choiceFor = (chat: NativeAccountChat, accountId: string | null) => chat.choices.find(choice => choice.accountId === accountId);

const NOTHING: ReadonlyMap<string, unknown> = new Map();

/** Where chats of one account can go together, and what keeps some of them. */
export function useChatMoves(accountId: string, chats: readonly NativeAccountChat[], move: NativeChatsAccess["move"]) {
  const t = useCopy(), tm = t.nativeThreadMove;
  const [chosen, setChosen] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [errors, setErrors] = useState(NOTHING);
  const [repeat, setRepeat] = useState(true);
  const targets = [...new Map(chats.flatMap(chat => chat.choices).map((choice): [string, Choice] => [choice.accountId, choice])).values()];
  const target = targets.find(choice => choice.accountId === chosen) ?? targets.find(choice => choice.admission.state === "open") ?? targets[0];
  const at = (chat: NativeAccountChat) => target && choiceFor(chat, target.accountId);
  return {
    targets, target, progress, errors, repeat, setRepeat,
    choose: (id: string) => { setChosen(id); setErrors(NOTHING); },
    movable: chats.filter(chat => at(chat) && at(chat)!.blocked === undefined),
    keepsHistory: (list: readonly NativeAccountChat[]) => list.every(chat => at(chat)?.keepsHistory),
    /** Why this chat stays when the others go. */
    obstacle: (chat: NativeAccountChat) => {
      if (errors.has(chat.id)) return moveErrorText(errors.get(chat.id), tm);
      if (!target) return null;
      const choice = at(chat);
      return choice?.blocked ? tm.blocked[choice.blocked] : choice ? null : tm.errors.executorDenied;
    },
    /** One after another: each move may stop a process and start the message that waits. Answers how many stayed. */
    run: async (list: readonly NativeAccountChat[], settled?: () => Promise<void>) => {
      const failed = new Map<string, unknown>();
      const without = !repeat && refusedTurns(list) > 0 ? { repeatFailedTurn: false } : {};
      for (const [index, chat] of list.entries()) {
        setProgress({ done: index, total: list.length });
        try { await move({ threadId: chat.id, accountId: target!.accountId, expectedAccountId: accountId, historyLoss: "accepted", ...without }); }
        catch (cause) { failed.set(chat.id, cause); }
      }
      setErrors(failed);
      await settled?.();
      setProgress(null);
      return failed.size;
    },
  };
}
export const refusedTurns = (list: readonly NativeAccountChat[]) => list.filter(chat => chat.refusedTurn).length;
export type ChatMoves = ReturnType<typeof useChatMoves>;

export function ChatTargetField({ moves, disabled, onChoose }: { moves: ChatMoves; disabled: boolean; onChoose?: () => void }) {
  const t = useCopy(), w = t.nativeWaitingChats;
  return moves.target ? <label className="pool-settings-field min-w-0"><span>{w.target}</span>
    <select className="pool-settings-control pool-settings-wide min-w-0 max-w-full" value={moves.target.accountId} disabled={disabled}
      onChange={event => { moves.choose(event.target.value); onChoose?.(); }}>
      {moves.targets.map(choice => <option key={choice.accountId} value={choice.accountId}>{choice.label ?? t.common.googleAccount} · {admissionText(choice.admission, undefined, t)}</option>)}
    </select>
  </label> : <p className="text-muted-foreground">{w.noTarget}</p>;
}

export function ChatList({ chats, moves, className, action, below }: { chats: readonly NativeAccountChat[]; moves: ChatMoves; className?: string;
  action?: (chat: NativeAccountChat, title: string) => ReactNode;
  /** Under one chat, over the whole width. */
  below?: (chat: NativeAccountChat) => ReactNode }) {
  const t = useCopy(), w = t.nativeWaitingChats;
  return <ul className={cn("space-y-2", className)}>
    {chats.map(chat => {
      const reason = moves.obstacle(chat), refused = moves.errors.has(chat.id), title = chat.title ?? t.nativePriorityThreads.untitled;
      const { to, blocked } = chat.autoMove ?? {}, stays = blocked !== undefined && blocked !== "unconfirmed";
      return <li key={chat.id} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
        <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
          <p>{title}</p>
          <p className="text-muted-foreground">{[chat.project, chat.refusedTurn ? w.refused : w.state[chat.state], chat.queued ? w.queued(chat.queued) : null, to ? w.goesTo(to.label ?? t.common.googleAccount) : null].filter(Boolean).join(" · ")}</p>
          {stays && <p className="text-warning-text">{autoMoveText(chat.autoMove!, t)}</p>}
          {reason && !(stays && !refused && (blocked === "launcher" || !moves.targets.length)) && <p role={refused ? "alert" : undefined} className={refused ? "text-destructive-text" : "text-warning-text"}>{reason}</p>}
        </div>
        {action?.(chat, title)}
        {below?.(chat)}
      </li>;
    })}
  </ul>;
}

/** The chats that stay with an account that is closed to them. They lose nothing by waiting; only the owner moves them.
 * `changed` is any text that differs when the account may serve other chats than before. */
export function NativeWaitingChats({ accountId, changed, access }: { accountId: string; changed: string; access: NativeChatsAccess }) {
  const t = useCopy(), w = t.nativeWaitingChats, tm = t.nativeThreadMove;
  /** What the owner is asked to confirm: one chat or all that can go. */
  const [asked, setAsked] = useState<string[] | null>(null);
  /** What the last move came to. It outlives the list. */
  const [note, setNote] = useState<string | null>(null);
  const { data: chats, error, staleSince, refresh } = useKeptData(async () => (await access.load(accountId))?.chats.filter(chat => chat.closed) ?? [],
    { key: accountId, poll: false, again: changed });
  const confirmation = useRef<HTMLDivElement>(null);
  // On a phone the confirmation opens below the visible part of the page.
  useEffect(() => { if (asked) confirmation.current?.scrollIntoView?.({ block: "nearest" }); }, [asked]);
  const moves = useChatMoves(accountId, chats ?? [], access.move);

  if (error !== null) return <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive-text">
    {w.failed}<Button size="sm" variant="outline" onClick={() => void refresh()}>{t.common.retry}</Button>
  </p>;
  const noteLine = note && <p role="status" className="rounded-md border p-3 text-sm font-medium">{note}</p>;
  if (chats === null || !chats.length) return noteLine;

  const { target, movable, progress } = moves, moving = progress !== null;
  const selected = asked === null || !target ? [] : movable.filter(chat => asked.includes(chat.id));
  const waiting = chats.filter(chat => !chat.autoMove?.to).length, leaving = chats.length - waiting;
  const ask = (ids: string[]) => { setNote(null); moves.setRepeat(true); setAsked(ids); };
  const move = async () => {
    const all = selected.length, account = target!.label ?? t.common.googleAccount;
    const stayed = await moves.run(selected, async () => { setAsked(null); access.moved?.(); await refresh(); });
    if (stayed < all) setNote(w.moved(all - stayed, account));
  };
  const single = selected.length === 1 && chats.length > 1 ? selected[0]!.id : null;
  const question = target && selected.length > 0 && <div ref={confirmation} role="group" aria-label={tm.confirmAria} className="w-full space-y-2 rounded-md bg-muted/40 p-3">
    <p>{single ? w.confirmOne(target.label ?? t.common.googleAccount) : w.confirm(selected.length, target.label ?? t.common.googleAccount)}</p>
    <p>{moves.keepsHistory(selected) ? tm.keepsHistory : tm.losesHistory}</p>
    {selected.some(chat => chat.state === "running") && <p className="text-muted-foreground">{w.after}</p>}
    <RepeatField asks={refusedTurns(selected) > 0} checked={moves.repeat} disabled={moving} onChange={moves.setRepeat} />
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={moving} onClick={() => void move()}>{progress ? w.progress(progress.done + 1, progress.total) : w.confirmButton(selected.length)}</Button>
      <Button size="sm" variant="outline" disabled={moving} onClick={() => setAsked(null)}>{t.common.cancel}</Button>
    </div>
  </div>;
  return <section aria-label={w.sectionAria} className={cn("min-w-0 space-y-3 rounded-md border p-3 text-sm", waiting > 0 && "border-warning/40")}>
    <StaleNote since={staleSince} />
    {noteLine}
    {waiting > 0 && <p role="status"><strong>{w.count(waiting)}</strong> {w.help}</p>}
    {leaving > 0 && <p role="status">{w.auto(leaving)}</p>}
    <ChatTargetField moves={moves} disabled={moving} onChoose={() => setAsked(null)} />
    <ChatList chats={chats} moves={moves} below={chat => chat.id === single && question} action={(chat, title) => target &&
      <Button size="sm" variant="outline" aria-label={w.moveOneAria(title)} disabled={moving || !movable.includes(chat)} onClick={() => ask([chat.id])}>{w.moveOne}</Button>} />
    {single === null && question}
    {selected.length === 0 && movable.length > 1 && <Button size="sm" variant="outline" onClick={() => ask(movable.map(chat => chat.id))}>{w.moveAll(movable.length)}</Button>}
  </section>;
}
