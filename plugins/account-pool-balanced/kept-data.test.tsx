// @vitest-environment jsdom
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { isRefusal, keepData, type KeptView } from "./kept-data";
import { fixture } from "./preview/fixtures";
import { ACCOUNT_POOL_NATIVE_CHANGED } from "./src/realtime";

const app = await loadPluginApp(() => import("./app"));
const SECOND = 1_000, MINUTE = 60 * SECOND;
/** What the page gets when something between it and BB answers instead of BB. */
const gateway = () => Object.assign(new Error('rpc "native.accounts" failed (HTTP 502)'), { code: "handler_error", status: 502 });
const refusal = () => Object.assign(new Error("not yours"), { code: "forbidden", status: 403 });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => { vi.useFakeTimers({ now: Date.parse("2030-01-01T12:00:00Z") }); localStorage.setItem("oxi-ui-language", "ru"); });
afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); });

describe("keepData", () => {
  function start(poll = true) {
    const answers: Array<{ ok: (value: string) => void; fail: (error: unknown) => void }> = [];
    const views: Array<KeptView<string>> = [];
    const kept = keepData<string>(() => new Promise((ok, fail) => { answers.push({ ok, fail }); }), view => views.push(view), poll);
    const timer = setInterval(kept.tick, 15 * SECOND);
    void kept.refresh();
    const answer = async (index: number, value: string | Error) => {
      if (typeof value === "string") answers[index]!.ok(value); else answers[index]!.fail(value);
      await vi.advanceTimersByTimeAsync(0);
    };
    return { kept, answers, views, answer, last: () => views.at(-1), stop: () => { kept.stop(); clearInterval(timer); } };
  }

  it("tries again soon, once, and then at the usual pace", async () => {
    const { answers, answer, stop } = start();
    await answer(0, "one");
    await vi.advanceTimersByTimeAsync(15 * SECOND);
    await answer(1, gateway());
    await vi.advanceTimersByTimeAsync(1_499);
    expect(answers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await answer(2, gateway());
    await vi.advanceTimersByTimeAsync(13 * SECOND);
    expect(answers).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(answers).toHaveLength(4);
    stop();
  });

  it("does not let an older answer replace a newer one, whichever comes last", async () => {
    const { kept, views, answer, last, stop } = start();
    void kept.refresh();
    await answer(1, "new");
    await answer(0, "old");
    expect(last()).toEqual({ data: "new", error: null, staleSince: null });
    void kept.refresh();
    kept.set("saved");
    await answer(2, "read before the save");
    expect(last()!.data).toBe("saved");
    expect(views.map(view => view.data)).toEqual(["new", "saved"]);
    stop();
  });

  it("counts a reading without an answer as a failure and gives it up for a new one", async () => {
    const { answers, answer, last, stop } = start();
    await answer(0, "one");
    await vi.advanceTimersByTimeAsync(15 * SECOND);
    expect(answers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(15 * SECOND);
    expect(answers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(15 * SECOND);
    expect(answers).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(last()).toMatchObject({ data: "one", error: null, staleSince: Date.parse("2030-01-01T12:00:00Z") });
    await answer(answers.length - 1, "two");
    expect(last()).toEqual({ data: "two", error: null, staleSince: null });
    stop();
  });

  it("reads something without a schedule again only while it fails", async () => {
    const { answers, answer, stop } = start(false);
    await answer(0, gateway());
    await vi.advanceTimersByTimeAsync(1_500);
    await answer(1, gateway());
    await vi.advanceTimersByTimeAsync(15 * SECOND);
    await answer(2, "one");
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(answers).toHaveLength(3);
    stop();
  });

  it("tells a refusal from a failure on the way", () => {
    for (const error of [refusal(), { code: "invalid_input" }, { code: "handler_error", status: 401 }]) expect(isRefusal(error)).toBe(true);
    for (const error of [gateway(), new Error("offline"), null, { code: "transport_error" }, { code: "plugin_not_found", status: 404 },
      { code: "plugin_not_running", status: 503 }, { code: "handler_error", status: 429 }]) expect(isRefusal(error)).toBe(false);
  });
});

describe("the Pooler page", () => {
  function page(language = "ru", fail: Record<string, (() => Error) | undefined> = {}) {
    localStorage.setItem("oxi-ui-language", language);
    const data = fixture("providers");
    const call = (method: string) => () => { const error = fail[method]?.(); if (error) throw error; return (data as Record<string, any>)[method]; };
    const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(
      ["status.get", "native.accounts", "config.get", "models.access", "codexResets.status", "egress.status", "projects.list", "native.egress", "native.accountChats", "native.waitingChats"].map(method => [method, call(method)])) });
    const google = () => within(document.getElementById("pool-provider-agy")!);
    // Ages of readings go on by themselves; everything else has to stay as it was.
    const text = () => slot.container.textContent!.replace(/через [^·]*?мин|\d+ мин назад/g, "");
    return { slot, fail, google, text };
  }

  it("does not change after one failed reading", async () => {
    const { slot, fail, google, text } = page();
    await wait(1);
    expect(google().getByRole("button", { name: "Открыть native@example.com" })).toBeTruthy();
    const before = text();
    for (const method of ["status.get", "native.accounts", "config.get", "codexResets.status"]) fail[method] = gateway;
    await wait(15 * SECOND);
    expect(text()).toBe(before);
    expect(slot.queryByRole("alert")).toBeNull();
    for (const method of Object.keys(fail)) fail[method] = undefined;
    await wait(2 * SECOND);
    expect(text()).toBe(before);
    await wait(2 * MINUTE);
    expect(slot.queryByText(/связь прерывается/)).toBeNull();
  });

  it.each([["ru", "Обновлено 1 мин назад, связь прерывается", "Обновлено 3 мин назад, связь прерывается"],
    ["en", "Updated 1 min ago, the connection is unstable", "Updated 3 min ago, the connection is unstable"]])(
  "says quietly after a minute that the accounts are old, keeps them and takes the line back (%s)", async (language, minute, later) => {
    const { slot, fail, google } = page(language);
    const account = { name: `${language === "ru" ? "Открыть" : "Open"} native@example.com` };
    await wait(1);
    fail["native.accounts"] = gateway;
    await wait(MINUTE);
    expect(slot.queryByText(minute)).toBeNull();
    await wait(16 * SECOND);
    expect(google().getByText(minute).getAttribute("role")).toBe("status");
    expect(google().getByRole("button", account)).toBeTruthy();
    expect(slot.queryByRole("alert")).toBeNull();
    await wait(2 * MINUTE);
    expect(google().getByText(later)).toBeTruthy();
    fail["native.accounts"] = undefined;
    await slot.emitRealtime(ACCOUNT_POOL_NATIVE_CHANGED, {});
    await wait(1);
    expect(google().queryByText(/связь прерывается|connection is unstable/)).toBeNull();
    expect(google().getByRole("button", account)).toBeTruthy();
  });

  it("says it once when the whole page is cut off, also with an open card", async () => {
    const { slot, fail } = page();
    await wait(1);
    fireEvent.click(slot.getByRole("button", { name: "Открыть native@example.com" }));
    await wait(1);
    for (const method of ["status.get", "native.accounts", "codexResets.status", "native.egress", "native.accountChats", "native.waitingChats"]) fail[method] = gateway;
    await wait(2 * MINUTE);
    expect(slot.getAllByText(/связь прерывается/)).toHaveLength(1);
    expect(slot.getByRole("region", { name: "native@example.com" })).toBeTruthy();
    expect(slot.queryByRole("alert")).toBeNull();
  });

  it("shows the error when nothing was loaded yet, and recovers by itself", async () => {
    const { fail, google } = page("ru", { "native.accounts": gateway });
    await wait(1);
    expect(google().getByRole("alert").textContent).toBe('Не удалось загрузить аккаунты: rpc "native.accounts" failed (HTTP 502)');
    fail["native.accounts"] = undefined;
    await wait(1_500);
    expect(google().queryByRole("alert")).toBeNull();
    expect(google().getByRole("button", { name: "Открыть native@example.com" })).toBeTruthy();
  });

  it("shows a refusal at once and still keeps the accounts", async () => {
    const { fail, google } = page();
    await wait(1);
    fail["native.accounts"] = refusal;
    await wait(15 * SECOND);
    expect(google().getByRole("alert").textContent).toBe("Не удалось загрузить аккаунты: not yours");
    expect(google().getByRole("button", { name: "Открыть native@example.com" })).toBeTruthy();
  });

  it("recovers the settings of the pool, which nothing else reads again", async () => {
    const { slot, fail } = page("ru", { "config.get": gateway });
    await wait(1);
    const guard = () => slot.getByRole("checkbox", { name: "Подчиняться VPN Guard" }) as HTMLInputElement;
    expect(guard().disabled).toBe(true);
    fail["config.get"] = undefined;
    await wait(1_500);
    expect(guard().disabled).toBe(false);
    expect(slot.queryByRole("alert")).toBeNull();
  });
});

it("keeps the account of a thread in its header, and says in the dialog and the hint that it is old", async () => {
  const data = fixture("thread-move");
  let failed = false;
  const read = (value: unknown) => () => { if (failed) throw gateway(); return value as object; };
  const slot = renderSlot(app.threadHeaderActions[0]!, { threadId: "thread", projectId: "project", isCompactViewport: false }, { rpc: {
    "thread.account": read(data["thread.account"]), "thread.accountChoices": read(data["thread.accountChoices"]), "config.get": read(data["config.get"]) } });
  await wait(1);
  const button = slot.getByRole("button", { name: /^Подписка треда/ }), label = button.textContent;
  expect(label).not.toMatch(/проверк/);
  failed = true;
  await wait(20 * SECOND);
  expect(button.textContent).toBe(label);
  expect(button.title).not.toContain("связь прерывается");
  await wait(MINUTE);
  expect(button.textContent).toBe(label);
  expect(button.title).toContain("Обновлено 1 мин назад, связь прерывается.");
  fireEvent.click(button);
  await wait(1);
  expect(within(slot.getByRole("dialog")).getByText(/связь прерывается/)).toBeTruthy();
});

it("asks again for another thread after one that lives on a remote server", async () => {
  const data = fixture("thread-move"), asked: unknown[] = [];
  const Header = app.threadHeaderActions[0]!.component;
  function Threads() {
    const [threadId, open] = useState("remote");
    return <><a onClick={() => open("local")}>next</a><Header threadId={threadId} projectId="project" isCompactViewport={false} /></>;
  }
  const slot = renderSlot({ component: Threads }, {}, { rpc: {
    "thread.account": (input: unknown) => {
      asked.push(input);
      if ((input as { threadId: string }).threadId === "remote") throw Object.assign(new Error("outside"), { serverCode: "federation_plugin_not_federated", status: 409 });
      return data["thread.account"];
    } } });
  await wait(1);
  await wait(MINUTE);
  expect(slot.queryByRole("button")).toBeNull();
  expect(asked).toEqual([{ threadId: "remote" }]);
  fireEvent.click(slot.getByText("next"));
  await wait(1);
  expect(slot.getByRole("button", { name: /^Подписка треда/ })).toBeTruthy();
});

it("shows no account for a local thread whose provider the pool does not serve", async () => {
  const slot = renderSlot(app.threadHeaderActions[0]!, { threadId: "thread", projectId: "project", isCompactViewport: false }, { rpc: {
    "thread.account": () => ({ state: "unsupported", account: null, lastUsedAt: null }) } });
  await wait(1);
  expect(slot.queryByRole("button")).toBeNull();
});
