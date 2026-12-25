// In-memory stand-in for the BB app SDK. Nothing here reaches a BB server.
import { respond } from "./fixtures";

const scenario = new URLSearchParams(location.search).get("scenario") ?? "live";
const rpc = {
  async call(method: string, input?: { key?: string }) {
    if (scenario === "loading" && method === "catalog_list") return new Promise(() => {});
    const answer = structuredClone(respond(scenario, method, input));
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

// The two BB icons of the repository link, drawn as BB draws them.
const artwork: Record<string, { d: string; line?: boolean }[]> = {
  GithubLogo: [{ d: "M10.226 17.284c-2.965-.36-5.054-2.493-5.054-5.256 0-1.123.404-2.336 1.078-3.144-.292-.741-.247-2.314.09-2.965.898-.112 2.111.36 2.83 1.01.853-.269 1.752-.404 2.853-.404 1.1 0 1.999.135 2.807.382.696-.629 1.932-1.1 2.83-.988.315.606.36 2.179.067 2.942.72.854 1.101 2 1.101 3.167 0 2.763-2.089 4.852-5.098 5.234.763.494 1.28 1.572 1.28 2.807v2.336c0 .674.561 1.056 1.235.786 4.066-1.55 7.255-5.615 7.255-10.646C23.5 6.188 18.334 1 11.978 1 5.62 1 .5 6.188.5 12.545c0 4.986 3.167 9.12 7.435 10.669.606.225 1.19-.18 1.19-.786V20.63a2.9 2.9 0 0 1-1.078.224c-1.483 0-2.359-.808-2.987-2.313-.247-.607-.517-.966-1.034-1.033-.27-.023-.359-.135-.359-.27 0-.27.45-.471.898-.471.652 0 1.213.404 1.797 1.235.45.651.921.943 1.483.943.561 0 .92-.202 1.437-.719.382-.381.674-.718.944-.943" }],
  ExternalLink: [
    { d: "M11.0991 3.00012C7.45013 3.00669 5.53932 3.09629 4.31817 4.31764C3.00034 5.63568 3.00034 7.75704 3.00034 11.9997C3.00034 16.2424 3.00034 18.3638 4.31817 19.6818C5.63599 20.9999 7.75701 20.9999 11.9991 20.9999C16.241 20.9999 18.3621 20.9999 19.6799 19.6818C20.901 18.4605 20.9906 16.5493 20.9972 12.8998", line: true },
    { d: "M20.556 3.49612L11.0487 13.0586M20.556 3.49612C20.062 3.00151 16.7343 3.04761 16.0308 3.05762M20.556 3.49612C21.05 3.99074 21.0039 7.32273 20.9939 8.02714", line: true },
  ],
};
export function experimental_Icon({ name, className, "aria-hidden": hidden }: { name: string; className?: string; "aria-hidden"?: boolean }) {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" className={className} aria-hidden={hidden}>
      {(artwork[name] ?? []).map(({ d, line }) => line
        ? <path key={d} d={d} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        : <path key={d} d={d} fill="currentColor" />)}
    </svg>
  );
}
