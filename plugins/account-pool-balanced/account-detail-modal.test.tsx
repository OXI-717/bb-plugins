// @vitest-environment jsdom
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountDetailModal } from "./account-detail-modal";

afterEach(cleanup);

describe("AccountDetailModal", () => {
  it("switches tabs via click, keyboard arrows, and beforematch, and guards close while unsaved", () => {
    const onClose = vi.fn();
    const tabs = [
      { id: "quotas", label: "Квоты и лимиты", content: <div>Содержимое квот</div> },
      { id: "routing", label: "Маршрут и правила", badge: 2, content: <div>Содержимое маршрута</div> },
      { id: "diagnostics", label: "Диагностика", content: <div>Содержимое диагностики</div> },
    ];

    const view = render(
      <AccountDetailModal
        open={true}
        title="work@example.com"
        subtitle="Claude · Основной"
        tabs={tabs}
        unsaved={false}
        onClose={onClose}
      />,
    );

    const dialog = view.getByRole("dialog");
    expect(within(dialog).getByText("work@example.com")).toBeTruthy();

    const quotasTab = within(dialog).getByRole("tab", { name: "Квоты и лимиты" });
    const routingTab = within(dialog).getByRole("tab", { name: /Маршрут и правила/ });
    const diagTab = within(dialog).getByRole("tab", { name: "Диагностика" });

    expect(quotasTab.getAttribute("aria-selected")).toBe("true");
    expect(routingTab.getAttribute("aria-selected")).toBe("false");

    fireEvent.keyDown(quotasTab, { key: "ArrowRight" });
    expect(routingTab.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(routingTab, { key: "End" });
    expect(diagTab.getAttribute("aria-selected")).toBe("true");

    const quotasPanelId = quotasTab.getAttribute("aria-controls")!;
    const quotasPanel = document.getElementById(quotasPanelId)!;
    expect(quotasPanel.getAttribute("hidden")).toBe("until-found");
    fireEvent(quotasPanel, new Event("beforematch"));
    expect(quotasTab.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(within(dialog).getByRole("button", { name: "Готово" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    view.rerender(
      <AccountDetailModal
        open={true}
        title="work@example.com"
        subtitle="Claude · Основной"
        tabs={tabs}
        unsaved={true}
        onClose={onClose}
      />,
    );
    expect(within(dialog).getByRole("button", { name: "Готово" }).hasAttribute("disabled")).toBe(true);
    expect(within(dialog).getByText("Сохраните или отмените изменения перед закрытием.")).toBeTruthy();
  });
});
