// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
const { sdk } = vi.hoisted(() => ({ sdk: {threads: {
  getPluginMetadata: vi.fn(), updatePluginMetadata: vi.fn(),
}} }));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useSdk: () => sdk, definePluginApp: (factory: unknown) => factory,
}));
import app, { PermanentThread } from "./app.js";
import { copy } from "./copy.js";
import { saveUiLanguage, UI_LANGUAGE_KEY } from "./ui-language.js";

const CYRILLIC_RE = /[\u0400-\u04FF]/;
const originalLanguage = Object.getOwnPropertyDescriptor(Navigator.prototype, "language");
function setBrowserLanguage(lang: string) {
  Object.defineProperty(window.navigator, "language", { value: lang, configurable: true });
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  delete (globalThis as { oxiUnsavedUiLanguage?: unknown }).oxiUnsavedUiLanguage;
  if (originalLanguage) {
    Object.defineProperty(window.navigator, "language", originalLanguage);
  }
  sdk.threads.getPluginMetadata.mockReset();
  sdk.threads.updatePluginMetadata.mockReset();
});
it("a late focus refresh cannot undo the saved checkbox state", async () => {
  setBrowserLanguage("ru-RU");
  sdk.threads.getPluginMetadata.mockResolvedValueOnce({permanent: true});
  sdk.threads.updatePluginMetadata.mockResolvedValue({permanent: false});
  render(<PermanentThread threadId="thr_example" />);
  const checkbox = screen.getByRole("checkbox", {name: "Постоянный тред"}) as HTMLInputElement;
  await waitFor(() => expect(checkbox.checked).toBe(true));
  let finishRefresh!: (value: {permanent: boolean}) => void;
  sdk.threads.getPluginMetadata.mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
  fireEvent.focus(window);
  fireEvent.click(checkbox);
  await waitFor(() => expect(checkbox.checked).toBe(false));
  await act(async () => { finishRefresh({permanent: true}); });
  expect(checkbox.checked).toBe(false);
  expect(sdk.threads.updatePluginMetadata).toHaveBeenCalledWith({threadId: "thr_example", set: {permanent: false}});
});
it("registers an English title for the plugin page", () => {
  const register = vi.fn();
  (app as unknown as (app: unknown) => void)({slots: {experimental_threadHeaderAction: register}});
  expect(register).toHaveBeenCalledWith(expect.objectContaining({id: "permanent", title: "Permanent thread"}));
});

it.each([
  ["ru-RU", "Постоянный тред", "Не удалось сохранить или прочитать отметку. Повторите попытку.", true],
  ["en-US", "Permanent thread", copy.en.saveOrReadFailed, false],
  ["de-DE", "Permanent thread", copy.en.saveOrReadFailed, false],
] as const)("follows browser language %s when no UI language is saved", async (lang, expectedLabel, expectedError, allowCyrillic) => {
  setBrowserLanguage(lang);
  sdk.threads.getPluginMetadata.mockRejectedValueOnce(new Error("offline"));
  const { container } = render(<PermanentThread threadId="thr_lang" />);
  const checkbox = screen.getByRole("checkbox", { name: expectedLabel });
  const label = checkbox.closest("label")!;
  expect(label.getAttribute("title")).toBe(expectedLabel);
  await waitFor(() => expect(label.getAttribute("title")).toBe(expectedError));
  if (!allowCyrillic) {
    expect(CYRILLIC_RE.test(container.innerHTML)).toBe(false);
    expect(CYRILLIC_RE.test(label.getAttribute("title") ?? "")).toBe(false);
    expect(CYRILLIC_RE.test(checkbox.getAttribute("aria-label") ?? "")).toBe(false);
  }
});

it("prefers the saved shared UI language over browser language and updates live", async () => {
  setBrowserLanguage("ru-RU");
  localStorage.setItem(UI_LANGUAGE_KEY, "en");
  sdk.threads.getPluginMetadata.mockResolvedValue({ permanent: false });
  const { container } = render(<PermanentThread threadId="thr_saved" />);
  const checkbox = screen.getByRole("checkbox", { name: "Permanent thread" });
  expect(CYRILLIC_RE.test(container.innerHTML)).toBe(false);
  for (const text of Object.values(copy.en)) {
    expect(CYRILLIC_RE.test(text)).toBe(false);
  }

  act(() => { saveUiLanguage("ru"); });
  expect(checkbox.getAttribute("aria-label")).toBe("Постоянный тред");
  expect(checkbox.closest("label")?.getAttribute("title")).toBe("Постоянный тред");

  cleanup();
  setBrowserLanguage("en-US");
  localStorage.setItem(UI_LANGUAGE_KEY, "ru");
  render(<PermanentThread threadId="thr_saved_ru" />);
  expect(screen.getByRole("checkbox", { name: "Постоянный тред" })).toBeTruthy();
});
