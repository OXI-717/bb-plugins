import { useRpc } from "@get-bb/plugin-sdk/app";
import type { accountPoolRpcContract } from "./src/rpc.js";
import { StaleNote, useKeptData } from "./kept-data";
import { codexResetSource, type CodexResetStatus } from "./src/codex-reset-wire.js";
import { useCopy } from "./use-copy";

function ResetTime({ value, locale }: { value: string; locale: string }) {
  const utc = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
  return <time dateTime={value}>{utc.format(new Date(value))} UTC</time>;
}

export function CodexResetMonitorStatus() {
  const copy = useCopy();
  const t = copy.codexResets;
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const { data: status, staleSince } = useKeptData<CodexResetStatus>(() => rpc.call("codexResets.status", null));
  const fresh = status?.state === "fresh" ? status.data : null;
  return (
    <div role="group" aria-label={t.label} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-border py-2 text-xs leading-snug text-muted-foreground">
      <span className="font-medium text-foreground">{t.label}</span>
      {fresh ? <>
        {fresh.latestReset && <span>{t.confirmedPrefix(t.kinds[fresh.latestReset.resetType])}<ResetTime value={fresh.latestReset.announcedAt} locale={copy.locale} /></span>}
        {fresh.scheduledReset && <span>{t.scheduledPrefix(t.kinds[fresh.scheduledReset.resetType])}{fresh.scheduledReset.scheduledFor ? <>{t.scheduledAtPrefix}<ResetTime value={fresh.scheduledReset.scheduledFor} locale={copy.locale} /></> : t.scheduledNoTime}</span>}
        {!fresh.latestReset && !fresh.scheduledReset && <span>{t.none}</span>}
      </> : <span>{status?.state === "disabled" ? t.disabled : status?.state === "stale" ? t.stale : t.unknown}</span>}
      <span>{t.source(codexResetSource)}</span>
      <StaleNote since={staleSince} />
    </div>
  );
}
