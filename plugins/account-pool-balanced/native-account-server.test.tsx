// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { PREVIEW_NOW, fixture } from "./preview/fixtures";
import { googleServer } from "./preview/google-server";
import { nativeAccountsSchema, type NativeAccountUpdate } from "./src/native-accounts.js";
import { ACCOUNT_POOL_NATIVE_CHANGED } from "./src/realtime.js";

// The page against the real sessions and quota classes: nobody writes the replies by hand.
const app = await loadPluginApp(() => import("./app"));
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: PREVIEW_NOW }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

async function open(names?: string[]) {
  const server = await googleServer(Date.now, names);
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: {
    ...Object.fromEntries(Object.entries(fixture("providers")).map(([method, value]) => [method, () => value])),
    "native.accounts": async () => nativeAccountsSchema.parse(await server.accounts()),
    "native.updateAccount": async (input: NativeAccountUpdate) => { await server.sessions.updateAccount(input); return null; },
  }, openUrl: () => true });
  const row = (name: string) => slot.findByRole("button", { name: `Открыть ${name}@example.com` });
  return { server, slot, row };
}

describe("the page and the server of Google accounts together", () => {
  it("fills the scales and the state of every account from the server", async () => {
    const { row } = await open();
    const expected = {
      main: ["В работе", "21%", "63%", "Осталось 79%", "Осталось 37%", "Сеансы 2 из 8", "Замер · 14:59", "Текущий"],
      limited: [/^Остаток для приоритетных тредов, обычные с /, "40%", "97%", "· потолок достигнут"],
      "used-up": ["Исчерпан, новые сеансы с 16:00", "100%", "· лимит достигнут", "70%"],
      unmeasured: ["Остаток неизвестен, выбирается последним", "Замера нет: машина аккаунта не отдала квоты"],
      busy: ["Все места заняты", "35%", "48%", "Сеансы 1 из 1"],
      personal: ["Только приоритетные треды", "Резерв", "5%", "12%"],
    };
    for (const [name, texts] of Object.entries(expected)) {
      const found = within(await row(name));
      for (const text of texts) expect(found.getAllByText(text).length, `${name}: ${text}`).toBeGreaterThan(0);
    }
  });

  it("closes an account to ordinary chats with the limit saved in the card, and opens it again", async () => {
    const { server, slot, row } = await open(["main"]);
    const change = async (press: string, early?: string) => {
      fireEvent.click(slot.getByRole("button", { name: "Изменить предел" }));
      const dialog = within(await slot.findByRole("dialog"));
      if (early) for (const label of ["Предел в начале окна", "Предел к сбросу"])
        fireEvent.change(dialog.getByLabelText(label), { target: { value: early } });
      fireEvent.click(dialog.getByRole("button", { name: press }));
      await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    };
    fireEvent.click(await row("main"));
    await change("Сохранить", "0.5");
    await waitFor(async () => expect((await row("main")).textContent).toContain("Остаток для приоритетных тредов, обычные с"));
    expect(await server.start("main", "thread-new")).toBe(409);
    await change("Выключить предел");
    await waitFor(async () => expect((await row("main")).textContent).toContain("В работе"));
    expect(await server.start("main", "thread-new")).toBe(200);
    // The next collection fails: the page keeps the last reading and says that it is old.
    vi.setSystemTime(PREVIEW_NOW + 3 * 60_000);
    await server.setUsed("main", null);
    await slot.emitRealtime(ACCOUNT_POOL_NATIVE_CHANGED, {});
    await waitFor(async () => expect((await row("main")).textContent).toContain("Замер устарел · 14:59 · машина аккаунта не отдала квоты"));
  });
});
