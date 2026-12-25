import { useEffect, useRef, useState } from "react";
import {Button} from './ui/components/ui/button';
import type { NativeMoveBlock, NativeMoveThreadInput, NativeThreadAccount, NativeThreadChoices } from "./src/native-accounts.js";
import { admissionText, NATIVE_NAME } from "./native-account-view";

const BLOCKED: Record<NativeMoveBlock, string> = {
  launcher: "Сейчас перенести нельзя: прежний процесс чата ещё открыт, а его программа запуска не умеет останавливаться по просьбе Pooler. Следующее сообщение ушло бы на прежний аккаунт. Обновите программу запуска Antigravity на машине чата или остановите чат в BB.",
  unconfirmed: "Сейчас перенести нельзя: Pooler ещё не знает, работает ли прежний процесс чата. Обычно это проясняется за несколько секунд.",
};

function moveError(cause: unknown) {
  const text = cause instanceof Error ? cause.message : "";
  if (text.includes("native-chat-account-changed")) return "Аккаунт чата уже сменился. Закройте окно, откройте его снова и проверьте.";
  if (text.includes("native-chat-without-account")) return "Чат ещё не начат: аккаунт для него выберут правила пула.";
  if (text.includes("native-chat-launcher-outdated")) return BLOCKED.launcher;
  if (text.includes("native-chat-process-unconfirmed")) return BLOCKED.unconfirmed;
  if (text.includes("native-executor-denied")) return "Этот аккаунт выключен или закрыт для проекта чата.";
  return "Не удалось перенести чат. Повторите попытку.";
}

/** When the move takes effect. A running process first finishes its answer. */
const WHEN: Partial<Record<NativeThreadAccount["phase"], string>> = {
  active: "Идущий ответ закончится на прежнем аккаунте, затем процесс там остановится. Сообщение, отправленное раньше этого, ещё получит ответ там. До первого ответа на новом аккаунте чат можно вернуть без потерь.",
  queued: "Сообщение, которое сейчас ждёт места, не запустится: отправьте его ещё раз. До первого ответа на новом аккаунте чат можно вернуть без потерь.",
};

/** Only the owner moves a begun chat: the history stays with the old account, so it takes two steps. */
export function NativeThreadMove({ threadId, phase, choices: { currentAccountId, accounts }, move, moved }: {
  threadId: string;
  phase: NativeThreadAccount["phase"];
  choices: NativeThreadChoices;
  move: (input: NativeMoveThreadInput) => Promise<NativeThreadChoices>;
  moved: (choices: NativeThreadChoices) => void;
}) {
  const [targetId, setTargetId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
      const result = await move({ threadId, accountId, expectedAccountId: currentAccountId, historyLoss: "accepted" });
      setTargetId(null);
      moved(result);
    } catch (cause) { setError(moveError(cause)); }
    finally { setPending(false); }
  };
  return <section aria-label="Перенос чата" className="min-w-0 space-y-2 text-sm">
    <p>Перенести чат на другой аккаунт</p>
    <div className="max-h-[35dvh] space-y-1 overflow-y-auto" role="group" aria-label="Другие аккаунты">
      {others.map(account => <button type="button" key={account.accountId} disabled={pending || account.blocked !== undefined} aria-pressed={account === target}
        className="min-h-11 w-full break-words rounded-md border p-3 text-left text-sm disabled:opacity-50 aria-pressed:bg-accent aria-pressed:font-medium"
        onClick={() => { setTargetId(account.accountId); setError(null); }}>
        {account.label ?? NATIVE_NAME} · {account.role === "reserve" ? "резервный" : "основной"} · {admissionText(account.admission)}
      </button>)}
    </div>
    {reasons.map(reason => <p key={reason} className="text-muted-foreground">{BLOCKED[reason]}</p>)}
    {target && <div ref={confirmation} role="group" aria-label="Подтверждение переноса" className="space-y-2 rounded-md border border-warning/40 p-3">
      {target.keepsHistory ? <p>Чат вернётся на аккаунт, где хранится память агента. Ничего не потеряется.</p> : <>
        <p>Агент забудет переписку: она хранится на прежнем аккаунте. Сообщения в BB останутся.</p>
        <p className="text-muted-foreground">{WHEN[phase] ?? "Перенос сработает со следующего сообщения. До него чат можно вернуть без потерь."}</p>
      </>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={pending} onClick={() => void confirm(target.accountId)}>{pending ? "Переношу…" : "Перенести чат"}</Button>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => setTargetId(null)}>Отмена</Button>
      </div>
    </div>}
    {error && <p role="alert" className="text-destructive-text">{error}</p>}
  </section>;
}
