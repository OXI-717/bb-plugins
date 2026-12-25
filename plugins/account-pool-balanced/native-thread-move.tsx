import { useState } from "react";
import {Button} from './ui/components/ui/button';
import type { NativeMoveThreadInput, NativeThreadChoices } from "./src/native-accounts.js";
import { admissionText, NATIVE_NAME } from "./native-account-view";

function moveError(cause: unknown) {
  const text = cause instanceof Error ? cause.message : "";
  if (text.includes("native-chat-account-changed")) return "Аккаунт чата уже сменился. Закройте окно, откройте его снова и проверьте.";
  if (text.includes("native-chat-without-account")) return "Чат ещё не начат: аккаунт для него выберут правила пула.";
  if (text.includes("native-executor-denied")) return "Этот аккаунт выключен или закрыт для проекта чата.";
  return "Не удалось перенести чат. Повторите попытку.";
}

/** Only the owner moves a begun chat: the history stays with the old account, so it takes two steps. */
export function NativeThreadMove({ threadId, choices: { currentAccountId, accounts }, move, moved }: {
  threadId: string;
  choices: NativeThreadChoices;
  move: (input: NativeMoveThreadInput) => Promise<NativeThreadChoices>;
  moved: (choices: NativeThreadChoices) => void;
}) {
  const [targetId, setTargetId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const others = accounts.filter(account => account.accountId !== currentAccountId);
  if (currentAccountId === null || others.length === 0) return null;
  const target = others.find(account => account.accountId === targetId);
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
      {others.map(account => <button type="button" key={account.accountId} disabled={pending} aria-pressed={account === target}
        className="min-h-11 w-full break-words rounded-md border p-3 text-left text-sm disabled:opacity-50 aria-pressed:bg-accent aria-pressed:font-medium"
        onClick={() => { setTargetId(account.accountId); setError(null); }}>
        {account.label ?? NATIVE_NAME} · {account.role === "reserve" ? "резервный" : "основной"} · {admissionText(account.admission)}
      </button>)}
    </div>
    {target && <div role="group" aria-label="Подтверждение переноса" className="space-y-2 rounded-md border border-warning/40 p-3">
      <p>Агент забудет переписку: она хранится на прежнем аккаунте. Сообщения в BB останутся.</p>
      <p className="text-muted-foreground">Перенос сработает со следующего сообщения. До него чат можно вернуть без потерь.</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={pending} onClick={() => void confirm(target.accountId)}>{pending ? "Переношу…" : "Перенести чат"}</Button>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => setTargetId(null)}>Отмена</Button>
      </div>
    </div>}
    {error && <p role="alert" className="text-destructive-text">{error}</p>}
  </section>;
}
