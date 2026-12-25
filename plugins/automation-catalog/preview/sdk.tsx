// In-memory stand-in for the BB app SDK. Nothing here reaches a BB server.
import { respond } from "./fixtures";

const scenario = new URLSearchParams(location.search).get("scenario") ?? "live";
const rpc = {
  async call(method: string) {
    if (scenario === "loading" && method === "catalog_list") return new Promise(() => {});
    const answer = structuredClone(respond(scenario, method));
    // Lets the checks tell a quiet screen from one still waiting for the status.
    if (method === "catalog_parent_status") document.documentElement.dataset.parentChecked = "true";
    return answer;
  },
};
const navigate = {
  toThread: () => {},
  toPluginPanel: () => {},
  experimental_toSettings: () => { document.documentElement.dataset.openedSettings = "true"; },
};

export const definePluginApp = (setup: unknown) => setup;
export const useRpc = () => rpc;
export const useRealtime = () => {};
export const useBbNavigate = () => navigate;
export function experimental_NewThreadComposer({ initialPrompt }: { initialPrompt?: string }) {
  return <textarea aria-label="Запрос агенту" defaultValue={initialPrompt} className="min-h-40 w-full flex-1 rounded-md border bg-background p-3 text-sm" />;
}
