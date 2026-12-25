// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EgressControl } from "./account-egress-form";

afterEach(cleanup);

const accountId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const secretRef = "33333333-3333-4333-8333-333333333333";
const proxy = {
  id: "proxy-" + secretRef, version: 1, label: "Прокси proxy.example",
  transport: "http-connect" as const, failure: "closed" as const,
  endpoint: "http://proxy.example:8080/", hostIds: ["server-one"], secretRef,
};
const named = { ...proxy, id: "proxy-shared", label: "Shared route" };
const original = { id: proxy.id, version: 1 };
const replacement = { id: named.id, version: 1 };
const state = {
  schema: 1 as const, profiles: [proxy, named], bindings: { [accountId]: original },
  pins: { conversation: { accountId, ref: original } }, unassigned: {}, assignmentBlocked: false,
};
const props = { accountId, provider: "codex" as const, pending: false, error: "", state };

it("shows an account proxy only on its bound account, including after a picker change", () => {
  const save = vi.fn();
  const view = render(<EgressControl {...props} save={save} />);
  const menu = view.getByRole("combobox") as HTMLSelectElement;
  expect(menu.value).toBe(proxy.id);
  expect(menu.selectedOptions[0].textContent).toBe(proxy.label);
  view.rerender(<EgressControl {...props} accountId={otherId} save={save} />);
  expect(menu.value).toBe("");
  expect([...menu.options].map(option => option.value)).toEqual(["", named.id]);
  expect(save).not.toHaveBeenCalled();
});

it("drops the old option after rebinding even when a conversation still pins it", () => {
  const save = vi.fn();
  const view = render(<EgressControl {...props} save={save} />);
  const menu = view.getByRole("combobox") as HTMLSelectElement;
  fireEvent.change(menu, { target: { value: named.id } });
  expect(save).toHaveBeenCalledExactlyOnceWith(replacement);
  const updated = { ...state, bindings: { [accountId]: replacement } };
  view.rerender(<EgressControl {...props} state={updated} save={save} />);
  expect(menu.value).toBe(named.id);
  expect(view.queryByRole("option", { name: proxy.label })).toBeNull();
  expect(updated.pins.conversation.ref).toEqual(original);
  expect(updated.profiles).toHaveLength(2);
  expect(save).toHaveBeenCalledTimes(1);
});

it("keeps explicitly named HTTP routes even with a proxy prefix or the same endpoint", () => {
  const similar = { ...named, id: "proxy-44444444-4444-4444-8444-444444444444", label: proxy.label };
  const configured = { ...proxy, label: "Configured route" };
  const view = render(<EgressControl {...props} save={vi.fn()}
    state={{ ...state, bindings: {}, profiles: [named, similar, configured] }} />);
  expect(view.getAllByRole("option").map(option => option.textContent))
    .toEqual(["Текущий маршрут Pooler", named.label, similar.label, configured.label]);
});

it("keeps a configured newer version and its display name when the generated version is hidden", () => {
  const newer = { ...proxy, version: 2 };
  const save = vi.fn();
  const view = render(<EgressControl {...props} accountId={otherId} save={save}
    state={{ ...state, profiles: [newer, proxy], displayNames: { [proxy.id + ":2"]: "Team route" } }} />);
  const menu = view.getByRole("combobox");
  expect(view.getByRole("option", { name: "Team route" })).toBeTruthy();
  fireEvent.change(menu, { target: { value: newer.id } });
  expect(save).toHaveBeenCalledExactlyOnceWith({ id: newer.id, version: 2 });
});

it("offers no retired profile, but keeps the assigned one without asking for a retired update", () => {
  const newer = { ...named, version: 2 };
  const retired = { ...state, profiles: [proxy, named, newer], retired: [named.id + ":2"] };
  const view = render(<EgressControl {...props} save={vi.fn()} state={retired} />);
  const menu = view.getByRole("combobox") as HTMLSelectElement;
  // The older version of a retired profile does not come back either.
  expect([...menu.options].map(option => option.value)).toEqual(["", proxy.id]);
  view.rerender(<EgressControl {...props} save={vi.fn()} state={{ ...retired, bindings: { [accountId]: replacement } }} />);
  expect(menu.value).toBe(named.id);
  expect(view.queryByRole("button")).toBeNull();
  view.rerender(<EgressControl {...props} save={vi.fn()} state={{ ...retired, retired: undefined, bindings: { [accountId]: replacement } }} />);
  expect(view.getByRole("button", { name: "Применить актуальную конфигурацию" })).toBeTruthy();
});

it.each(["cursor", "kimi", "zai", "neuraldeep", "opencode-go", "devin", "grok"] as const)("shows the route of a %s account as a value with one line of explanation", (provider) => {
  const view = render(<EgressControl {...props} provider={provider} save={vi.fn()} state={{ ...state, bindings: {} }} />);
  const block = view.getByRole("region", { name: "Выходной профиль" });
  expect([...block.querySelectorAll("span, p")].map(line => line.textContent))
    .toEqual(["Выходной профиль", "Текущий маршрут Pooler", "Выбор выхода для этого провайдера пока не поддержан."]);
  expect(block.querySelector("select, input, button")).toBeNull();
});

it("claims no route before it is known and names one that was assigned", () => {
  const view = render(<EgressControl {...props} provider="cursor" save={vi.fn()} state={null} />);
  const text = () => view.getByRole("region", { name: "Выходной профиль" }).textContent;
  expect(text()).toContain("Загрузка…");
  view.rerender(<EgressControl {...props} provider="cursor" save={vi.fn()} state={null} error="Не удалось получить профили выхода." />);
  expect(text()).toContain("Неизвестен");
  expect(view.getByRole("alert").textContent).toBe("Не удалось получить профили выхода.");
  expect(text()).not.toContain("Текущий маршрут Pooler");
  view.rerender(<EgressControl {...props} provider="cursor" save={vi.fn()} state={{ ...state, bindings: { [accountId]: replacement } }} />);
  expect(text()).toContain(named.label);
});

it("names a prepared exit as its display name or by its place", () => {
  const prepared = { ...named, id: "prepared-egress", label: "Managed exit north-1" };
  const view = render(<EgressControl {...props} save={vi.fn()} state={{ ...state, profiles: [prepared, named], displayNames: { [named.id + ":1"]: "Team route" } }} />);
  expect(view.getByRole("option", { name: "Управляемый выход north-1" })).toBeTruthy();
  expect(view.getByRole("option", { name: "Team route" })).toBeTruthy();
});

it("shows the route of a single account as a value when only that account cannot choose", () => {
  const view = render(<EgressControl {...props} provider="agy" save={vi.fn()} unavailable="Аккаунт на другой машине." />);
  expect(view.getByRole("region", { name: "Выходной профиль" }).textContent).toBe(`Выходной профиль${proxy.label}Аккаунт на другой машине.`);
  view.rerender(<EgressControl {...props} provider="agy" save={vi.fn()} unavailable={null} />);
  expect((view.getByRole("combobox") as HTMLSelectElement).value).toBe(proxy.id);
});
