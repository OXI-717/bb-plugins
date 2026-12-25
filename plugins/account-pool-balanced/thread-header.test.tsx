// @vitest-environment jsdom
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { NARROW_HEADER_PX } from "./narrow-header";

const app = await loadPluginApp(() => import("./app"));
const ThreadAccountIndicator = app.threadHeaderActions[0]!.component;

// jsdom has no layout. The header gets its width here, as BB sets it from outside.
let width = 0;
const observers: Array<{ observed: Element[]; stopped: boolean; notify: () => void }> = [];
beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal("ResizeObserver", class {
    private readonly entry: (typeof observers)[number];
    constructor(notify: () => void) { observers.push(this.entry = { observed: [], stopped: false, notify }); }
    observe(target: Element) { this.entry.observed.push(target); }
    unobserve() {}
    disconnect() { this.entry.stopped = true; }
  });
  const measure = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "HEADER" ? new DOMRect(0, 0, width, 48) : measure.call(this);
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const resize = (next: number) => act(() => { width = next; for (const one of observers) if (!one.stopped) one.notify(); });
async function show(isCompactViewport: boolean, Wrapper: "header" | "div" = "header") {
  const ui = renderSlot({ component: (props: { threadId: string; projectId: string; isCompactViewport: boolean }) =>
    <Wrapper><ThreadAccountIndicator {...props} /></Wrapper> }, { threadId: "thread-one", projectId: "project", isCompactViewport }, {
    rpc: { "thread.account": () => ({ state: "bypassed", account: null, lastUsedAt: null }) },
  });
  const button = await ui.findByRole("button", { name: "Подписка треда: Вне пула" });
  return { ui, button, look: () => [button.textContent, button.querySelectorAll("svg").length] };
}
const label = ["Вне пула", 0], icon = ["", 1];

it("turns the label into an icon by the width of the header, not of the window", async () => {
  width = NARROW_HEADER_PX;
  const { ui, button, look } = await show(false);
  expect(look()).toEqual(label);
  // A header hidden for a moment says nothing about the room.
  resize(0);
  expect(look()).toEqual(label);
  resize(NARROW_HEADER_PX - 0.5);
  expect(look()).toEqual(icon);
  // The same button: its name and its hint stay.
  expect(button.getAttribute("aria-label")).toBe("Подписка треда: Вне пула");
  expect(button.title).toMatch(/^Аккаунт выбирается при запросе/);
  // The icon brings no label back, and only a wider header does.
  resize(NARROW_HEADER_PX - 0.5);
  expect(look()).toEqual(icon);
  resize(NARROW_HEADER_PX);
  expect(look()).toEqual(label);
  expect(observers.map(({ observed, stopped }) => [observed.map(target => target.tagName), stopped])).toEqual([[["HEADER"], false]]);
  ui.unmount();
  expect(observers[0]!.stopped).toBe(true);
});

it("starts as an icon in a header that is narrow from the beginning", async () => {
  width = 560;
  expect((await show(false)).look()).toEqual(icon);
});

it("follows the phone view of BB in a wide header and without one", async () => {
  width = 1200;
  expect((await show(true)).look()).toEqual(icon);
  cleanup();
  width = 300;
  expect((await show(false, "div")).look()).toEqual(label);
  cleanup();
  expect((await show(true, "div")).look()).toEqual(icon);
  expect(observers.filter(({ observed }) => observed.some(target => target.tagName !== "HEADER"))).toEqual([]);
});
