// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const sdk = vi.hoisted(() => ({
  call: vi.fn(),
  composer: vi.fn(),
  realtime: new Set<() => void>(),
  navigate: {} as Record<string, unknown>,
}));
const rpc = { call: sdk.call };
vi.mock("@get-bb/plugin-sdk/app", async () => {
  const { useEffect } = await import("react");
  return {
    definePluginApp: (setup: unknown) => setup,
    useRpc: () => rpc,
    useRealtime: (_channel: string, handler: () => void) => {
      useEffect(() => {
        sdk.realtime.add(handler);
        return () => { sdk.realtime.delete(handler); };
      });
    },
    useBbNavigate: () => sdk.navigate,
    experimental_Icon: () => null,
    experimental_NewThreadComposer: (props: unknown) => { sdk.composer(props); return <div>Editable composer</div>; },
  };
});
import { CatalogPage } from "./app";

const SETTINGS = "/settings/plugins/automation-catalog";
const LINK = { name: "Открыть настройки плагина" };
const source = { id: "example", name: "Example scheduler", staleAfterMs: 60000, checkedAt: Date.now(), lastSuccessAt: Date.now(), error: null };
const task = {
  id: "daily", key: "task_daily", name: "Daily report", sourceId: "example", host: "example-host", scope: "personal",
  owner: null, team: null, projectId: null, scheduler: "bb", executor: "script", schedule: "*/15 * * * * UTC",
  state: "active", description: "", history: "available", url: null, observedAt: Date.now(), missing: false,
  lastRun: { id: "run1", taskId: "daily", host: "example-host", status: "failed", startedAt: Date.now() - 1000,
    finishedAt: Date.now(), summary: null, exitCode: 1, evidence: "execution", observedAt: null },
};
const context = { parentThreadId: "thread_catalog", parentTitle: "Automation discussions", projectId: "project_catalog" };
const ARCHIVED = "Родительский тред каталога архивирован. Выберите действующий тред в настройках плагина.";
let parentStatus: () => Promise<{ status: string }>;
let composeContext: () => Promise<typeof context>;
let compose: () => Promise<{ threadId: string }>;

beforeEach(() => {
  parentStatus = async () => ({ status: "ok" });
  composeContext = async () => context;
  compose = async () => ({ threadId: "thread_setup" });
  sdk.navigate = { toThread: vi.fn(), toPluginPanel: vi.fn() };
  sdk.call.mockImplementation((method: string) => {
    if (method === "catalog_list") return Promise.resolve({ tasks: [task], sources: [source] });
    if (method === "catalog_display_names") return Promise.resolve({ hosts: [], projects: [] });
    if (method === "catalog_parent_status") return parentStatus();
    if (method === "catalog_compose_context") return composeContext();
    if (method === "catalog_compose") return compose();
    return Promise.reject(new Error(`Unexpected call: ${method}`));
  });
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  sdk.call.mockReset();
  sdk.composer.mockReset();
  sdk.realtime.clear();
});

const called = () => sdk.call.mock.calls.map(([method]) => method as string);
const statusAnswered = async () => {
  await waitFor(() => expect(called()).toContain("catalog_parent_status"));
  await act(async () => {});
};
// Reports whether the plugin took the click over, and keeps jsdom from navigating.
function takenOver(element: Element, init?: MouseEventInit) {
  let prevented = false;
  const record = (event: Event) => { prevented = event.defaultPrevented; event.preventDefault(); };
  window.addEventListener("click", record);
  fireEvent.click(element, init);
  window.removeEventListener("click", record);
  return prevented;
}

describe("main screen", () => {
  it.each([
    ["archived", "Родительский тред каталога архивирован"],
    ["missing", "Родительский тред каталога не задан или не найден"],
  ])("warns before anything is clicked when the parent is %s", async (status, title) => {
    parentStatus = async () => ({ status });
    render(<CatalogPage />);
    const warning = await screen.findByRole("alert");
    expect(warning.textContent).toContain(title);
    expect(warning.textContent).toContain("не запустятся");
    expect(warning.textContent).toContain("Settings → Plugins → OXI Automation Catalog");
    expect(screen.getByRole("link", LINK).getAttribute("href")).toBe(SETTINGS);
    expect(called()).not.toContain("catalog_compose_context");
  });

  it("stays quiet while the parent is live", async () => {
    render(<CatalogPage />);
    await screen.findByRole("button", { name: "Daily report" });
    await statusAnswered();
    expect(screen.queryByRole("link", LINK)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it.each([
    ["the server could not read the thread", async () => ({ status: "unavailable" })],
    ["the check itself failed", async () => { throw new Error("offline"); }],
  ])("notes calmly that %s", async (_case, answer) => {
    parentStatus = answer;
    render(<CatalogPage />);
    const note = await screen.findByRole("note");
    expect(note.textContent).toContain("Не удалось проверить родительский тред каталога");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("link", LINK).getAttribute("href")).toBe(SETTINGS);
  });

  it("re-checks when the server announces a change", async () => {
    let status = "ok";
    parentStatus = async () => ({ status });
    render(<CatalogPage />);
    await statusAnswered();
    status = "archived";
    await act(async () => { sdk.realtime.forEach(handler => handler()); });
    expect((await screen.findByRole("alert")).textContent).toContain("архивирован");
    status = "ok";
    await act(async () => { sdk.realtime.forEach(handler => handler()); });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("settings link", () => {
  beforeEach(() => { parentStatus = async () => ({ status: "archived" }); });

  it("switches pages inside the app when the host can", async () => {
    const experimental_toSettings = vi.fn();
    sdk.navigate = { ...sdk.navigate, experimental_toSettings };
    render(<CatalogPage />);
    expect(takenOver(await screen.findByRole("link", LINK))).toBe(true);
    expect(experimental_toSettings).toHaveBeenCalledExactlyOnceWith();
  });

  it.each(["metaKey", "ctrlKey", "shiftKey", "altKey"])("leaves a click with %s to the browser", async modifier => {
    const experimental_toSettings = vi.fn();
    sdk.navigate = { ...sdk.navigate, experimental_toSettings };
    render(<CatalogPage />);
    expect(takenOver(await screen.findByRole("link", LINK), { [modifier]: true })).toBe(false);
    expect(experimental_toSettings).not.toHaveBeenCalled();
  });

  it("follows the address on a host without in-app settings navigation", async () => {
    render(<CatalogPage />);
    expect(takenOver(await screen.findByRole("link", LINK))).toBe(false);
  });
});

describe("discussion error screen", () => {
  const request = { projectId: "project_catalog" };
  const openTriage = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Разобрать проблемы (1)" }));
  };
  const submit = async () => {
    await screen.findByText("Editable composer");
    const props = sdk.composer.mock.lastCall![0] as { onSubmit(value: unknown): Promise<void> };
    await act(async () => { await expect(props.onSubmit(request)).rejects.toThrow(); });
  };

  it.each(["archived", "missing", "unavailable"])("offers the settings next to the error when the parent is %s", async status => {
    parentStatus = async () => ({ status });
    composeContext = async () => { throw new Error(ARCHIVED); };
    render(<CatalogPage />);
    await openTriage();
    expect((await screen.findByRole("alert")).textContent).toContain(ARCHIVED);
    expect((await screen.findByRole("link", LINK)).getAttribute("href")).toBe(SETTINGS);
  });

  it("does not send an unrelated failure to the settings", async () => {
    composeContext = async () => { throw new Error("Автоматизация удалена из источника."); };
    render(<CatalogPage />);
    await openTriage();
    await screen.findByRole("alert");
    await statusAnswered();
    expect(screen.queryByRole("link", LINK)).toBeNull();
  });

  it("offers the settings when the parent is archived between opening and sending", async () => {
    render(<CatalogPage />);
    await openTriage();
    await screen.findByText("Editable composer");
    expect(screen.queryByRole("link", LINK)).toBeNull();
    parentStatus = async () => ({ status: "archived" });
    compose = async () => { throw new Error(ARCHIVED); };
    await submit();
    expect((await screen.findByRole("link", LINK)).getAttribute("href")).toBe(SETTINGS);
  });

  it("keeps a failed launch with a live parent free of the settings link", async () => {
    compose = async () => { throw new Error("Model is not available"); };
    render(<CatalogPage />);
    await openTriage();
    await submit();
    expect(screen.getByRole("alert").textContent).toContain("Model is not available");
    await statusAnswered();
    expect(screen.queryByRole("link", LINK)).toBeNull();
  });
});
