import { useState } from "react";
import { Button } from "./ui/components/ui/button";
import { DialogFrame } from "./dialog-frame";
import { ChatList, ChatTargetField, refusedTurns, useChatMoves, type NativeChatsAccess } from "./native-waiting-chats";
import { autoMoveText } from "./native-account-view";
import { RepeatField } from "./native-thread-move";
import type { NativeAccountChat } from "./src/native-chats-wire.js";
import { useCopy } from "./use-copy";

/** What happens to the chats of an account that is being switched off. The owner decides: they wait here, or go on elsewhere without their memory. */
export function NativeDisableAccount({ name, accountId, chats, enabled, busy, error, move, disable, retry, close }: {
  name: string;
  accountId: string;
  /** Null: BB did not say which chats there are. */
  chats: NativeAccountChat[] | null;
  enabled: boolean;
  busy: boolean;
  error: string | null;
  move: NativeChatsAccess["move"];
  /** Switches the account off, then does the rest. Neither is done when the first is refused. */
  disable: (then?: () => Promise<void>) => Promise<void>;
  retry: () => void;
  close: () => void;
}) {
  const t = useCopy(), w = t.nativeDisable, tm = t.nativeThreadMove;
  const moves = useChatMoves(accountId, chats ?? [], move);
  /** What is left after a refused move. The account is off by then. */
  const [left, setLeft] = useState<NativeAccountChat[] | null>(null);
  /** How many chats have moved with the switch, and where. */
  const [done, setDone] = useState<string | null>(null);
  const { target, movable, progress } = moves;
  // Pooler moves these chats itself with their next message, so there is nothing to choose here.
  const auto = chats?.some(chat => chat.autoMove) ?? false;
  const goes = new Map<string, number>();
  for (const chat of chats ?? []) if (chat.autoMove?.to) {
    const label = chat.autoMove.to.label ?? t.common.googleAccount;
    goes.set(label, (goes.get(label) ?? 0) + 1);
  }
  const waits = chats?.filter(chat => !chat.autoMove?.to) ?? [];
  const alone = () => disable(async () => close());
  const withChats = () => disable(async () => {
    const list = movable;
    if (await moves.run(list, async () => undefined) === 0) setDone(w.done(list.length, target!.label ?? t.common.googleAccount));
    else setLeft(chats);
  });
  if (done) return <DialogFrame title={name} footer={<Button onClick={close}>{t.common.close}</Button>}>
    <p role="status" className="text-sm">{done}</p>
  </DialogFrame>;
  if (left) return <DialogFrame title={name} footer={<Button onClick={close}>{t.common.close}</Button>}>
    <p role="alert" className="text-sm">{w.partly(moves.errors.size)}</p>
    <div className="text-sm"><ChatList chats={left.filter(chat => moves.errors.has(chat.id))} moves={moves} /></div>
  </DialogFrame>;
  return <DialogFrame title={w.title(name)} footer={<div className="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
    <Button variant="outline" disabled={busy} onClick={close}>{t.common.cancel}</Button>
    <Button variant={movable.length && !auto ? "outline" : undefined} disabled={busy || !enabled} onClick={() => void alone()}>{auto ? t.account.disable : w.only}</Button>
    {movable.length > 0 && !auto && <Button disabled={busy || !enabled} onClick={() => void withChats()}>
      {progress ? t.nativeWaitingChats.progress(progress.done + 1, progress.total) : w.withChats}</Button>}
  </div>}>
    {error === null ? null : <p role="alert" className="text-sm text-destructive-text">{error}</p>}
    {chats === null ? <p role="alert" className="flex flex-wrap items-center gap-2 text-sm">
      {w.unknown}<Button size="sm" variant="outline" disabled={busy} onClick={retry}>{t.common.retry}</Button>
    </p> : auto ? <div className="min-w-0 space-y-3 text-sm">
      <p><strong>{w.count(chats.length)}</strong></p>
      {[...goes].map(([label, count]) => <p key={label}>{w.auto(count, label)}</p>)}
      {goes.size > 0 && <p className="text-muted-foreground">{tm.losesHistory}</p>}
      {waits.length > 0 && <>
        <p className="text-warning-text">{w.wait(waits.length)}</p>
        <ul className="space-y-2">{waits.map(chat => <li key={chat.id} className="border-t pt-2 [overflow-wrap:anywhere]">
          <p>{chat.title ?? t.nativePriorityThreads.untitled}</p>
          {chat.autoMove && <p className="text-muted-foreground">{autoMoveText(chat.autoMove, t)}</p>}
        </li>)}</ul>
      </>}
    </div> : <div className="min-w-0 space-y-3 text-sm">
      <p><strong>{w.count(chats.length)}</strong> {w.stay}</p>
      {/* Above the list: what a move costs must be seen however many chats there are. */}
      <section aria-label={w.moveAria} className="space-y-2 rounded-md border border-warning/40 p-3">
        <ChatTargetField moves={moves} disabled={busy} />
        {target && movable.length > 0 && <>
          <p>{moves.keepsHistory(movable) ? tm.keepsHistory : tm.losesHistory}</p>
          {movable.some(chat => chat.state === "running") && <p className="text-muted-foreground">{t.nativeWaitingChats.after}</p>}
          <RepeatField asks={refusedTurns(movable) > 0} checked={moves.repeat} disabled={busy} onChange={moves.setRepeat} />
        </>}
      </section>
      <ChatList chats={chats} moves={moves} />
    </div>}
  </DialogFrame>;
}
