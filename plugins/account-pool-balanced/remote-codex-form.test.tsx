// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteCodexForm } from "./remote-codex-form";

const pin = { url: "https://pool.example/v1", projectId: "project-one", hostId: "host-one" };
afterEach(cleanup);

it("uses the trusted destination, clears the masked field and never displays an RPC error containing input", async () => {
  const save = vi.fn(async () => { throw Error("synthetic-input"); });
  const view = render(<RemoteCodexForm state={{ pin, configured: false }} save={save} />);
  expect(view.getByText(pin.url)).toBeTruthy();
  const field = view.getByLabelText("Клиентский токен") as HTMLInputElement;
  expect(field.type).toBe("password");
  fireEvent.change(field, { target: { value: "synthetic-input" } });
  fireEvent.click(view.getByRole("button", { name: "Сохранить токен" }));
  expect(field.value).toBe("");
  expect(save).toHaveBeenCalledWith({ ...pin, token: "synthetic-input" });
  await view.findByRole("alert");
  expect(view.container.textContent).not.toContain("synthetic-input");
});

it("shows a replacement only after saving and blocks submission on invalid settings", async () => {
  const save = vi.fn(async () => null);
  const view = render(<RemoteCodexForm state={{ pin, configured: false }} save={save} />);
  const button = view.getByRole("button", { name: "Сохранить токен" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.change(view.getByLabelText("Клиентский токен"), { target: { value: "synthetic-input" } });
  fireEvent.click(button);
  await waitFor(() => expect(button.textContent).toBe("Заменить токен"));
  fireEvent.change(view.getByLabelText("Клиентский токен"), { target: { value: "next" } });
  expect(button.textContent).toBe("Заменить токен");
  const next = { ...pin, url: "https://next.example/v1" };
  view.rerender(<RemoteCodexForm state={{ pin: next, configured: false }} save={save} />);
  expect((view.getByLabelText("Клиентский токен") as HTMLInputElement).value).toBe("");
  expect((view.getByRole("button", { name: "Сохранить токен" }) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(<RemoteCodexForm state={{ pin: null, configured: false }} save={save} />);
  expect(view.queryByLabelText("Клиентский токен")).toBeNull();
  expect(view.getByRole("alert")).toBeTruthy();
});
