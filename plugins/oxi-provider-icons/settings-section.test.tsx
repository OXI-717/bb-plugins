// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({ values: {} as Record<string, unknown>, isLoading: false }));
vi.mock("@get-bb/plugin-sdk/app", () => ({ useSettings: () => settings }));

import { ExtraIconsSection } from "./settings-section.js";
import { UI_LANGUAGE_KEY } from "./ui-language.js";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("shows the saved icons and the skipped line in Russian", () => {
  localStorage.setItem(UI_LANGUAGE_KEY, "ru");
  settings.values = { extraIcons: "acp-example-one EX pool\nacp-example-two EXA\nacp-example-three @gemini" };
  render(<ExtraIconsSection />);
  expect(screen.getByText("acp-example-one").parentElement!.textContent).toContain("через пул");
  expect(screen.getByText("acp-example-three").parentElement!.textContent).toContain("напрямую");
  expect(screen.queryByText("acp-example-two")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("Строка 2: «EXA» не подходит");
});

it("shows an empty list and the ready marks in English", () => {
  localStorage.setItem(UI_LANGUAGE_KEY, "en");
  settings.values = {};
  render(<ExtraIconsSection />);
  expect(screen.getByText("No extra icons yet.")).toBeTruthy();
  expect(screen.getByText("@codex")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});
