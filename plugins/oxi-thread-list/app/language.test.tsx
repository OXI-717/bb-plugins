// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultPreferences } from "../shared/preferences.js";
import {
  readUiLanguage,
  saveUiLanguage,
  subscribeUiLanguage,
  UI_LANGUAGE_KEY,
} from "../ui-language.js";
import { copy } from "./copy.js";
import {
  actionContext,
  actionData,
  listViewport,
  makePluginProject,
  makeSidebarEnvironment,
  makeSidebarThread,
  sdkResult,
} from "./model/fixtures.js";
import {
  resetPreferencesSyncForTest,
  setPreferencesMirrorStorageForTest,
} from "./preferences/preferences-sync.js";
import { reportRolePromptOutcome } from "./roles/rolePrompt.js";
import { resetRolesSyncForTest } from "./roles/roles-sync.js";
import { reportRestartOutcome } from "./rows/restartSessionAction.js";

const app = await loadPluginApp(() => import("../app.js"));
const { experimental_useAppPanel, useBbNavigate, useSdk } = await import(
  "@get-bb/plugin-sdk/app"
);
const List = app.threadLists[0]!.component;
const RoleMenu = app.threadHeaderActions.find(({ id }) => id === "conductor")!.component;
const overlays = app.appOverlays.map(({ id, component }) => ({ id, Overlay: component }));
const own = ["continue-header", "check-executor-admission", "restart-session"].map(
  (id) => app.threadActions.find((action) => action.id === id)!,
);
const cyrillic = /[а-яё]/i;

const laptop = { id: "host_laptop", name: "Laptop" };
const server = { id: "host_server", name: "Server" };
const failed = makeSidebarThread({
  id: "thr_failed", projectId: "proj_alpha", title: "Failed", host: laptop,
  providerId: "acp-agy", status: "error", runtimeStatus: "error", environment: makeSidebarEnvironment(),
});
const threads = [
  failed,
  makeSidebarThread({ id: "thr_parent", projectId: "proj_alpha", title: "Parent", host: server }),
  makeSidebarThread({
    id: "thr_child", projectId: "proj_alpha", title: "Child", host: server,
    parentThreadId: "thr_parent", status: "error", runtimeStatus: "error",
  }),
  makeSidebarThread({ id: "thr_bare", projectId: "proj_alpha", title: "Bare", host: null }),
];

function browser(language: string) {
  Object.defineProperty(navigator, "language", { configurable: true, value: language });
}

/** Another plugin has its own copy of the module: only the storage and the event are shared. */
function chosenInAnotherPlugin(language: "ru" | "en") {
  localStorage.setItem(UI_LANGUAGE_KEY, language);
  window.dispatchEvent(new Event(UI_LANGUAGE_KEY));
}

function renderEverything() {
  setPreferencesMirrorStorageForTest(null);
  function Page() {
    const sdk = useSdk();
    const navigate = useBbNavigate();
    const context = actionContext(experimental_useAppPanel());
    const target = { ...failed, environment: null };
    const items = own.map((action) => {
      const data = action.useData!(actionData([target]));
      return { id: action.id, item: action.item({ data, thread: target, sdk, navigate, ...context }) };
    });
    return <>
      {overlays.map(({ id, Overlay }) => <Overlay key={id} />)}
      <RoleMenu threadId="thr_failed" projectId="proj_alpha" isCompactViewport={false} />
      <RoleMenu threadId="thr_bare" projectId="proj_alpha" isCompactViewport={false} />
      {items.map(({ id, item }) => item && (
        <button key={id} data-action={id} title={item.detail} onClick={() => void item.run({ requestRename() {} })}>
          {item.label}
        </button>
      ))}
      <List activeThreadId={null} activeProjectId={null} isCompactViewport={false} {...listViewport()} onNavigate={() => {}} />
    </>;
  }
  return renderSlot({ component: Page }, {}, {
    pluginId: "oxi-thread-list",
    sidebarThreads: { threads, projects: [makePluginProject({ id: "proj_alpha", name: "Alpha" })] },
    sdk: {
      threads: {
        events: { list: sdkResult([]) },
        get: sdkResult({
          ...failed, environmentId: failed.environment!.id, deletedAt: null, visibility: "visible",
          environment: { id: failed.environment!.id, projectId: "proj_alpha", hostId: laptop.id },
        }),
      },
      plugins: {
        callRpc: async ({ method, outputSchema }) => outputSchema.parse(
          method === "native.threadRecovery"
            ? { state: "absent" }
            : { config: { enabled: true, hosts: { host_laptop: { kind: "local" }, host_server: { kind: "primary" } } } },
        ),
      },
    },
    rpc: {
      listPreferences: () => ({
        preferences: { ...defaultPreferences(), organizationMode: "project", projectMachineGrouping: true },
      }),
      setPreference: (input: unknown) => input,
      listRoles: () => ({ roles: { thr_failed: "conductor" }, threadIds: ["thr_failed"] }),
    },
  });
}

/** Everything a person can see or hear on the page. */
function texts() {
  const found: string[] = [];
  for (const element of document.body.querySelectorAll("*")) {
    for (const name of ["aria-label", "title", "placeholder", "alt"]) {
      const value = element.getAttribute(name);
      if (value) found.push(value);
    }
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) found.push(node.textContent);
    }
  }
  return found;
}
const russianTexts = () => texts().filter((text) => cyrillic.test(text));

async function openMenu(button: HTMLElement) {
  fireEvent.keyDown(button, { key: "Enter" });
  return screen.findByRole("menu");
}
const action = (id: string) => document.querySelector<HTMLButtonElement>(`[data-action="${id}"]`)!;
const ready = () => waitFor(() => {
  expect(screen.getAllByText("Bare").length).toBeGreaterThan(0);
  expect(document.querySelectorAll("[data-project-machine-group]")).toHaveLength(3);
  expect(document.querySelector('[role="img"][aria-label*="Laptop"]')).toBeTruthy();
  expect(document.querySelector('button[data-thread-role="conductor"]:not([disabled])')).toBeTruthy();
});

beforeEach(() => browser("en-US"));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetPreferencesSyncForTest();
  resetRolesSyncForTest();
  setPreferencesMirrorStorageForTest(undefined);
  localStorage.clear();
  Reflect.deleteProperty(window, "oxiUnsavedUiLanguage");
});

it.each([["ru-RU", "Дирижёр"], ["ru", "Дирижёр"], ["en-US", "Conductor"], ["de-DE", "Conductor"]])(
  "follows a %s browser and saves nothing",
  async (language, role) => {
    browser(language);
    renderEverything();
    await ready();
    expect(document.querySelector('button[data-thread-role="conductor"]')!.textContent).toBe(role);
    expect(localStorage.getItem(UI_LANGUAGE_KEY)).toBeNull();
  },
);

it("shows no Russian on the English page, in its menus, dialogs and messages", async () => {
  const shown = [vi.spyOn(toast, "success"), vi.spyOn(toast, "warning"), vi.spyOn(toast, "error")];
  renderEverything();
  await ready();
  expect(screen.getByRole("button", { name: "Collapse machine No machine" })).toBeTruthy();
  expect(texts()).toContain("Conductor · Local computer · Laptop · Error");
  expect(texts()).toContain("Main server · Server · Has failed or stopped child sessions");
  expect(russianTexts()).toEqual([]);

  for (const role of ["conductor", "none"]) {
    const trigger = document.querySelector<HTMLElement>(`button[data-thread-role="${role}"]`)!;
    const menu = await openMenu(trigger);
    expect(within(menu).getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(
      ["Regular", "Orchestrator", "Conductor"].map((name) =>
        name === (role === "none" ? "Regular" : "Conductor") ? `${name}✓` : name),
    );
    expect(russianTexts()).toEqual([]);
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  }

  fireEvent.click(action("restart-session"));
  await screen.findByText("Restart the session?");
  expect(russianTexts()).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  fireEvent.click(action("check-executor-admission"));
  await screen.findByText(copy.en.admission.results.absent);
  expect(russianTexts()).toEqual([]);
  // The open report follows the language too.
  act(() => chosenInAnotherPlugin("ru"));
  expect(screen.getByText(copy.ru.admission.results.absent)).toBeTruthy();
  act(() => chosenInAnotherPlugin("en"));
  fireEvent.click(screen.getByText("Close"));

  for (const recovery of ["sent", "failed", "unconfirmed"] as const) reportRestartOutcome({ ok: true, recovery });
  reportRestartOutcome({ ok: false, reason: "stop-failed" });
  for (const delivery of ["sent", "queued", "host-offline", "unconfirmed"] as const) {
    reportRolePromptOutcome({ ok: true, role: "conductor", delivery });
  }
  reportRolePromptOutcome({ ok: false, reason: "thread-busy" });
  const messages = shown.flatMap((spy) => spy.mock.calls.map(([message]) => String(message)));
  expect(messages).toHaveLength(9);
  expect(messages.filter((message) => cyrillic.test(message))).toEqual([]);
});

describe("a choice of the language", () => {
  const role = () => document.querySelector('button[data-thread-role="conductor"]')!.textContent;
  const continueLabel = () => action("continue-header").textContent;

  it("is made in the list menu, saved for all plugins and applied at once", async () => {
    renderEverything();
    await ready();
    const heard = vi.fn();
    window.addEventListener(UI_LANGUAGE_KEY, heard);
    const menu = await openMenu(screen.getAllByRole("button", { name: /actions$/ })[0]!);
    fireEvent.keyDown(within(menu).getByRole("menuitem", { name: "Language" }), { key: "ArrowRight" });
    const russian = await screen.findByRole("menuitemradio", { name: "RU" });
    expect(russian.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(russian);
    expect(russian.getAttribute("aria-checked")).toBe("true");
    expect(within(menu).getByRole("menuitem", { name: "Язык" })).toBeTruthy();
    expect(localStorage.getItem(UI_LANGUAGE_KEY)).toBe("ru");
    expect(heard).toHaveBeenCalledTimes(1);
    expect(role()).toBe("Дирижёр");
    expect(continueLabel()).toBe("Продолжить");
    expect(texts()).toContain("Свернуть машину Без машины");
    window.removeEventListener(UI_LANGUAGE_KEY, heard);
  });

  it("made in another plugin of this tab shows without a reload", async () => {
    renderEverything();
    await ready();
    expect(continueLabel()).toBe("Continue");
    act(() => chosenInAnotherPlugin("ru"));
    expect([role(), continueLabel(), action("restart-session").textContent]).toEqual(
      ["Дирижёр", "Продолжить", "Перезапустить сессию"],
    );
    act(() => chosenInAnotherPlugin("en"));
    expect(russianTexts()).toEqual([]);
  });

  it("made in another tab shows without a reload", async () => {
    renderEverything();
    await ready();
    localStorage.setItem(UI_LANGUAGE_KEY, "ru");
    expect(role()).toBe("Conductor");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: UI_LANGUAGE_KEY })); });
    expect(role()).toBe("Дирижёр");
  });

  it("holds and reaches the other plugins when the browser refuses to store it", () => {
    const denied = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
    localStorage.removeItem(UI_LANGUAGE_KEY);
    const changed = vi.fn();
    const stop = subscribeUiLanguage(changed);
    saveUiLanguage("ru");
    expect([readUiLanguage(), changed.mock.calls.length]).toEqual(["ru", 1]);
    // The value is on the window: a plugin that opens later finds it too.
    expect(Reflect.get(window, "oxiUnsavedUiLanguage")).toBe("ru");
    stop();
    denied.mockRestore();
    saveUiLanguage("en");
    expect([readUiLanguage(), changed.mock.calls.length]).toEqual(["en", 1]);
    expect(localStorage.getItem(UI_LANGUAGE_KEY)).toBe("en");
    expect(Reflect.has(window, "oxiUnsavedUiLanguage")).toBe(false);
  });
});

it("has a full pair of texts: English without Russian, values kept in both", () => {
  const compare = (ru: unknown, en: unknown, path: string) => {
    if (typeof ru === "function" && typeof en === "function") {
      const [first, second] = [ru("Example 7"), en("Example 7")] as [string, string];
      expect([first, second].every((text) => text.includes("Example 7")), path).toBe(true);
      compare(first, second, path);
    } else if (typeof ru === "string" && typeof en === "string") {
      expect(cyrillic.test(ru), path).toBe(true);
      expect(cyrillic.test(en) || !en.trim(), path).toBe(false);
    } else {
      expect(Object.keys(en as object), path).toEqual(Object.keys(ru as object));
      for (const key of Object.keys(ru as object)) {
        compare((ru as Record<string, unknown>)[key], (en as Record<string, unknown>)[key], `${path}.${key}`);
      }
    }
  };
  compare(copy.ru, copy.en, "copy");
});
