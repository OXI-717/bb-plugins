// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
const { call, composer } = vi.hoisted(() => ({ call: vi.fn(), composer: vi.fn() }));
const rpc = { call };
vi.mock("@get-bb/plugin-sdk/app", () => ({
  definePluginApp: (setup: unknown) => setup, useRpc: () => rpc, useRealtime: () => {}, experimental_Icon: () => null,
  useBbNavigate: () => ({ toThread: () => {}, toPluginPanel: () => {} }),
  experimental_NewThreadComposer: (props: unknown) => { composer(props); return <p>Composer</p>; },
}));
import { CatalogPage } from "./app";
import { copy } from "./copy";
import { CatalogDetailView } from "./detail";
import { audits, detail, list, now, tasks } from "./preview/language-fixture";
import { storageKey } from "./lib/filters";
import { creationPrompt } from "./lib/operations";
import { journalText, serverText } from "./lib/server-text";
import { UI_LANGUAGE_KEY, saveUiLanguage } from "./ui-language";

const russian = /[А-Яа-яЁё]/;
const browser = (language: string) => Object.defineProperty(navigator, "language", { configurable: true, value: language });
let answers: Record<string, (input: { key: string }) => unknown>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now });
  answers = {
    catalog_list: () => list, catalog_display_names: () => ({ hosts: [], projects: [] }), catalog_parent_status: () => ({ status: "ok" }),
    catalog_detail: ({ key }) => detail(key), catalog_audit_list: () => audits,
    catalog_search: () => ({ matches: [{ key: "ext_1", excerpt: "Совпадение по целевому треду" }, { key: "ext_2", excerpt: "Задание: …example…" }], unavailable: 1, checkedAt: now }),
    catalog_refresh: () => ({ refreshed: ["bb"], deferred: [] }),
    catalog_compose_context: () => ({ parentThreadId: "thr_parent", parentTitle: "", projectId: "proj_example" }),
    catalog_definition: () => ({ prompt: "Do it", targetThreadId: null, targetTitle: null, targetHost: null, kind: "script", nativeUrl: "/x",
      note: [copy.ru.server.promptRelay, copy.ru.server.promptFileUnavailable, copy.ru.server.targetUnavailable].join(" ") }),
  };
  call.mockImplementation(async (method: string, input: { key: string }) => {
    if (!answers[method]) throw new Error("Unexpected call: " + method);
    return answers[method](input);
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  browser("ru-RU");
  composer.mockReset();
  delete (globalThis as { oxiUnsavedUiLanguage?: string }).oxiUnsavedUiLanguage;
});

/** Everything a person can read or hear on the page. */
function texts(root: HTMLElement) {
  const found: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) found.push(walker.currentNode.textContent!);
  root.querySelectorAll("[aria-label],[title],[placeholder]").forEach(element =>
    found.push(...["aria-label", "title", "placeholder"].map(name => element.getAttribute(name) ?? "")));
  return found;
}
const noRussian = (root: HTMLElement) => expect(texts(root).filter(text => russian.test(text))).toEqual([]);
/** The list has arrived. A search by role is slow on a table of this size. */
const listed = () => waitFor(() => expect(document.querySelector("table")).toBeTruthy());
const showSection = (state: string) => sessionStorage.setItem(storageKey, JSON.stringify({ query: "", source: "", scope: "", host: "", project: "", state }));

describe("the browser language", () => {
  it.each([["ru", "Автоматизации"], ["ru-RU", "Автоматизации"], ["en-US", "Automations"], ["de-DE", "Automations"]])("%s opens %s", async (language, title) => {
    browser(language);
    render(<CatalogPage />);
    expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
    expect(localStorage.length).toBe(0);
  });
});

describe("the English page", () => {
  beforeEach(() => { browser("de-DE"); });
  it.each(["", ...Object.keys(copy.en.list.views).filter(state => state !== "all")])("has no Russian in the section %j", async state => {
    showSection(state);
    const { container } = render(<CatalogPage />);
    await listed();
    noRussian(container);
    const next = screen.queryByText("Next");
    if (next) {
      fireEvent.click(next);
      noRussian(container);
    }
  });
  it("has no Russian while searching, creating and updating", async () => {
    showSection("current");
    const { container } = render(<CatalogPage />);
    await listed();
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
    fireEvent.click(screen.getByRole("button", { name: "Update BB" }));
    expect(await screen.findByText("BB data is updated.")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Search automations" }), { target: { value: "example" } });
    expect(await screen.findByText("Matches the target thread")).toBeTruthy();
    expect(screen.getByText("Prompt: …example…")).toBeTruthy();
    expect(screen.getByText(/^The prompt text of 1 BB entry is/)).toBeTruthy();
    noRussian(container);
  });
  // The journal has its own test and is the same on every card.
  it.each([0, 1, 2, 3])("has no Russian on any card, whatever the state, schedule or warning (part %i)", async part => {
    answers.catalog_audit_list = () => ({ records: [], total: 0 });
    for (const { key } of tasks.filter((_, index) => index % 4 === part)) {
      const { container } = render(<CatalogDetailView taskKey={key} onBack={() => {}} />);
      await screen.findByText("Technical details");
      await screen.findByText(/^No audit records yet/);
      noRussian(container);
      const remove = screen.queryByText(/^Delete (from BB|the outdated entry from the catalog)$/);
      if (remove) {
        fireEvent.click(remove);
        noRussian(container);
      }
      cleanup();
    }
  });
  it("has no Russian in the audit journal and its form", async () => {
    const page = render(<CatalogPage subPath="audits" />);
    await screen.findByText("Disabled from the catalog");
    noRussian(page.container);
    page.rerender(<CatalogPage subPath="audits/ext_1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Add a record" }));
    noRussian(page.container);
  });
  it.each(["archived", "missing", "unavailable"])("has no Russian when the parent thread is %s", async status => {
    answers.catalog_parent_status = () => ({ status });
    const { container } = render(<CatalogPage />);
    await screen.findByRole("link", { name: "Open the plugin settings" });
    noRussian(container);
  });
  it("shows a refusal of the server in English", async () => {
    answers.catalog_refresh = () => { throw new Error(copy.ru.server.sourceNotConnected); };
    const { container } = render(<CatalogPage />);
    await listed();
    fireEvent.click(screen.getByRole("button", { name: "Update BB" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not read BB: The BB source is not connected to the catalog");
    noRussian(container);
  });
  it.each([["reviewed", ["Reviewed", "Resolved"]], ["closed", ["Resolved"]]])("keeps marked and closed entries apart: %s", async (state, labels) => {
    showSection(state);
    render(<CatalogPage />);
    const rows = (await screen.findAllByRole("row")).slice(1).map(row => row.textContent!);
    expect(rows).toHaveLength(labels.length);
    for (const label of labels) expect(rows.filter(text => text.includes(label))).toHaveLength(1);
  });
});

describe("a change of the language", () => {
  it("applies at once from the page, from another plugin and from another tab, and is remembered", async () => {
    const { unmount } = render(<CatalogPage />);
    await listed();
    fireEvent.click(screen.getByRole("button", { name: "EN" }));
    expect(screen.getByRole("heading", { name: "Automations" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "EN" }).getAttribute("aria-pressed")).toBe("true");
    act(() => saveUiLanguage("ru"));
    expect(screen.getByRole("heading", { name: "Автоматизации" })).toBeTruthy();
    localStorage.setItem(UI_LANGUAGE_KEY, "en");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: UI_LANGUAGE_KEY })); });
    expect(screen.getByRole("heading", { name: "Automations" })).toBeTruthy();
    unmount();
    render(<CatalogPage />);
    expect(await screen.findByRole("heading", { name: "Automations" })).toBeTruthy();
  });
  it("works until the page is closed when the browser refuses to store the choice", async () => {
    render(<CatalogPage />);
    await listed();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
    fireEvent.click(screen.getByRole("button", { name: "EN" }));
    expect(screen.getByRole("heading", { name: "Automations" })).toBeTruthy();
  });
  it("translates a message that is already on the screen", async () => {
    render(<CatalogPage />);
    await listed();
    fireEvent.click(screen.getByRole("button", { name: "Обновить BB" }));
    expect(await screen.findByText("Данные BB обновлены.")).toBeTruthy();
    act(() => saveUiLanguage("en"));
    expect(screen.getByText("BB data is updated.")).toBeTruthy();
  });
  it("renames an open draft, but keeps the typed name, the request and the saved draft", async () => {
    render(<CatalogDetailView taskKey="ext_3" onBack={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Разобрать с агентом" }));
    await screen.findByText("Composer");
    const before = composer.mock.lastCall![0];
    const name = screen.getByRole("textbox") as HTMLInputElement;
    expect(name.value).toBe("Разбор · Example task");
    act(() => saveUiLanguage("en"));
    expect(name.value).toBe("Review · Example task");
    expect(screen.getByText(/placed under “Automation catalog”/)).toBeTruthy();
    fireEvent.change(name, { target: { value: "" } });
    expect(name.value).toBe("");
    fireEvent.change(name, { target: { value: "My name" } });
    act(() => saveUiLanguage("ru"));
    expect(name.value).toBe("My name");
    expect(screen.getByRole("heading", { name: "Разбор · Example task" })).toBeTruthy();
    const after = composer.mock.lastCall![0];
    expect([after.draftKey, after.initialPrompt]).toEqual([before.draftKey, before.initialPrompt]);
  });
});

it("sends an agent the same request from both languages", async () => {
  async function requests(language: "ru" | "en") {
    localStorage.setItem(UI_LANGUAGE_KEY, language);
    composer.mockClear();
    const text = copy[language].detail;
    const drafts: [ReactElement, string | RegExp][] = [
      [<CatalogPage />, /^(Разобрать проблемы|Review problems) \(\d+\)$/],
      ...[text.reviewWithAgent, text.setupWithAgent, text.prepareStop].map((name): [ReactElement, string] =>
        [<CatalogDetailView taskKey="ext_3" onBack={() => {}} />, name]),
    ];
    for (const [view, name] of drafts) {
      render(view);
      await waitFor(() => expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole("button", { name }));
      await screen.findByText("Composer");
      cleanup();
    }
    return new Map(composer.mock.calls.map(([props]) => [props.draftKey, props.initialPrompt]));
  }
  const ru = await requests("ru");
  expect(ru.size).toBe(4);
  expect(await requests("en")).toEqual(ru);
  expect([...ru.values()].join("\n")).toContain('"problem": "Последний запуск завершился ошибкой"');
  expect(creationPrompt("server", "team")).toContain("Где запускать: Серверная автоматизация.");
});

describe("the dictionary", () => {
  function leaves(value: unknown, path = ""): [string, string][] {
    if (typeof value === "string") return [[path, value]];
    // Every builder takes names and numbers; one takes a schedule and is checked apart.
    if (typeof value === "function") return path === ".schedule.every" ? [] : [[path, String(value(1, 2, 3))]];
    return Object.entries(value as object).flatMap(([key, item]) => leaves(item, path + "." + key));
  }
  it("has no Russian in the English half and nothing empty", () => {
    expect(leaves(copy.en).filter(([, text]) => russian.test(text) || !text)).toEqual([]);
    expect(copy.en.schedule.every("1h 30min")).toBe("Every 1 h 30 min");
  });
  it("counts and names months in English", () => {
    expect(copy.en.detail.range(1, 1, 1)).toBe("1–1 of 1 entry");
    expect(copy.en.detail.range(1, 25, 40)).toBe("1–25 of 40 entries");
    expect(copy.en.schedule.month(3)).toBe("March");
  });
  it("translates every text of the server and leaves the words of people alone", () => {
    for (const [key, text] of Object.entries(copy.ru.server)) {
      expect(serverText(copy.en, "Error: " + text)).toBe("Error: " + copy.en.server[key as keyof typeof copy.en.server]);
      expect(serverText(copy.ru, text)).toBe(text);
    }
    expect(journalText(copy.en, "Отключено через каталог")).toBe("Disabled from the catalog");
    expect(journalText(copy.en, "Отключено через каталог вчера")).toBe("Отключено через каталог вчера");
  });
  it("knows the fixed Russian words of the collectors", () => {
    const scripts = ["catalog_collect.py", "catalog_compliance.py"].map(name => readFileSync("scripts/" + name, "utf8")).join("\n");
    const { unknownHost, oneOffSchedule, oneOffName, launchdDisabled } = copy.ru.collected;
    for (const text of [unknownHost, oneOffSchedule, oneOffName, launchdDisabled]) expect(scripts).toContain("'" + text + "'");
  });
});
