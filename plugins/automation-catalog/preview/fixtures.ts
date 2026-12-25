// Synthetic data only. Times are relative to the clock the smoke runner fixes.
import type { ParentStatus } from "../src/catalog";
import type { CatalogList } from "../src/catalog-types";
import * as states from "./language-fixture";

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
  loading: "ok", error: "ok", empty: "ok", states: "ok",
};

/** Every state, schedule and warning, for the check of both languages. */
function respondStates(method: string, key?: string): unknown {
  if (method === "catalog_list") return states.list;
  if (method === "catalog_detail") return states.detail(key!);
  if (method === "catalog_audit_list") return states.audits;
  if (method === "catalog_compose_context") return { parentThreadId: "thr_example", parentTitle: "Example", projectId: "proj_example" };
  if (method === "catalog_definition") return { prompt: "Write the report.", targetThreadId: null, targetTitle: null, targetHost: null,
    kind: "agent", note: "Задание прочитано из настройки BB.", nativeUrl: "/plugins/automations" };
}

export function respond(scenario: string, method: string, input?: { key?: string }): unknown {
  const status = statuses[scenario];
  if (!status) throw new Error(`Unknown preview scenario: ${scenario}`);
  if (scenario === "states") {
    const answer = respondStates(method, input?.key);
    if (answer) return answer;
  }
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
