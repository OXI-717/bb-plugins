// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AccountModelRulesForm } from "./account-model-rules-form";
import type { ModelRules } from "./src/model-rules.js";

afterEach(cleanup);

describe("AccountModelRulesForm", () => {
  it("lays each rule out in the project-row grid with one compact remove button", () => {
    const view = render(<AccountModelRulesForm account={{ provider: "claude", modelRules: [{ pattern: "claude-sonnet-4*", mode: "pin" }] }} save={async () => undefined} />);
    const row = view.container.querySelector(".pool-settings-project")!;
    expect(row.querySelector(".pool-settings-remove")?.textContent).toBe("×");
    expect(row.querySelector("label.pool-settings-toggle")).toBeTruthy();
  });

  it("still reports a real change made by another session while editing", async () => {
    let release!: () => void;
    const save = () => new Promise<void>(resolve => { release = resolve; });
    const view = render(<AccountModelRulesForm account={{ provider: "claude" }} save={save} />);
    fireEvent.change(view.getByLabelText("Шаблон модели"), { target: { value: "claude-sonnet-4*" } });
    fireEvent.click(view.getByRole("button", { name: "Добавить правило" }));
    view.rerender(<AccountModelRulesForm account={{ provider: "claude", modelRules: [{ pattern: "other-model", mode: "deny" }] }} save={save} />);
    await waitFor(() => expect(view.getByText(/другом сеансе/)).toBeTruthy());
    release();
  });

  it("does not call it a conflict when the refreshed account returns the rules that were just saved", async () => {
    let current: (rules: ModelRules) => void = () => undefined;
    const save = async (rules: ModelRules) => { await Promise.resolve(); current(rules); };
    const view = render(<AccountModelRulesForm account={{ provider: "claude" }} save={save} />);
    current = rules => view.rerender(<AccountModelRulesForm account={{ provider: "claude", modelRules: rules }} save={save} />);
    fireEvent.change(view.getByLabelText("Шаблон модели"), { target: { value: "claude-sonnet-4*" } });
    fireEvent.click(view.getByRole("button", { name: "Добавить правило" }));
    await waitFor(() => expect(view.getByText("Сохранено")).toBeTruthy());
    expect(view.queryByText(/другом сеансе/)).toBeNull();
    expect(view.getByText("claude-sonnet-4*")).toBeTruthy();
  });

  it.each(["empty-array", "undefined"] as const)("deletes the last rule without a false conflict when refresh returns %s and saves a follow-up rule", async shape => {
    const calls: Array<{ rules: ModelRules; expected: ModelRules | null }> = [];
    let rerenderWith!: (rules: ModelRules) => void;
    const save = async (rules: ModelRules, expected: ModelRules | null) => {
      calls.push({ rules, expected });
      await Promise.resolve();
      rerenderWith(rules);
    };
    const initial: ModelRules = [{ pattern: "openai/gpt-5*", mode: "pin" }];
    const view = render(<AccountModelRulesForm account={{ provider: "codex", modelRules: initial }} save={save} />);
    rerenderWith = rules => view.rerender(
      <AccountModelRulesForm account={{ provider: "codex", modelRules: rules.length ? rules : (shape === "empty-array" ? [] : undefined) }} save={save} />,
    );
    fireEvent.click(view.getByRole("button", { name: "Удалить правило openai/gpt-5*" }));
    await waitFor(() => expect(view.getByText("Сохранено")).toBeTruthy());
    expect(view.queryByText(/другом сеансе/)).toBeNull();
    expect(view.queryByRole("alert")).toBeNull();

    fireEvent.change(view.getByLabelText("Шаблон модели"), { target: { value: "qwen3-coder:30b" } });
    fireEvent.click(view.getByRole("button", { name: "Добавить правило" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]).toEqual({ rules: [], expected: initial });
    expect(calls[1]).toEqual({ rules: [{ pattern: "qwen3-coder:30b", mode: "pin" }], expected: null });
    expect(view.queryByText(/другом сеансе/)).toBeNull();
  });

  it("treats a concurrent clear after a failed save as a conflict", async () => {
    const save = async () => { throw new Error("Synthetic transient failure"); };
    const initial: ModelRules = [{ pattern: "claude-opus-4*", mode: "pin" }];
    const view = render(<AccountModelRulesForm account={{ provider: "claude", modelRules: initial }} save={save} />);
    fireEvent.change(view.getByLabelText("Шаблон модели"), { target: { value: "claude-sonnet-4*" } });
    fireEvent.click(view.getByRole("button", { name: "Добавить правило" }));
    await view.findByRole("button", { name: "Повторить" });

    view.rerender(<AccountModelRulesForm account={{ provider: "claude" }} save={save} />);
    expect(await view.findByRole("button", { name: "Загрузить актуальные" })).toBeTruthy();
    expect(view.queryByRole("button", { name: "Повторить" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Загрузить актуальные" }));
    expect(view.getByText(/^Правил нет/)).toBeTruthy();
  });

  it("maps a server compare-and-set conflict to the reload state instead of a retry loop", async () => {
    const view = render(
      <AccountModelRulesForm
        account={{ provider: "claude", modelRules: [{ pattern: "claude-opus-4*", mode: "pin" }] }}
        save={async () => { throw new Error("Model rules changed; refresh before saving."); }}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: "Удалить правило claude-opus-4*" }));
    await waitFor(() => expect(view.getByRole("button", { name: "Загрузить актуальные" })).toBeTruthy());
    expect(view.queryByRole("button", { name: "Повторить" })).toBeNull();

    view.rerender(
      <AccountModelRulesForm
        account={{ provider: "claude", modelRules: [{ pattern: "claude-haiku-4*", mode: "deny" }] }}
        save={async () => undefined}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: "Загрузить актуальные" }));
    await waitFor(() => expect(view.getByText("claude-haiku-4*")).toBeTruthy());
    expect(view.queryByRole("alert")).toBeNull();
  });

  it("renders rules in a bounded compact list without stretching mode labels as full-width inputs", () => {
    const view = render(
      <AccountModelRulesForm
        account={{
          provider: "zai",
          modelRules: [{ pattern: "openai/gpt-5-very-long-model-identifier:high*", mode: "pin", fallback: true }],
        }}
        save={async () => undefined}
      />,
    );
    const list = view.container.querySelector(".pool-settings-rules");
    expect(list).toBeTruthy();
    const row = list!.querySelector(".pool-settings-rule")!;
    expect(row).toBeTruthy();
    expect(row.querySelector(".pool-settings-control")).toBeNull();
    expect(row.querySelector(".pool-settings-rule-mode")?.textContent).toBe("Закрепить");
    expect(row.querySelector(".pool-settings-remove")?.textContent).toBe("×");
  });

  it("disables adding a deny rule that contradicts an existing pin or allow on the same pattern", () => {
    const view = render(
      <AccountModelRulesForm
        account={{ provider: "claude", modelRules: [{ pattern: "claude-opus-4", mode: "pin" }] }}
        save={async () => undefined}
      />,
    );
    fireEvent.change(view.getByLabelText("Шаблон модели"), { target: { value: "claude-opus-4" } });
    fireEvent.change(view.getByLabelText("Режим правила"), { target: { value: "deny" } });
    expect((view.getByRole("button", { name: "Добавить правило" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(view.getByLabelText("Режим правила"), { target: { value: "allow" } });
    expect((view.getByRole("button", { name: "Добавить правило" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
