// Synthetic data only. Times are relative to the clock the smoke runner fixes.
import type { ParentStatus } from "../src/catalog";
import type { CatalogList } from "../src/catalog-types";

const now = Date.now();
const source = { id: "example-scheduler", name: "Example scheduler", staleAfterMs: 3_600_000, checkedAt: now, lastSuccessAt: now, error: null };
const task = (id: string, name: string, status: "succeeded" | "failed"): CatalogList["tasks"][number] => ({
  id, key: `ext_${id}`, name, sourceId: source.id, host: "example-server", scope: "personal", owner: null, team: null,
  projectId: null, scheduler: "systemd", executor: "script", schedule: "0 6 * * * UTC", state: "active", description: "",
  history: "available", url: null, observedAt: now, missing: false,
  lastRun: { id: `run_${id}`, taskId: id, host: "example-server", status, startedAt: now - 7_200_000, finishedAt: now - 7_190_000,
    summary: null, exitCode: status === "failed" ? 1 : 0, evidence: "execution", observedAt: null },
});
export const list: CatalogList = {
  sources: [source],
  tasks: [task("report", "Ежедневный отчёт", "failed"), task("backup", "Проверка резервных копий", "succeeded")],
};

const statuses: Record<string, ParentStatus> = {
  live: "ok", archived: "archived", missing: "missing", unavailable: "unavailable", "discussion-error": "archived",
  loading: "ok", error: "ok", empty: "ok",
};

export function respond(scenario: string, method: string): unknown {
  const status = statuses[scenario];
  if (!status) throw new Error(`Unknown preview scenario: ${scenario}`);
  if (method === "catalog_list") {
    if (scenario === "error") throw new Error("Synthetic connection failure");
    return scenario === "empty" ? { sources: [], tasks: [] } : list;
  }
  if (method === "catalog_display_names") return { hosts: [], projects: [] };
  if (method === "catalog_parent_status") return { status };
  if (method === "catalog_compose_context" && status === "archived") {
    throw new Error("Родительский тред каталога архивирован. Выберите действующий тред в настройках плагина.");
  }
  throw new Error(`Preview does not implement: ${method}`);
}
