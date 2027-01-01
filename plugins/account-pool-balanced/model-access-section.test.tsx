// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelAccessSection } from "./model-access-section";
import { saveUiLanguage } from "./ui-language";
import type { ModelAccessView, ModelRefusal } from "./src/model-access-wire.js";

afterEach(() => { cleanup(); localStorage.clear(); });

const refusal = (model: string, threadId: string | null = "thread-one", client: string | null = null): ModelRefusal =>
  ({ provider: "opencode-go", model, threadId, client, projectId: client && "project-one", count: 1, lastAt: 1 });
const VIEW: ModelAccessView = {
  providers: [{ provider: "opencode-go", models: ["example-flash"] }, { provider: "zai", models: ["foreign-list"] }],
  grants: [{ provider: "opencode-go", model: "example-pro", threadId: "thread-two", client: null, projectId: null, grantedAt: 1, expiresAt: 2 },
    { provider: "zai", model: "foreign-grant", threadId: "thread-two", client: null, projectId: null, grantedAt: 1, expiresAt: 2 }],
  refusals: [{ ...refusal("example-large"), count: 3 }, refusal("example-large", null, "external_laptop"), { ...refusal("foreign-refusal"), provider: "zai" }],
  titles: { "thread-one": "Сверка документов", "project-one": "Demo" },
};
function show(view = VIEW) {
  const actions = { setOpen: vi.fn(async () => {}), grant: vi.fn(async () => {}), revoke: vi.fn(async () => {}) };
  const ui = render(<ModelAccessSection provider="opencode-go" title="OpenCode Go" view={view} actions={actions}
    errorText={error => (error as Error).message} exactTime={at => `time ${at}`} relative={at => `ago ${at}`} />);
  return { actions, ui, button: (name: string | RegExp) => screen.getByRole("button", { name }) };
}

describe("models without approval on the page", () => {
  it("shows what belongs to its provider: the list, what is open and what was refused", () => {
    const { ui } = show();
    expect(screen.getByText("example-flash")).toBeTruthy();
    const opened = within(screen.getByRole("list", { name: "Открыто вами" })), refused = within(screen.getByRole("list", { name: "Недавние отказы" }));
    expect(opened.getByText("thread-two · до time 2")).toBeTruthy();
    expect(refused.getByText("Сверка документов · ago 1 · 3 раза")).toBeTruthy();
    expect(refused.getByText("ключ laptop · Demo · ago 1")).toBeTruthy();
    expect(ui.container.textContent).not.toMatch(/foreign/);
  });

  it("opens a refused model for its chat or key and for the chosen time", async () => {
    const { actions, button } = show();
    fireEvent.click(button("Разрешить example-large: Сверка документов"));
    await waitFor(() => expect(actions.grant).toHaveBeenCalledWith({ provider: "opencode-go", model: "example-large", threadId: "thread-one", client: null, projectId: null, hours: 1 }));
    await waitFor(() => expect(button("Разрешить example-large: ключ laptop · Demo").hasAttribute("disabled")).toBe(false));
    fireEvent.change(screen.getByRole("combobox", { name: "Открыть на" }), { target: { value: "24" } });
    fireEvent.click(button("Разрешить example-large: ключ laptop · Demo"));
    await waitFor(() => expect(actions.grant).toHaveBeenLastCalledWith({ provider: "opencode-go", model: "example-large", threadId: null, client: "external_laptop", projectId: "project-one", hours: 24 }));
  });

  it("closes an open model at once", async () => {
    const { actions, button } = show();
    fireEvent.click(button("Закрыть сейчас example-pro: thread-two"));
    await waitFor(() => expect(actions.revoke).toHaveBeenCalledWith({ provider: "opencode-go", model: "example-pro", threadId: "thread-two", client: null, projectId: null }));
  });

  it("saves a changed list against the one it began with, and keeps the text when that fails", async () => {
    const { actions, button } = show();
    fireEvent.click(button("Изменить модели без подтверждения: OpenCode Go"));
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: "example-flash, !wrong" } });
    expect(screen.getByRole("alert").textContent).toContain("!wrong");
    expect(button("Сохранить").hasAttribute("disabled")).toBe(true);
    fireEvent.change(field, { target: { value: "example-flash, example-mini" } });
    actions.setOpen.mockRejectedValueOnce(Error("changed elsewhere"));
    fireEvent.click(button("Сохранить"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("changed elsewhere"));
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("example-flash, example-mini");
    fireEvent.click(button("Сохранить"));
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(actions.setOpen).toHaveBeenLastCalledWith({ provider: "opencode-go", models: ["example-flash", "example-mini"], expected: ["example-flash"] });
  });

  it("says that nothing is limited when there is no list, and shows a long list of refusals on request", () => {
    const { button } = show({ ...VIEW, providers: [], grants: [], refusals: Array.from({ length: 7 }, (_, i) => refusal(`model-${i}`)) });
    expect(screen.getByText("Ограничения нет: чаты используют любую модель.")).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    fireEvent.click(button("Показать все: 7"));
    expect(screen.getAllByRole("listitem")).toHaveLength(7);
  });

  it("speaks English as well", () => {
    saveUiLanguage("en");
    const { ui } = show({ ...VIEW, titles: {} });
    expect(ui.container.textContent).toContain("Models without approval");
    expect(ui.container.textContent).not.toMatch(/[а-яё]/iu);
  });
});
