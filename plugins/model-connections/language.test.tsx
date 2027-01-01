// @vitest-environment jsdom
import { useState, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type {
  ExperimentalProviderModelPickerValue,
  NewThreadComposerProps,
  PluginThreadHeaderActionProps,
} from "@get-bb/plugin-sdk/app";
import { classifyConnections } from "./catalog";
import { copy } from "./copy";
import { connectionDetail, serverText } from "./server-text";
import { UI_LANGUAGE_KEY, saveUiLanguage } from "./ui-language";
import plugin, { ConnectionsPanel } from "./app";

const state = vi.hoisted(() => ({
  call: vi.fn(),
  toThread: vi.fn(),
  openThreadPanel: vi.fn(),
  composer: null as { initialPrompt?: string; draftKey?: string } | null,
}));

// BB hands out one client for the life of the page. A new object on every
// render would reload the list again and again and drop the chosen connection.
const client = {
  call: (method: string, input?: unknown) => state.call(method, input),
};

vi.mock("@get-bb/plugin-sdk/app", () => ({
  definePluginApp: (setup: unknown) => setup,
  useRpc: () => client,
  useBbNavigate: () => ({
    toThread: state.toThread,
    openThreadPanel: state.openThreadPanel,
  }),
  experimental_Icon: ({
    name,
    "aria-hidden": hidden,
  }: {
    name: string;
    "aria-hidden"?: boolean;
  }) => <span data-icon={name} aria-hidden={hidden} />,
  experimental_ProviderIcon: () => null,
  experimental_ProviderModelPicker: ({
    value,
    onChange,
  }: {
    value: ExperimentalProviderModelPickerValue;
    onChange: (value: ExperimentalProviderModelPickerValue) => void;
  }) => (
    <div>
      <button
        type="button"
        onClick={() =>
          onChange({ ...value, model: "test-model", serviceTier: "default" })
        }
      >
        Choose test model
      </button>
      <button
        type="button"
        onClick={() =>
          onChange({ ...value, model: "test-model", serviceTier: "fast" })
        }
      >
        Choose fast model
      </button>
    </div>
  ),
  experimental_NewThreadComposer: ({
    onSubmit,
    defaultProviderId,
    defaultModel,
    initialPrompt,
    draftKey,
  }: NewThreadComposerProps) => {
    const [submitError, setSubmitError] = useState("");
    const [draft, setDraft] = useState("");
    state.composer = { initialPrompt, draftKey };
    return (
      <div>
        <p data-testid="composer-prompt">{initialPrompt}</p>
        <textarea
          aria-label="Draft"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        {submitError ? <p role="alert">{submitError}</p> : null}
        <button
          type="button"
          onClick={() => {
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
                environment: {
                  type: "reuse",
                  environmentId: "environment-one",
                },
                input: [{ type: "text", text: "User draft", mentions: [] }],
              }),
            ).catch((cause: unknown) => {
              setSubmitError(
                cause instanceof Error ? cause.message : String(cause),
              );
            });
          }}
        >
          Submit new thread
        </button>
      </div>
    );
  },
}));

const russian = /[А-Яа-яЁё]/;
const browser = (language: string) =>
  Object.defineProperty(navigator, "language", {
    configurable: true,
    value: language,
  });

const words = (root: Element): string[] =>
  Array.from(root.querySelectorAll("*")).flatMap((element) =>
    [
      element.getAttribute("aria-label"),
      element.getAttribute("title"),
      element.getAttribute("placeholder"),
      ...Array.from(element.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent),
    ].filter((text): text is string => Boolean(text)),
  );

const snapshot = (overrides?: {
  poolAvailable?: boolean;
  connections?: ReturnType<typeof classifyConnections>;
}) => ({
  hostId: "host-one",
  hosts: [
    { id: "host-one", name: "Test machine" },
    { id: "host-two", name: "Second machine" },
  ],
  environmentId: "environment-one",
  projectId: "project-one",
  currentProviderId: "codex",
  poolAvailable: overrides?.poolAvailable ?? true,
  connections:
    overrides?.connections ??
    classifyConnections(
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
        {
          id: "claude-code",
          name: "Claude Code",
          available: true,
          logoUrl: null,
          icon: "Bot",
        },
        {
          id: "pi",
          name: "Pi",
          available: true,
          logoUrl: null,
          icon: "Bot",
        },
        {
          id: "acp-grok",
          name: "Grok",
          available: true,
          logoUrl: null,
          icon: "Bot",
        },
      ],
      new Map([
        ["codex", "ready"],
        ["acp-cursor", "ready"],
        ["claude-code", "ready"],
        ["pi", "not_installed"],
        ["acp-grok", "unauthenticated"],
      ]),
      {
        routing: { codex: true, claude: false },
        accounts: [{ provider: "codex", enabled: true }],
      },
      ["claude-code"],
      null,
    ),
});

function renderHeader(isCompactViewport: boolean) {
  let Header: ComponentType<PluginThreadHeaderActionProps> | undefined;
  const slots = new Proxy(
    {},
    {
      get: (_, slot) => (registration: { component: typeof Header }) => {
        if (slot === "experimental_threadHeaderAction")
          Header = registration.component;
      },
    },
  );
  (plugin as unknown as (app: unknown) => void)({ slots, composer: { customize: () => {} } });
  if (!Header) throw Error("the header button is not registered");
  return render(
    <Header
      threadId="thread-one"
      projectId="project-one"
      isCompactViewport={isCompactViewport}
    />,
  );
}

beforeEach(() => {
  localStorage.clear();
  delete (globalThis as { oxiUnsavedUiLanguage?: string }).oxiUnsavedUiLanguage;
  browser("ru-RU");
  state.composer = null;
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

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete (globalThis as { oxiUnsavedUiLanguage?: string }).oxiUnsavedUiLanguage;
  browser("ru-RU");
  vi.restoreAllMocks();
});

describe("an English page", () => {
  it.each(["en-US", "de-DE"])(
    "follows non-Russian browser %s with no Cyrillic in main, choice and create views",
    async (browserLocale) => {
      browser(browserLocale);
      const { container } = render(<ConnectionsPanel showRepositoryLink />);
      await screen.findByRole("heading", { name: /Local connections/ });
      expect(
        container.querySelector("section")?.getAttribute("lang"),
      ).toBe("en");
      expect(words(container).filter((text) => russian.test(text))).toEqual([]);

      fireEvent.click(screen.getByRole("button", { name: /^Cursor/ }));
      fireEvent.click(screen.getByText("Choose test model"));
      expect(words(container).filter((text) => russian.test(text))).toEqual([]);

      fireEvent.click(screen.getByRole("button", { name: "Create thread" }));
      await screen.findByRole("heading", { name: "New thread" });
      expect(words(container).filter((text) => russian.test(text))).toEqual([]);
    },
  );

  it("has no Cyrillic in thread panel states: apply, speed mode, notice, errors, loading, empty and pool unavailable", async () => {
    browser("de-DE");
    const first = render(<ConnectionsPanel threadId="thread-one" />);
    await screen.findByRole("button", { name: /^Codex/ });
    fireEvent.click(screen.getByRole("button", { name: /^Codex/ }));
    fireEvent.click(screen.getByText("Choose fast model"));
    expect(
      screen.getByText(
        "The selected speed mode can be used when creating a new thread.",
      ),
    ).toBeTruthy();
    expect(
      words(first.container).filter((text) => russian.test(text)),
    ).toEqual([]);

    fireEvent.click(screen.getByText("Choose test model"));
    fireEvent.click(
      screen.getByRole("button", { name: "Apply from the next turn" }),
    );
    await screen.findByText(
      "Model selected. It will apply from the next turn.",
    );
    expect(
      words(first.container).filter((text) => russian.test(text)),
    ).toEqual([]);

    state.call.mockImplementationOnce(async () => {
      throw Error("apply failed");
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Apply from the next turn" }),
    );
    await screen.findByText(
      "Could not apply the selection. Refresh connections and check the model.",
    );
    expect(
      words(first.container).filter((text) => russian.test(text)),
    ).toEqual([]);

    state.call.mockImplementationOnce(async () => {
      throw Error("visibility failed");
    });
    fireEvent.click(screen.getByRole("button", { name: "Hide Cursor" }));
    await screen.findByText("Could not save connection visibility.");
    expect(
      words(first.container).filter((text) => russian.test(text)),
    ).toEqual([]);

    fireEvent.click(
      screen.getByRole("button", { name: "Continue in a new thread" }),
    );
    await screen.findByRole("heading", { name: "Continue in a new thread" });
    state.call.mockImplementationOnce(async () => {
      throw Error("Подключение изменилось. Обновите список");
    });
    fireEvent.click(screen.getByText("Submit new thread"));
    await screen.findByText("Connection changed. Refresh the list");
    expect(
      words(first.container).filter((text) => russian.test(text)),
    ).toEqual([]);
    first.unmount();

    state.call.mockImplementationOnce(() => new Promise(() => {}));
    const loading = render(<ConnectionsPanel showRepositoryLink />);
    expect(screen.getByText("Checking connections…")).toBeTruthy();
    expect(
      words(loading.container).filter((text) => russian.test(text)),
    ).toEqual([]);
    loading.unmount();

    state.call.mockImplementationOnce(async () => ({
      ...snapshot({ poolAvailable: false, connections: [] }),
    }));
    const empty = render(<ConnectionsPanel showRepositoryLink />);
    await screen.findByText(
      "The pool is currently unavailable. Its connections will not be shown as local.",
    );
    expect(screen.getAllByText("No matching connections")).toHaveLength(2);
    expect(
      words(empty.container).filter((text) => russian.test(text)),
    ).toEqual([]);
    empty.unmount();

    state.call.mockImplementationOnce(async () => {
      throw Error("offline");
    });
    const errored = render(<ConnectionsPanel showRepositoryLink />);
    await screen.findByText("Could not refresh connections. Please try again.");
    expect(
      words(errored.container).filter((text) => russian.test(text)),
    ).toEqual([]);
  });

  it("has no Cyrillic in a chat of an engine in the BB server", async () => {
    browser("en-US");
    const data = snapshot();
    state.call.mockImplementation(async () => ({
      ...data,
      environmentId: null,
      connections: data.connections.map((row) =>
        row.id === "codex" ? { ...row, placement: "server" } : row,
      ),
    }));
    const { container } = render(<ConnectionsPanel threadId="thread-one" />);
    await screen.findByRole("heading", { name: /In this chat/ });
    expect(screen.getByRole("heading", { name: /As a child chat/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Cursor/ }));
    expect(
      screen.getByText(
        "This engine works in a child chat on a machine. Create it here or ask the harness.",
      ),
    ).toBeTruthy();
    expect(words(container).filter((text) => russian.test(text))).toEqual([]);
  });

  it("keeps the thread header button identical and no wider in English", () => {
    for (const compact of [false, true]) {
      browser("ru-RU");
      const ruView = renderHeader(compact);
      const ruButton = screen.getByRole("button", {
        name: "OXI Model Connections",
      });
      const ruText = ruButton.textContent;
      ruView.unmount();

      browser("en-US");
      const enView = renderHeader(compact);
      const enButton = screen.getByRole("button", {
        name: "OXI Model Connections",
      });
      expect(enButton.textContent).toBe(ruText);
      expect(
        words(enView.container).filter((text) => russian.test(text)),
      ).toEqual([]);
      enView.unmount();
    }
  });
});

describe("a Russian page", () => {
  it("keeps the previous Russian interface texts", async () => {
    browser("ru-RU");
    render(<ConnectionsPanel showRepositoryLink />);
    await screen.findByRole("heading", { name: /Локальные подключения/ });
    expect(screen.getByRole("heading", { name: /Pooler/ })).toBeTruthy();
    expect(
      screen.getByText("Выберите подключение и модель"),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Звезда на GitHub" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Обновить подключения" }),
    ).toBeTruthy();
    expect(screen.getByLabelText("Машина")).toBeTruthy();
    expect(screen.getByPlaceholderText("Найти подключение…")).toBeTruthy();
    expect(screen.getByText(/Скрытые и недоступные/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^Codex/ }).textContent,
    ).toContain("Через пул · Текущий движок");
    expect(
      screen.getByRole("button", { name: /^Cursor/ }).textContent,
    ).toContain("Локальная авторизация");
    expect(
      screen.getByRole("button", { name: "Скрыть Cursor" }).getAttribute("title"),
    ).toBe("Скрыть только в этом выборщике");
  });
});

describe("the choice of the language", () => {
  it("applies at once from the switch, from another plugin and from another tab, and is remembered", async () => {
    const { unmount } = render(<ConnectionsPanel showRepositoryLink />);
    await screen.findByRole("heading", { name: /Локальные подключения/ });

    fireEvent.click(screen.getByRole("button", { name: "EN" }));
    expect(
      screen.getByRole("heading", { name: /Local connections/ }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "EN" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(localStorage.getItem(UI_LANGUAGE_KEY)).toBe("en");

    act(() => saveUiLanguage("ru"));
    expect(
      screen.getByRole("heading", { name: /Локальные подключения/ }),
    ).toBeTruthy();

    localStorage.setItem(UI_LANGUAGE_KEY, "en");
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: UI_LANGUAGE_KEY }),
      );
    });
    expect(
      screen.getByRole("heading", { name: /Local connections/ }),
    ).toBeTruthy();

    unmount();
    render(<ConnectionsPanel showRepositoryLink />);
    await screen.findByRole("heading", { name: /Local connections/ });
  });

  it("works until the page is closed when the browser refuses to store the choice", async () => {
    render(<ConnectionsPanel showRepositoryLink />);
    await screen.findByRole("heading", { name: /Локальные подключения/ });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    fireEvent.click(screen.getByRole("button", { name: "EN" }));
    expect(
      screen.getByRole("heading", { name: /Local connections/ }),
    ).toBeTruthy();
  });

  it("translates visible notices, errors and details live while keeping search query and agent prompt", async () => {
    render(<ConnectionsPanel threadId="thread-one" />);
    fireEvent.click(await screen.findByRole("button", { name: /^Codex/ }));
    fireEvent.click(screen.getByText("Choose test model"));
    fireEvent.click(
      screen.getByRole("button", { name: "Применить со следующего хода" }),
    );
    await screen.findByText(
      "Модель выбрана. Она применится со следующего хода.",
    );

    const search = screen.getByLabelText("Найти подключение");
    fireEvent.change(search, { target: { value: "Codex" } });

    const requests = state.call.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "EN" }));
    expect(
      screen.getByText("Model selected. It will apply from the next turn."),
    ).toBeTruthy();
    expect((screen.getByLabelText("Find connection") as HTMLInputElement).value).toBe(
      "Codex",
    );
    expect(
      screen.getByRole("button", { name: /^Codex/ }).textContent,
    ).toContain("Via pool · Current engine");
    // The chosen connection and model survive the switch.
    expect(
      screen
        .getByRole("button", { name: /^Codex/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      (
        screen.getByRole("button", {
          name: "Apply from the next turn",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);

    fireEvent.click(
      screen.getByRole("button", { name: "Continue in a new thread" }),
    );
    await screen.findByRole("heading", { name: "Continue in a new thread" });
    const before = { ...state.composer };
    fireEvent.change(screen.getByLabelText("Draft"), {
      target: { value: "Unsent text" },
    });
    fireEvent.click(screen.getByRole("button", { name: "RU" }));
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Продолжить в новом треде" }),
      ).toBeTruthy(),
    );
    expect(state.composer).toEqual(before);
    // The form is the same one, not a new one with the same settings.
    expect((screen.getByLabelText("Draft") as HTMLTextAreaElement).value).toBe(
      "Unsent text",
    );
    expect(state.call.mock.calls).toHaveLength(requests);
    expect(before.initialPrompt).toContain("@thread:thread-one");
  });
});

describe("server texts and detail codes", () => {
  it("has no Russian left among the English texts", () => {
    expect(JSON.stringify(copy.en)).not.toMatch(russian);
  });

  it("translates a server error that is one of ours", () => {
    expect(serverText(copy.en, "Подключение не найдено")).toBe(
      "Connection not found",
    );
    expect(
      serverText(copy.en, "BB не ответил за 20 секунд. Повторите попытку"),
    ).toBe("BB did not respond within 20 seconds. Please try again");
    expect(serverText(copy.ru, "Подключение не найдено")).toBe(
      "Подключение не найдено",
    );
  });

  it.each([
    "Проект «Тред недоступен» закрыт",
    "Host Через пул is offline",
    "Error: Подключение не найдено",
    "Через пул",
    "constructor",
    "",
  ])("leaves the foreign message %j as it is", (message) => {
    expect(serverText(copy.en, message)).toBe(message);
  });

  it("words the state of a connection with and without a code", () => {
    const detail = "Требуется вход";
    expect(
      connectionDetail(copy.en, { detail, detailCode: "loginRequired" }),
    ).toBe("Sign-in required");
    expect(connectionDetail(copy.en, { detail })).toBe("Sign-in required");
    expect(
      connectionDetail(copy.ru, { detail, detailCode: "loginRequired" }),
    ).toBe("Требуется вход");
  });

  it("keeps a foreign state even next to a code or around a known text", () => {
    expect(
      connectionDetail(copy.en, {
        detail: "Требуется вход в Через пул",
        detailCode: "loginRequired",
      }),
    ).toBe("Требуется вход в Через пул");
    expect(connectionDetail(copy.en, { detail: "Машина: Не установлен" })).toBe(
      "Машина: Не установлен",
    );
  });
});
