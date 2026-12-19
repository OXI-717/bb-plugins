import { useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { accountPoolRpcContract } from "./src/rpc.js";
import { codexResetSource, type CodexResetStatus } from "./src/codex-reset-wire.js";

const label = "Публичные сбросы Codex";
const resetKinds = { regular: "обычный", banked: "накопительный" } as const;
const utc = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function ResetTime({ value }: { value: string }) {
  return <time dateTime={value}>{utc.format(new Date(value))} UTC</time>;
}

export function CodexResetMonitorStatus() {
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const [status, setStatus] = useState<CodexResetStatus | null>(null);
  useEffect(() => {
    let active = true;
    let pending = false;
    const read = async () => {
      if (pending) {
        setStatus(null);
        return;
      }
      pending = true;
      try {
        const next = await rpc.call("codexResets.status", null);
        if (active) setStatus(next);
      } catch {
        if (active) setStatus(null);
      } finally {
        pending = false;
      }
    };
    void read();
    const timer = window.setInterval(() => void read(), 15_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [rpc]);

  const fresh = status?.state === "fresh" ? status.data : null;
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-border py-2 text-xs leading-snug text-muted-foreground">
      <span className="font-medium text-foreground">{label}</span>
      {fresh ? <>
        {fresh.latestReset && <span>Подтверждён трекером: {resetKinds[fresh.latestReset.resetType]} · отмечен <ResetTime value={fresh.latestReset.announcedAt} /></span>}
        {fresh.scheduledReset && <span>Анонс: {resetKinds[fresh.scheduledReset.resetType]}{fresh.scheduledReset.scheduledFor ? <> · на <ResetTime value={fresh.scheduledReset.scheduledFor} /></> : " · время не объявлено"}</span>}
        {!fresh.latestReset && !fresh.scheduledReset && <span>Нет подтверждений или анонсов</span>}
      </> : <span>{status?.state === "disabled" ? "Монитор выключен" : status?.state === "stale" ? "Данные устарели" : "Статус неизвестен"}</span>}
      <span>Источник: {codexResetSource}</span>
    </div>
  );
}
