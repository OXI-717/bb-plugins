import { useBbNavigate, useRealtime, useRpc, type BbNavigate } from "@get-bb/plugin-sdk/app";
import { useEffect, useState, type MouseEvent } from "react";
import { Button } from "./components/ui/button";
import type { catalogRpcContract, ParentStatus } from "./src/catalog";
import { useCopy } from "./use-copy";

// Where BB renders a plugin's own settings, on every host this plugin supports.
const SETTINGS_PATH = "/settings/plugins/automation-catalog";

/** Null until the first answer; a failed check reads as "unavailable". */
function useParentStatus() {
  const rpc = useRpc<typeof catalogRpcContract>();
  const [status, setStatus] = useState<ParentStatus | null>(null);
  const [revision, setRevision] = useState(0);
  useRealtime("automation-catalog", () => setRevision(value => value + 1));
  useEffect(() => {
    let active = true;
    rpc.call("catalog_parent_status").then(
      value => { if (active) setStatus(value.status); },
      () => { if (active) setStatus("unavailable"); },
    );
    return () => { active = false; };
  }, [rpc, revision]);
  return status;
}

function SettingsAction() {
  const t = useCopy();
  // BB 0.51 and newer switches pages inside the app. Older hosts follow the link.
  const navigate = useBbNavigate() as BbNavigate & { experimental_toSettings?: () => void };
  function open(event: MouseEvent) {
    if (!navigate.experimental_toSettings || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate.experimental_toSettings();
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button asChild size="sm" variant="outline">
        <a href={SETTINGS_PATH} onClick={open}>{t.parent.openSettings}</a>
      </Button>
      <span className="text-xs text-muted-foreground">
        {t.parent.manual}
      </span>
    </div>
  );
}

/** Warns on the catalog screen before a discussion is attempted. */
export function ParentNotice() {
  const t = useCopy();
  const status = useParentStatus();
  if (!status || status === "ok") return null;
  const blocked = status !== "unavailable";
  return (
    <div role={blocked ? "alert" : "note"} className={`space-y-2 rounded-md border p-3 text-sm ${blocked ? "border-warning bg-warning/10" : "bg-card"}`}>
      <p className={blocked ? "font-medium text-warning-text" : "font-medium"}>{t.parent[status]}</p>
      <p>{blocked ? t.parent.blocked : t.parent.unavailableHelp}</p>
      <SettingsAction />
    </div>
  );
}

/** Next to a discussion error: the way to the settings when the parent is the problem. */
export function ParentRecovery() {
  const status = useParentStatus();
  return status && status !== "ok" ? <SettingsAction /> : null;
}
