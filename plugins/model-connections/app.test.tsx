// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComponentType } from "react";
import type {
  ExperimentalProviderModelPickerValue,
  NewThreadComposerProps,
  PluginThreadHeaderActionProps,
} from "@get-bb/plugin-sdk/app";
import { classifyConnections } from "./catalog";
import { copy } from "./copy";
import plugin, { ConnectionsPanel } from "./app";
import { NARROW_HEADER_PX } from "./narrow-header";
const state = vi.hoisted(() => ({ call: vi.fn(), toThread: vi.fn(), openThreadPanel: vi.fn() }));
// The real BB client walks the input before sending and refuses anything JSON
// would drop or change. Without this check a mock accepts { hostId: undefined }.
function assertJsonInput(value: unknown, path = "$input"): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object") throw Error(`rpc input at ${path} is not a JSON value`);
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null)
    throw Error(`rpc input at ${path} must be a plain JSON object`);
  for (const [key, item] of Object.entries(value)) assertJsonInput(item, `${path}.${key}`);
}
const client = {
  call: async (method: string, input?: unknown) => {
    assertJsonInput(input ?? null);
    return state.call(method, input);
  },
};
vi.mock("@get-bb/plugin-sdk/app", () => ({
  definePluginApp: (setup: unknown) => setup,
  useRpc: () => client,
  useBbNavigate: () => ({ toThread: state.toThread, openThreadPanel: state.openThreadPanel }),
  experimental_Icon: ({ name, "aria-hidden": hidden }: { name: string; "aria-hidden"?: boolean }) => (
    <span data-icon={name} aria-hidden={hidden} />
  ),
  experimental_ProviderIcon: () => null,
  experimental_ProviderModelPicker: ({
    value,
    onChange,
  }: {
    value: ExperimentalProviderModelPickerValue;
    onChange: (value: ExperimentalProviderModelPickerValue) => void;
  }) => (
    <button onClick={() => onChange({ ...value, model: "test-model" })}>
      Выбрать тестовую модель
    </button>
  ),
  experimental_NewThreadComposer: ({
    onSubmit,
    defaultProviderId,
    defaultModel,
    defaultEnvironment,
    initialPrompt,
  }: NewThreadComposerProps) => (
    <div data-testid="composer" data-environment={JSON.stringify(defaultEnvironment)}>
      <p>{initialPrompt}</p>
      <button
        onClick={() =>
          void Promise.resolve(
            onSubmit({
              projectId: "project-one",
              providerId: defaultProviderId!,
              model: defaultModel!,
              reasoningLevel: "medium",
              permissionMode: "auto",
              executionInputSources: {
                providerId: "explicit",
                model: "explicit",
                reasoningLevel: "explicit",
              },
              environment: { type: "reuse", environmentId: "environment-one" },
              input: [{ type: "text", text: "User draft", mentions: [] }],
            }),
          ).catch(() => {})
        }
      >
        Отправить новый тред
      </button>
    </div>
  ),
}));
const snapshot = () => ({
  hostId: "host-one",
  hosts: [{ id: "host-one", name: "Test machine" }],
  environmentId: "environment-one",
  projectId: "project-one",
  currentProviderId: "codex",
  poolAvailable: true,
  connections: classifyConnections(
    [
      {
        id: "codex",
        name: "Codex",
        available: true,
        logoUrl: null,
        icon: "Bot",
      },
      {
        id: "acp-cursor",
        name: "Cursor",
        available: true,
        logoUrl: null,
        icon: "Bot",
      },
      { id: "pi", name: "Pi", available: true, logoUrl: null, icon: "Bot" },
    ],
    new Map([
      ["codex", "ready"],
      ["acp-cursor", "ready"],
      ["pi", "not_installed"],
    ]),
    {
      routing: { codex: true },
      accounts: [{ provider: "codex", enabled: true }],
    },
    [],
    null,
  ),
});
beforeEach(() => {
  localStorage.clear();
  state.call.mockReset();
  state.toThread.mockReset();
  state.openThreadPanel.mockReset();
  state.call.mockImplementation(async (method: string) =>
    method === "catalog"
      ? snapshot()
      : method === "create"
        ? { threadId: "new-thread" }
        : { ok: true },
  );
});
afterEach(cleanup);
describe("separate model chooser", () => {
  it("retains the submitted request ID when the native draft is restored after remount", async () => {
    state.call.mockImplementation(async (method: string) =>
      method === "catalog"
        ? snapshot()
        : method === "create"
          ? Promise.reject(Error("reply lost"))
          : { ok: true },
    );
    const first = render(<ConnectionsPanel threadId="thread-one" />);
    async function submit() {
      fireEvent.click(await screen.findByRole("button", { name: /^Cursor/ }));
      fireEvent.click(screen.getByText("Выбрать тестовую модель"));
      fireEvent.click(screen.getByText("Продолжить в новом треде"));
      fireEvent.click(screen.getByText("Отправить новый тред"));
    }
    await submit();
    await waitFor(() =>
      expect(
        state.call.mock.calls.filter((x) => x[0] === "create"),
      ).toHaveLength(1),
    );
    const id = state.call.mock.calls.find((x) => x[0] === "create")?.[1]
      .requestId;
    first.unmount();
    render(<ConnectionsPanel threadId="thread-one" />);
    await submit();
    await waitFor(() =>
      expect(
        state.call.mock.calls.filter((x) => x[0] === "create"),
      ).toHaveLength(2),
    );
    expect(
      state.call.mock.calls.filter((x) => x[0] === "create")[1][1].requestId,
    ).toBe(id);
  });
  it("shows why a new thread was not created and clears it with the next attempt", async () => {
    let fail = true;
    state.call.mockImplementation(async (method: string) => {
      if (method === "catalog") return snapshot();
      if (method === "create" && fail) throw Error(copy.ru.server.threadTreeTooDeep);
      return method === "create" ? new Promise(() => {}) : { ok: true };
    });
    render(<ConnectionsPanel threadId="thread-one" />);
    const openForm = async () => {
      fireEvent.click(await screen.findByRole("button", { name: /^Cursor/ }));
      fireEvent.click(screen.getByText("Выбрать тестовую модель"));
      fireEvent.click(screen.getByText("Продолжить в новом треде"));
    };
    await openForm();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByText("Отправить новый тред"));
    expect((await screen.findByRole("alert")).textContent).toContain(copy.ru.server.threadTreeTooDeep);
    fireEvent.click(screen.getByText("EN"));
    expect(screen.getByRole("alert").textContent).toBe(`${copy.en.createFailed} ${copy.en.server.threadTreeTooDeep}`);
    fireEvent.click(screen.getByText("RU"));
    fireEvent.click(screen.getByText("← К подключениям"));
    fireEvent.click(screen.getByText("Продолжить в новом треде"));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByText("Отправить новый тред"));
    await screen.findByRole("alert");
    fail = false;
    fireEvent.click(screen.getByText("Отправить новый тред"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
  it("tells a pool that was too slow from one that is unavailable", async () => {
    state.call.mockImplementation(async () => ({ ...snapshot(), poolAvailable: false, poolTimedOut: true }));
    const slow = render(<ConnectionsPanel threadId="thread-one" />);
    await screen.findByText(copy.ru.poolTimeoutNotice);
    expect(screen.queryByText(copy.ru.poolUnavailableNotice)).toBeNull();
    slow.unmount();
    state.call.mockImplementation(async () => ({ ...snapshot(), poolAvailable: false }));
    render(<ConnectionsPanel threadId="thread-one" />);
    await screen.findByText(copy.ru.poolUnavailableNotice);
    expect(screen.queryByText(copy.ru.poolTimeoutNotice)).toBeNull();
  });
  it("separates local and pooled connections and collapses unavailable entries", async () => {
    render(<ConnectionsPanel threadId="thread-one" />);
    await screen.findByRole("heading", { name: /Локальные подключения/ });
    expect(screen.getByRole("heading", { name: /Pooler/ })).toBeTruthy();
    expect(screen.getByText(/Скрытые и недоступные/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^Pi/ }).hasAttribute("disabled"),
    ).toBe(true);
  });
  it("applies a selection without sending or creating a thread", async () => {
    render(<ConnectionsPanel threadId="thread-one" />);
    fireEvent.click(await screen.findByRole("button", { name: /^Codex/ }));
    fireEvent.click(screen.getByText("Выбрать тестовую модель"));
    fireEvent.click(screen.getByText("Применить со следующего хода"));
    await screen.findByText(
      "Модель выбрана. Она применится со следующего хода.",
    );
    expect(state.call).toHaveBeenCalledWith("apply", {
      threadId: "thread-one",
      providerId: "codex",
      model: "test-model",
      reasoningLevel: "medium",
      expectedGroup: "pool",
    });
    expect(state.call.mock.calls.some((x) => x[0] === "create")).toBe(false);
  });
  it("requires an explicit new-thread submission for a different engine", async () => {
    render(<ConnectionsPanel threadId="thread-one" />);
    fireEvent.click(await screen.findByRole("button", { name: /^Cursor/ }));
    fireEvent.click(screen.getByText("Выбрать тестовую модель"));
    expect(screen.queryByText("Применить со следующего хода")).toBeNull();
    fireEvent.click(screen.getByText("Продолжить в новом треде"));
    expect(state.call.mock.calls.some((x) => x[0] === "create")).toBe(false);
    expect(
      screen.getByText(/Continue the work from @thread:thread-one/),
    ).toBeTruthy();
    fireEvent.click(screen.getByText("Отправить новый тред"));
    await waitFor(() =>
      expect(state.toThread).toHaveBeenCalledWith("new-thread"),
    );
    expect(
      state.call.mock.calls.find((x) => x[0] === "create")?.[1],
    ).toMatchObject({
      expectedProviderId: "acp-cursor",
      expectedGroup: "local",
      sourceThreadId: "thread-one",
    });
  });
  it("Refresh performs a new read and shows errors instead of stale success", async () => {
    render(<ConnectionsPanel threadId="thread-one" />);
    await screen.findByRole("button", { name: /^Codex/ });
    state.call.mockRejectedValueOnce(Error("offline"));
    fireEvent.click(
      screen.getByRole("button", { name: "Обновить подключения" }),
    );
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: /^Codex/ })).toBeNull();
    expect(
      state.call.mock.calls.filter((x) => x[0] === "catalog"),
    ).toHaveLength(2);
  });
  it("requires a fresh selection after Refresh reclassifies a connection route", async () => {
    render(<ConnectionsPanel threadId="thread-one" />);
    fireEvent.click(await screen.findByRole("button", { name: /^Codex/ }));
    fireEvent.click(screen.getByText("Выбрать тестовую модель"));
    const changed = snapshot();
    changed.connections = changed.connections.map((row) =>
      row.id === "codex"
        ? { ...row, group: "local", detail: "Локальная авторизация" }
        : row,
    );
    state.call.mockImplementation(async (method: string) =>
      method === "catalog" ? changed : { ok: true },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Обновить подключения" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^Codex/ }).textContent,
      ).toContain("Локальная авторизация"),
    );
    expect(screen.queryByText("Применить со следующего хода")).toBeNull();
    expect(state.call.mock.calls.some((x) => x[0] === "apply")).toBe(false);
  });
  it("hiding affects chooser preferences only", async () => {
    render(<ConnectionsPanel threadId="thread-one" />);
    await screen.findByRole("button", { name: /^Codex/ });
    fireEvent.click(screen.getByRole("button", { name: "Скрыть Cursor" }));
    await waitFor(() =>
      expect(state.call).toHaveBeenCalledWith("visibility", {
        hostId: "host-one",
        providerId: "acp-cursor",
        hidden: true,
      }),
    );
    expect(
      state.call.mock.calls.some((x) => /disable|routing|bypass/.test(x[0])),
    ).toBe(false);
  });
});

describe("a provider that runs in the BB server", () => {
  const withServer = (environmentId: string | null, currentProviderId: string) => {
    const [row] = classifyConnections(
      [{ id: "server-engine", name: "Server agent", available: true, logoUrl: null, icon: "Bot", placement: "server", modelCount: 1 }],
      new Map(), null, [], null,
    );
    const base = snapshot();
    return { ...base, environmentId, currentProviderId, connections: [...base.connections, row!] };
  };
  const show = (data: object) =>
    state.call.mockImplementation(async (method: string) =>
      method === "catalog" ? data : method === "create" ? { threadId: "new-thread" } : { ok: true });
  const environment = () => JSON.parse(screen.getByTestId("composer").dataset.environment!);
  const hint = /не занимает машину/;
  const choose = async (name: RegExp) => {
    fireEvent.click(await screen.findByRole("button", { name }));
    fireEvent.click(screen.getByText("Выбрать тестовую модель"));
  };

  it("says where it runs and creates a thread without naming a machine", async () => {
    show(withServer(null, "codex"));
    render(<ConnectionsPanel projectId="project-one" />);
    await choose(/^Server agent.*Работает на сервере BB, не на машине/);
    expect(screen.getByText(hint)).toBeTruthy();
    fireEvent.click(screen.getByText("Создать тред"));
    expect(screen.getByText(hint)).toBeTruthy();
    expect(environment()).toEqual({ type: "project-default" });
    fireEvent.click(screen.getByText("Отправить новый тред"));
    await waitFor(() => expect(state.toThread).toHaveBeenCalledWith("new-thread"));
    expect(state.call.mock.calls.find((x) => x[0] === "create")?.[1])
      .toMatchObject({ expectedProviderId: "server-engine", expectedGroup: "local" });
  });
  it("keeps the environment of the source thread as the hint", async () => {
    show(withServer("environment-one", "codex"));
    render(<ConnectionsPanel threadId="thread-one" />);
    await choose(/^Server agent/);
    fireEvent.click(screen.getByText("Продолжить в новом треде"));
    expect(environment()).toEqual({ type: "reuse", environmentId: "environment-one" });
  });
  it("changes the model in its own thread and continues with another engine on a machine", async () => {
    show(withServer(null, "server-engine"));
    render(<ConnectionsPanel threadId="thread-one" />);
    await choose(/^Server agent/);
    fireEvent.click(screen.getByText("Применить со следующего хода"));
    await screen.findByText("Модель выбрана. Она применится со следующего хода.");
    expect(state.call).toHaveBeenCalledWith("apply", {
      threadId: "thread-one", providerId: "server-engine", model: "test-model", reasoningLevel: "medium", expectedGroup: "local",
    });
    await choose(/^Cursor/);
    expect(screen.queryByText(hint)).toBeNull();
    fireEvent.click(screen.getByText("Продолжить в новом треде"));
    expect(screen.queryByText(hint)).toBeNull();
    expect(environment()).toEqual({ type: "host", hostId: "host-one", workspace: { type: "unmanaged", path: null } });
  });
  const groups = () =>
    Array.from(document.querySelectorAll(".mc-group"), (group) => [
      group.querySelector("h3")!.firstChild!.textContent,
      Array.from(group.querySelectorAll("strong"), (name) => name.textContent),
    ]);
  const childHint = copy.ru.childChatHint;
  it("separates this chat from child chats in its own thread", async () => {
    show(withServer(null, "server-engine"));
    render(<ConnectionsPanel threadId="thread-one" />);
    await choose(/^Server agent/);
    expect(groups()).toEqual([
      ["Прямо в этом чате", ["Server agent"]],
      ["Дочерним чатом", ["Codex", "Cursor"]],
    ]);
    expect(screen.getByText(copy.ru.applyHint)).toBeTruthy();
    expect(screen.queryByText(childHint)).toBeNull();
    expect(screen.getByRole("button", { name: /^Codex/ }).textContent).toContain("Через пул");
    await choose(/^Codex/);
    expect(screen.getByText(childHint)).toBeTruthy();
    expect(screen.queryByText(copy.ru.otherEngineHint)).toBeNull();
    expect(screen.queryByText("Применить со следующего хода")).toBeNull();
  });
  it("does not promise a machine for a second engine in the BB server", async () => {
    const data = withServer(null, "server-engine");
    show({ ...data, connections: [...data.connections, { ...data.connections.at(-1)!, id: "server-two", name: "Second agent" }] });
    render(<ConnectionsPanel threadId="thread-one" />);
    await choose(/^Second agent/);
    expect(screen.queryByText(childHint)).toBeNull();
    expect(screen.getByText(copy.ru.otherEngineHint)).toBeTruthy();
    expect(screen.getByText(hint)).toBeTruthy();
  });
  it("keeps the local and Pooler groups in an ordinary thread", async () => {
    show(withServer("environment-one", "codex"));
    render(<ConnectionsPanel threadId="thread-one" />);
    await choose(/^Cursor/);
    expect(groups()).toEqual([
      ["Локальные подключения", ["Cursor", "Server agent"]],
      ["Pooler", ["Codex"]],
    ]);
    expect(screen.getByText(copy.ru.otherEngineHint)).toBeTruthy();
    expect(screen.queryByText(childHint)).toBeNull();
  });
});

describe("without a thread", () => {
  it.each([
    ["navigation panel", {}],
    ["new-thread panel", { projectId: "project-one" }],
    ["new-thread panel without a project", { projectId: null }],
  ])("loads connections before a machine is chosen: %s", async (_name, props) => {
    render(<ConnectionsPanel {...props} />);
    await screen.findByRole("button", { name: /^Codex/ });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(state.call.mock.calls).toEqual([["catalog", {}]]);
    expect(Object.keys(state.call.mock.calls[0]![1])).toEqual([]);
  });
  it("asks for the chosen machine and refreshes the same one", async () => {
    const two = {
      ...snapshot(),
      hosts: [
        { id: "host-one", name: "Test machine" },
        { id: "host-two", name: "Second machine" },
      ],
    };
    state.call.mockImplementation(async (_method: string, input: { hostId?: string }) =>
      ({ ...two, hostId: input.hostId ?? "host-one" }),
    );
    render(<ConnectionsPanel />);
    await screen.findByRole("button", { name: /^Codex/ });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "host-two" } });
    await waitFor(() => expect(state.call).toHaveBeenLastCalledWith("catalog", { hostId: "host-two" }));
    await screen.findByRole("button", { name: /^Codex/ });
    fireEvent.click(screen.getByRole("button", { name: "Обновить подключения" }));
    await waitFor(() => expect(state.call).toHaveBeenCalledTimes(3));
    expect(state.call).toHaveBeenLastCalledWith("catalog", { hostId: "host-two" });
  });
});

describe("repository link", () => {
  const name = "Звезда на GitHub";
  type Slot = "navPanel" | "threadPanelAction" | "experimental_newThreadPanelAction";
  function open(slot: Slot) {
    const views = new Map<string, React.ComponentType<Record<string, unknown>>>();
    const slots = new Proxy({}, {
      get: (_, key: string) => (options: { component: React.ComponentType<Record<string, unknown>> }) =>
        views.set(key, options.component),
    });
    (plugin as unknown as (app: unknown) => void)({ slots, composer: { customize: () => {} } });
    const View = views.get(slot)!;
    const props = {
      navPanel: { subPath: "" },
      threadPanelAction: { threadId: "thread-one" },
      experimental_newThreadPanelAction: { projectId: "project-one" },
    }[slot];
    return render(<View {...props} />);
  }
  const states = [
    ["regular", async () => snapshot(), /^Codex/],
    ["loading", () => new Promise(() => {}), "Проверяю подключения…"],
    ["error", async () => { throw Error("offline"); }, /Не удалось обновить подключения/],
    ["empty", async () => ({ ...snapshot(), connections: [] }), "Нет подходящих подключений"],
  ] as const;

  it.each(states)("ends the description under the title with one quiet link: %s", async (_state, catalog, text) => {
    state.call.mockImplementation(catalog);
    open("navPanel");
    await screen.findAllByText(text);
    const links = screen.getAllByRole("link", { name });
    expect(links).toHaveLength(1);
    const link = links[0]!;
    expect(link.getAttribute("href")).toBe("https://github.com/OXI-717/bb-plugins");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.textContent).toBe(name);
    expect(link.querySelectorAll("[aria-hidden=true]")).toHaveLength(2);
    expect(link.parentElement!.textContent).toBe(`Выберите подключение и модель ${name}`);
    expect(link.parentElement!.previousElementSibling?.tagName).toBe("H2");
  });

  it.each(
    (["threadPanelAction", "experimental_newThreadPanelAction"] as const).flatMap((slot) =>
      states.map(([state, catalog, text]) => ({ slot, state, catalog, text })),
    ),
  )("is absent from $slot: $state", async ({ slot, catalog, text }) => {
    state.call.mockImplementation(catalog);
    open(slot);
    await screen.findAllByText(text);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  it("leaves the new-thread form opened from the navigation panel", async () => {
    open("navPanel");
    fireEvent.click(await screen.findByRole("button", { name: /^Cursor/ }));
    expect(screen.getAllByRole("link", { name })).toHaveLength(1);
    fireEvent.click(screen.getByText("Выбрать тестовую модель"));
    fireEvent.click(screen.getByText("Создать тред"));
    await screen.findByText("Отправить новый тред");
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });
});

describe("thread header button", () => {
  const name = "OXI Model Connections";
  function header(isCompactViewport: boolean, Wrapper: "header" | "div" = "div") {
    let Header: ComponentType<PluginThreadHeaderActionProps> | undefined;
    const slots = new Proxy({}, {
      get: (_, slot) => (registration: { component: typeof Header }) => {
        if (slot === "experimental_threadHeaderAction") Header = registration.component;
      },
    });
    (plugin as unknown as (app: unknown) => void)({ slots, composer: { customize: () => {} } });
    if (!Header) throw Error("the header button is not registered");
    return render(<Wrapper><Header threadId="thread-one" projectId="project" isCompactViewport={isCompactViewport} /></Wrapper>);
  }

  it.each([
    { view: "an icon on a compact viewport", compact: true, text: "" },
    { view: "an icon with its label elsewhere", compact: false, text: name },
  ])("is $view, keeps its name and opens the panel", ({ compact, text }) => {
    header(compact);
    const button = screen.getByRole("button", { name });
    expect(button.getAttribute("aria-label")).toBe(name);
    expect(button.textContent).toBe(text);
    expect(button.querySelector('[data-icon="Layers"]')).not.toBeNull();
    fireEvent.click(button);
    expect(state.openThreadPanel).toHaveBeenCalledExactlyOnceWith({ actionId: "connections", title: name });
  });

  it("turns the label into an icon by the width of the header and stops watching at the end", () => {
    // jsdom has no layout. The header gets its width here, as BB sets it from outside.
    let width = NARROW_HEADER_PX;
    const observers: Array<{ observed: Element[]; stopped: boolean; notify: () => void }> = [];
    vi.stubGlobal("ResizeObserver", class {
      private readonly entry: (typeof observers)[number];
      constructor(notify: () => void) { observers.push(this.entry = { observed: [], stopped: false, notify }); }
      observe(target: Element) { this.entry.observed.push(target); }
      disconnect() { this.entry.stopped = true; }
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, this.tagName === "HEADER" ? width : 0, 48);
    });
    try {
      const { unmount } = header(false, "header");
      const button = screen.getByRole("button", { name });
      const resize = (next: number) => act(() => { width = next; observers.forEach(({ notify }) => notify()); });
      expect([button.textContent, button.title]).toEqual([name, ""]);
      // A header hidden for a moment says nothing about the room.
      resize(0);
      expect(button.textContent).toBe(name);
      resize(NARROW_HEADER_PX - 0.5);
      expect([button.textContent, button.title, button.getAttribute("aria-label")]).toEqual(["", name, name]);
      resize(NARROW_HEADER_PX);
      expect([button.textContent, button.title]).toEqual([name, ""]);
      expect(observers.map(({ observed, stopped }) => [observed.map(target => target.tagName), stopped])).toEqual([[["HEADER"], false]]);
      unmount();
      expect(observers[0]!.stopped).toBe(true);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
