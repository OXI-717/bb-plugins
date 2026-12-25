import { installTestPluginRuntime, loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { actionContext, actionData, makePluginProject, makeSidebarEnvironment, listViewport, makeSidebarThread, sdkResult } from "../app/model/fixtures.js";
import { defaultPreferences } from "../shared/preferences.js";
import { setPreferencesMirrorStorageForTest } from "../app/preferences/preferences-sync.js";
import { createElement } from "react";
import { Toaster } from "sonner";

const laptop = { id: "host_laptop", name: "Mac" };
const server = { id: "host_server", name: "Сервер" };
// Role states side by side: regular (thr_docs), healthy orchestrator (thr_mobile)
// and conductor (thr_site), failed orchestrator (thr_orch_failed) and conductor
// (thr_cond_failed), and both roles without a machine (thr_ops, thr_plan).
const roles = new Map<string, "conductor" | "orchestrator">([
  ["thr_parent", "conductor"], ["thr_site", "conductor"], ["thr_plan", "conductor"],
  ["thr_cond_failed", "conductor"], ["thr_mobile", "orchestrator"],
  ["thr_orch_failed", "orchestrator"], ["thr_ops", "orchestrator"],
]);
const rolesRecord = () => Object.fromEntries([...roles].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const threads = [
  makeSidebarThread({ id: "thr_parent", projectId: "proj_app", title: "Подготовить выпуск", host: laptop }),
  makeSidebarThread({ id: "thr_child", providerId: "acp-agy", environment: makeSidebarEnvironment(), projectId: "proj_app", title: "Проверить на сервере", status: "error", parentThreadId: "thr_parent", host: server }),
  makeSidebarThread({ id: "thr_build", projectId: "proj_app", title: "Собрать приложение", host: server }),
  makeSidebarThread({ id: "thr_orch_failed", projectId: "proj_app", title: "Разобрать очередь задач", status: "error", host: server }),
  makeSidebarThread({ id: "thr_cond_failed", projectId: "proj_app", title: "Свести итоги недели", status: "error", host: laptop }),
  makeSidebarThread({ id: "thr_mobile", projectId: "proj_site", title: "Проверить мобильную версию", host: laptop }),
  makeSidebarThread({ id: "thr_docs", projectId: "proj_site", title: "Обновить документацию", host: laptop }),
  makeSidebarThread({ id: "thr_site", projectId: "proj_site", title: "Обновить сайт", host: server }),
  makeSidebarThread({ id: "thr_plan", projectId: "proj_site", title: "Спланировать релиз", host: null }),
  makeSidebarThread({ id: "thr_ops", projectId: "proj_site", title: "Координировать проверки", host: null }),
];
const providers = [{
  id: "provider-test", pluginId: "provider-test", displayName: "Synthetic provider", logoUrl: null,
  available: true, maintenance: { health: false, usage: false, installation: false },
  capabilities: { supportsThreadArchive: true, supportsThreadRename: true, supportsServiceTier: false,
    supportsNativeUserQuestion: false, supportsFork: true, supportsSessionRewind: false,
    modelCatalogScope: "workspace", permissionModes: ["auto"] },
  composerActions: [], completedTurnDisplay: "collapse",
}] as never[];
installTestPluginRuntime();
// Test SDK icons are empty spans. Give the synthetic preview visible control glyphs.
const host = globalThis as typeof globalThis & { __bbPluginRuntime: { pluginSdkApp: Record<string, unknown> } };
host.__bbPluginRuntime.pluginSdkApp.experimental_Icon = ({ name, ...props }: { name: string; className?: string }) => {
  const paths: Record<string, string> = {
    ChevronRight: "M9 5l7 7-7 7", ChevronDown: "M5 9l7 7 7-7", ChevronLeft: "M15 5l-7 7 7 7",
    Play: "M7 4l13 8-13 8z", Server: "M3 4h18v7H3zM3 13h18v7H3z",
    Laptop: "M4 4h16v13H4zM2 20h20", MoreHorizontal: "M4 12h1m6 0h1m6 0h1",
    MessageSquarePlus: "M4 4h16v13H9l-5 4zM8 10h8m-4-4v8", Check: "M4 12l5 5L20 6",
    Globe: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M3 12h18M12 3c5 5 5 13 0 18-5-5-5-13 0-18z",
    Refresh: "M20 12a8 8 0 1 1-2.3-5.6M20 4v4h-4",
  };
  return createElement("svg", { ...props, "data-icon-root": "", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.5, "aria-hidden": true },
    createElement("path", { d: paths[name] ?? "M5 5h14v14H5z" }));
};
// The test SDK's provider icon is empty too; draw a neutral glyph to show it is untouched.
host.__bbPluginRuntime.pluginSdkApp.experimental_ProviderIcon = ({ className }: { className?: string }) =>
  createElement("svg", { className, "data-preview-provider-icon": "", viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": true },
    createElement("path", { d: "M12 2l2.6 7.4L22 12l-7.4 2.6L12 22l-2.6-7.4L2 12l7.4-2.6z" }));
const app = await loadPluginApp(() => import("../app.js"));
setPreferencesMirrorStorageForTest(null);
const compact = innerWidth < 768;
const { useSdk, useBbNavigate, experimental_useAppPanel, experimental_ThreadActionsMenu: Menu } = await import("@get-bb/plugin-sdk/app");
const { toThreadActionTarget } = await import("../app/rows/threadActionTarget.js");
const List = app.threadLists[0]!.component;
const header = app.threadActions.find(action => action.placement === "header")!;
const foldedHeader = compact || new URLSearchParams(location.search).get("split") === "narrow";
const admission = app.threadActions.find(action => action.id === "check-executor-admission")!;
const Report = app.appOverlays.find(overlay => overlay.id === "executor-admission")!.component;
const restart = app.threadActions.find(action => action.id === "restart-session")!;
const RestartDialog = app.appOverlays.find(overlay => overlay.id === "restart-session")!.component;
// A short synthetic delay keeps the dialog's busy state visible in the preview.
const settle = (value: unknown) => new Promise<never>(resolve => setTimeout(() => resolve(value as never), 1500));
const RoleMenu = app.threadHeaderActions.find(action => action.id === "conductor")!.component;
function Preview() {
  const sdk = useSdk();
  const common = { sdk, navigate: useBbNavigate(), ...actionContext(experimental_useAppPanel()) };
  const selected = { ...toThreadActionTarget(threads[1]), environment: null };
  const headerData = header.useData!(actionData([selected]));
  const action = header.item({ ...common, data: headerData, thread: selected });
  const admissionData = admission.useData!(actionData([selected]));
  const check = admission.item({ ...common, data: admissionData, thread: selected });
  const restartData = restart.useData!(actionData([selected]));
  const restartItem = restart.item({ ...common, data: restartData, thread: selected });
  return <>
    <Report />
    <RestartDialog />
    <Toaster theme={document.documentElement.classList.contains("dark") ? "dark" : "light"} position="bottom-center" />
    <header className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b p-2">
      <strong>{threads[1].title}</strong>
      <span className="flex items-center gap-2">
        <span data-preview-role="none"><RoleMenu threadId={selected.id} projectId={selected.projectId} isCompactViewport={compact} /></span>
        <span data-preview-role="orchestrator"><RoleMenu threadId="thr_mobile" projectId="proj_site" isCompactViewport={compact} /></span>
        <span data-preview-role="conductor"><RoleMenu threadId="thr_parent" projectId="proj_app" isCompactViewport={compact} /></span>
      </span>
      {!foldedHeader && action && <button className="rounded border px-2 py-1" onClick={() => void action.run({ requestRename() {} })}>{action.label}</button>}
      <Menu thread={selected}
        trigger={props => <button {...props} aria-label="Действия треда">⋯</button>}
        inline={[
          ...(foldedHeader && action ? [{ key: header.id, group: header.group, action }] : []),
          ...(check ? [{ key: admission.id, group: admission.group, action: check }] : []),
          ...(restartItem ? [{ key: restart.id, group: restart.group, action: restartItem }] : []),
        ]}
      />
    </header>
    <List activeThreadId={selected.id} activeProjectId={selected.projectId} isCompactViewport={compact} {...listViewport()} onNavigate={() => {}} />
  </>;
}
renderSlot({ component: Preview }, {}, {
  sdk: {
    plugins: { callRpc: async ({ method, outputSchema }) => {
      if (method === "native.threadRecovery") return outputSchema.parse({ state: "uncertain", leaseId: "11111111-2222-4333-8444-555555555555" });
      if (method === "native.checkThreadStopped") return outputSchema.parse({ state: "released" });
      return outputSchema.parse({ config: { enabled: true,
        hosts: { host_laptop: { kind: "local" }, host_server: { kind: "primary" } },
      } });
    } },
    threads: {
      events: { list: async ({ threadId }) => threadId === "thr_build"
        ? sdkResult([{ type: "system/thread/interrupted", data: { reason: "manual-stop" } }])() : [] },
      get: async ({ threadId }) => sdkResult({ ...threads.find(row => row.id === threadId),
        environmentId: "env_test", environment: { id: "env_test", projectId: "proj_app", hostId: server.id },
        deletedAt: null, archivedAt: null, visibility: "visible", queuedMessageCount: 0,
        runtime: { displayStatus: threadId === "thr_child" ? "error" : "idle" } })(),
      retry: sdkResult({ delivery: "sent" }), send: sdkResult({ delivery: "sent" }),
      stop: () => settle({ ok: true, progress: "complete" }), clearContext: () => settle({ ok: true }),
    },
  },
  pluginId: "oxi-thread-list",
  sidebarThreads: {
    projects: [makePluginProject({ id: "proj_app", name: "Приложение" }), makePluginProject({ id: "proj_site", name: "Сайт" })],
    threads,
  },
  providers: { providers },
  rpc: {
    listPreferences: () => ({ preferences: { ...defaultPreferences(), organizationMode: "project" } }),
    setPreference: (input: unknown) => input,
    listRoles: () => ({ roles: rolesRecord(), threadIds: Object.keys(rolesRecord()) }),
    setRole: (input: unknown) => {
      const { threadId, role } = input as { threadId: string; role: "none" | "conductor" | "orchestrator" };
      if (role === "none") roles.delete(threadId); else roles.set(threadId, role);
      return { threadId, role, roles: rolesRecord() };
    },
  },
});
document.querySelector("body > div")?.setAttribute("data-sidebar", "content");
document.querySelector("body > div")?.setAttribute("data-preview-root", "");
document.querySelector("[data-preview-root]")?.setAttribute("data-bb-plugin", "oxi-thread-list");
