import { useEffect, useState } from "react";
import { classifyConnections, type CatalogProvider } from "../catalog";
import { copy } from "../copy";
const state = new URLSearchParams(location.search).get("state");
const poolDelay = Number(new URLSearchParams(location.search).get("pool-delay") ?? 150);
const hidden = new Set<string>();
let favorites: { providerId: string; model: string; name: string }[] = [
  { providerId: "codex", model: "codex-model-1", name: "Codex Model 1" },
];
// "slow-pool": the pool did not answer in time.
// "server": the thread itself has no machine. "signed-out": its engine offers no models yet.
const providers: CatalogProvider[] = [
  ["claude-code", "Claude Code"],
  ["acp-cursor", "Cursor"],
  ["codex", "Codex"],
  ["acp-oxi-cursor", "Cursor"],
  ["acp-opencode-kimi", "Kimi"],
  ["acp-opencode-zai", "Z.ai"],
  ["acp-opencode-go", "OpenCode Go"],
  ["acp-opencode-neuraldeep", "NeuralDeep"],
  ["acp-agy", "Antigravity"],
  ["acp-oxi-devin-pool", "Devin"],
  ["pi", "Pi"],
  ["acp-grok", "Grok Build"],
].map(([id, name]) => ({
  id,
  name,
  available: true,
  logoUrl: null,
  icon: "Toolbox",
}));
providers.push({
  id: "server-example",
  name: "Server agent",
  available: true,
  logoUrl: null,
  icon: "Toolbox",
  placement: "server",
  modelCount: state === "signed-out" ? 0 : 2,
});
const snapshot = () => ({
  hostId: "host-example",
  hosts: [{ id: "host-example", name: "Рабочая машина" }],
  environmentId: state === "server" ? null : "environment-example",
  projectId: "project-example",
  currentProviderId: state === "server" ? "server-example" : "codex",
  poolAvailable: state !== "slow-pool",
  ...(state === "slow-pool" ? { poolTimedOut: true } : {}),
  connections: classifyConnections(
    providers,
    new Map([
      ["claude-code", "ready"],
      ["codex", "ready"],
      ["acp-cursor", "ready"],
      ["acp-agy", "ready"],
      ["pi", "not_installed"],
      ["acp-grok", "unauthenticated"],
    ]),
    state === "slow-pool" ? null : {
      routing: {
        codex: true,
        claude: false,
        cursor: true,
        kimi: true,
        zai: true,
        "opencode-go": true,
        neuraldeep: true,
        agy: true,
        devin: true,
      },
      accounts: ["codex", "cursor", "kimi", "zai", "opencode-go", "neuraldeep", "devin"].map(
        (provider) => ({ provider, enabled: true }),
      ),
    },
    [...hidden],
    null,
    state === "slow-pool",
  ),
});
const rpc = {
  call: async (method: string, input: Record<string, unknown>) => {
    await new Promise((resolve) =>
      setTimeout(resolve, method === "catalog" ? poolDelay : 150),
    );
    if (method === "picker")
      return { hostId: "host-example", environmentId: "environment-example", projectId: "project-example", currentProviderId: "codex", hidden: [...hidden], favorites, groups: null };
    if (method === "favorite") {
      const item = input.favorite as (typeof favorites)[number];
      favorites = favorites.filter((other) => other.model !== item.model);
      if (input.starred) favorites.push(item);
      return { ok: true };
    }
    if (method === "catalog") {
      if (state === "loading") return new Promise(() => {});
      if (state === "error") throw Error("Synthetic connection failure");
      return state === "empty"
        ? { ...snapshot(), connections: [] }
        : snapshot();
    }
    if (method === "visibility") {
      if (input.hidden) hidden.add(String(input.providerId));
      else hidden.delete(String(input.providerId));
      return { ok: true };
    }
    if (method === "apply") return { ok: true };
    // What BB answers for a thread tree that is too deep. No thread is created.
    throw Error(copy.ru.server.threadTreeTooDeep);
  },
};
export const defineRpcContract = (value: unknown) => value;
export const definePluginApp = (value: unknown) => value;
export const useRpc = () => rpc;
export const useBbNavigate = () => ({
  toThread: () => {},
  openThreadPanel: () => true,
});
// The message field that the list beside the composer writes to.
let selection = { providerId: "codex", model: "codex-model-1" };
export const useComposer = () => {
  const [value, setValue] = useState(selection);
  return {
    scope: { kind: "thread", threadId: "thread-example" },
    selection: value,
    setSelection: async (next: typeof selection) => {
      setValue((selection = next));
      return next;
    },
    experimental_openPopup: () => true,
    experimental_closePopup: () => true,
  };
};
const sdk = {
  providers: {
    models: async ({ providerId }: { providerId: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const name = providers.find((p) => p.id === providerId)?.name ?? providerId;
      return {
        modelLoadError: null,
        models: [1, 2, 3].map((n) => ({
          model: `${providerId}-model-${n}`,
          displayName: `${name} Model ${n}`,
        })),
      };
    },
  },
};
export const useSdk = () => sdk;
const directory = {
  status: "ready",
  providers: providers.map(({ name, icon, ...p }) => ({ ...p, displayName: name, icon: { glyph: icon } })),
};
export const experimental_useProviders = () => directory;
// The two BB icons of the repository link, drawn as BB draws them.
const artwork: Record<string, { d: string; line?: boolean }[]> = {
  GithubLogo: [{ d: "M10.226 17.284c-2.965-.36-5.054-2.493-5.054-5.256 0-1.123.404-2.336 1.078-3.144-.292-.741-.247-2.314.09-2.965.898-.112 2.111.36 2.83 1.01.853-.269 1.752-.404 2.853-.404 1.1 0 1.999.135 2.807.382.696-.629 1.932-1.1 2.83-.988.315.606.36 2.179.067 2.942.72.854 1.101 2 1.101 3.167 0 2.763-2.089 4.852-5.098 5.234.763.494 1.28 1.572 1.28 2.807v2.336c0 .674.561 1.056 1.235.786 4.066-1.55 7.255-5.615 7.255-10.646C23.5 6.188 18.334 1 11.978 1 5.62 1 .5 6.188.5 12.545c0 4.986 3.167 9.12 7.435 10.669.606.225 1.19-.18 1.19-.786V20.63a2.9 2.9 0 0 1-1.078.224c-1.483 0-2.359-.808-2.987-2.313-.247-.607-.517-.966-1.034-1.033-.27-.023-.359-.135-.359-.27 0-.27.45-.471.898-.471.652 0 1.213.404 1.797 1.235.45.651.921.943 1.483.943.561 0 .92-.202 1.437-.719.382-.381.674-.718.944-.943" }],
  ExternalLink: [
    { d: "M11.0991 3.00012C7.45013 3.00669 5.53932 3.09629 4.31817 4.31764C3.00034 5.63568 3.00034 7.75704 3.00034 11.9997C3.00034 16.2424 3.00034 18.3638 4.31817 19.6818C5.63599 20.9999 7.75701 20.9999 11.9991 20.9999C16.241 20.9999 18.3621 20.9999 19.6799 19.6818C20.901 18.4605 20.9906 16.5493 20.9972 12.8998", line: true },
    { d: "M20.556 3.49612L11.0487 13.0586M20.556 3.49612C20.062 3.00151 16.7343 3.04761 16.0308 3.05762M20.556 3.49612C21.05 3.99074 21.0039 7.32273 20.9939 8.02714", line: true },
  ],
};
export function experimental_Icon({
  name,
  className,
  "aria-hidden": hidden,
}: {
  name: string;
  className?: string;
  "aria-hidden"?: boolean;
}) {
  if (artwork[name]) return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" className={className} aria-hidden={hidden}>
      {(artwork[name] ?? []).map(({ d, line }) => line
        ? <path key={d} d={d} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        : <path key={d} d={d} fill="currentColor" />)}
    </svg>
  );
  return (
    <span aria-hidden="true" className={className}>
      {name === "ArrowReloadHorizontal"
        ? "↻"
        : name === "Check"
          ? "✓"
          : name === "EyeOff"
            ? "⊖"
            : "⊕"}
    </span>
  );
}
export function experimental_ProviderIcon({
  className,
}: {
  className?: string;
}) {
  return (
    <span className={className} aria-hidden="true">
      ◇
    </span>
  );
}
export function experimental_ProviderModelPicker({
  value,
  onChange,
}: {
  value: { providerId: string; model: string; reasoningLevel: string };
  onChange: (value: unknown) => void;
}) {
  useEffect(() => {
    if (!value.model)
      onChange({ ...value, model: "model-example", reasoningLevel: "high" });
  }, [value, onChange]);
  return (
    <label>
      Модель{" "}
      <select
        value={value.model}
        onChange={(e) => onChange({ ...value, model: e.target.value })}
      >
        <option value="model-example">Основная модель</option>
        <option value="model-fast">Быстрая модель</option>
      </select>
    </label>
  );
}
export function experimental_NewThreadComposer({
  defaultEnvironment,
  onSubmit,
}: {
  defaultEnvironment?: { type: string };
  onSubmit: (request: unknown) => Promise<void>;
}) {
  return (
    <>
      <p>
        Демонстрация формы. Реальные треды в preview не создаются. Среда по
        умолчанию: {defaultEnvironment?.type}.
      </p>
      <button type="button" className="mc-button" onClick={() => void onSubmit({}).catch(() => {})}>
        Отправить
      </button>
    </>
  );
}
