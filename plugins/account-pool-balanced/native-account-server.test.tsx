// @vitest-environment jsdom
import { cleanup, configure, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { PREVIEW_NOW, fixture } from "./preview/fixtures";
import { googleServer } from "./preview/google-server";
import { nativeAccountsSchema } from "./src/native-accounts.js";
import type { ProgressiveCap } from "./src/progressive-cap.js";
import { ACCOUNT_POOL_NATIVE_CHANGED } from "./src/realtime.js";

// The page against the real sessions and quota classes: nobody writes the replies by hand.
// A busy machine answers slower than the default waiting time.
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 30_000 });
const app = await loadPluginApp(() => import("./app"));
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: PREVIEW_NOW }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

async function open(names?: string[]) {
  const server = await googleServer(Date.now, names);
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: {
    ...Object.fromEntries(Object.entries(fixture("providers")).map(([method, value]) => [method, () => value])),
    "native.accounts": async () => nativeAccountsSchema.parse(await server.accounts()),
    "account.setCap": async ({ accountId, cap }: { accountId: string; cap: ProgressiveCap | null }) => {
      await server.sessions.updateAccount({ accountId, cap, expectedRevision: (await server.sessions.accounts()).selectionRevision! });
      return { account: null };
    },
  }, openUrl: () => true });
  const row = (name: string) => slot.findByRole("button", { name: `Открыть ${name}@example.com` });
  return { server, slot, row };
}

describe("the page and the server of Google accounts together", () => {
  it("fills the scales and the state of every account from the server", async () => {
    const { row } = await open();
    const expected = {
      main: ["В работе", "21%", "63%", "Осталось 79%", "Осталось 37%", "Текущий"],
      limited: [/^Потолок · сброс /, "40%", "97%"],
      "used-up": [/^Исчерпан · сброс 1 янв\., 16:00 МСК/, "100%", "70%"],
      // Without a reading the account still works, and the row says that the check has failed.
      unmeasured: ["В работе", "Ошибка сбора квот"],
      busy: ["В работе", "35%", "48%"],
      personal: [/^Потолок/, "Резерв", "5%", "12%"],
    };
    for (const [name, texts] of Object.entries(expected)) {
      const found = within(await row(name));
      for (const text of texts) expect(found.getAllByText(text).length, `${name}: ${text}`).toBeGreaterThan(0);
    }
  });

  it("closes an account to ordinary chats with the limit saved in the card, and opens it again", async () => {
    const { server, slot, row } = await open(["main"]);
    const change = async (press: string, early?: string) => {
      fireEvent.pointerDown(slot.getByRole("button", { name: "Действия: main@example.com" }));
      fireEvent.click(await slot.findByText("Задать плавный недельный потолок…"));
      const dialog = within(await slot.findByRole("dialog"));
      if (early) for (const label of ["В начале недели, %", "К сбросу, %"])
        fireEvent.change(dialog.getByLabelText(label), { target: { value: early } });
      fireEvent.click(dialog.getByRole("button", { name: press }));
      await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    };
    fireEvent.click(await row("main"));
    await change("Сохранить", "50");
    await waitFor(async () => expect((await row("main")).textContent).toMatch(/Потолок · сброс/));
    expect(await server.start("main", "thread-new")).toBe(409);
    await change("Убрать потолок");
    await waitFor(async () => expect((await row("main")).textContent).toContain("В работе"));
    expect(await server.start("main", "thread-new")).toBe(200);
    // The next collection fails: the page keeps the last reading and says that it is old.
    vi.setSystemTime(PREVIEW_NOW + 3 * 60_000);
    await server.setUsed("main", null);
    await slot.emitRealtime(ACCOUNT_POOL_NATIVE_CHANGED, {});
    await waitFor(async () => expect(slot.getByRole("region", { name: "main@example.com" }).textContent).toContain("5 часов · устарело"));
  });
});
