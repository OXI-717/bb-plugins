import "./conductor.css";
import { useState } from "react";
import { useAtomValue } from "jotai";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { threadListRpcContract } from "../../server.js";
import { useConductorsSync, useIsConductor } from "./ConductorsSync.js";
import {
  conductorsReadyAtom,
  conductorsStore,
  setConductor,
} from "./conductors-sync.js";

export const CONDUCTOR_LABEL = "Дирижёр";
export const CONDUCTOR_GLYPH_PATH = "M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z";

export function ConductorGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={CONDUCTOR_GLYPH_PATH} />
    </svg>
  );
}

/** One-click conductor mark in the open thread's header. */
export function ConductorHeaderToggle({ threadId }: { threadId: string }) {
  useConductorsSync();
  const rpc = useRpc<typeof threadListRpcContract>();
  const conductor = useIsConductor(threadId);
  const ready = useAtomValue(conductorsReadyAtom(), { store: conductorsStore });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const title = error
    ? "Не удалось сохранить отметку «Дирижёр». Повторите попытку."
    : !ready
      ? "Загружаем отметку «Дирижёр»…"
      : conductor
        ? "Тред отмечен как «Дирижёр». Нажмите, чтобы снять отметку."
        : "Отметить тред как «Дирижёр»";
  return (
    <button
      type="button"
      className="session-tree-conductor-toggle"
      aria-label={CONDUCTOR_LABEL}
      aria-pressed={conductor}
      aria-busy={busy || undefined}
      data-conductor={conductor ? "true" : "false"}
      data-error={error ? "" : undefined}
      title={title}
      disabled={!ready || busy}
      onClick={async () => {
        setBusy(true);
        setError(false);
        try {
          await setConductor(rpc, threadId, !conductor);
        } catch {
          setError(true);
        } finally {
          setBusy(false);
        }
      }}
    >
      <ConductorGlyph />
      <span>{CONDUCTOR_LABEL}</span>
      {error ? <span aria-hidden="true">⚠</span> : null}
    </button>
  );
}

export const conductorHeaderAction = {
  id: "conductor",
  title: CONDUCTOR_LABEL,
  component: ({ threadId }: { threadId: string }) => (
    <ConductorHeaderToggle key={threadId} threadId={threadId} />
  ),
};
