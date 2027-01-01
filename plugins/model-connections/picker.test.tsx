// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { classifyConnections, type PoolSnapshot } from "./catalog";
import plugin from "./app";
import { ModelPopup, PickerButton, placeOf } from "./picker";

type Selection = { providerId?: string; model?: string };
type Input = Record<string, unknown>;
const NAMES = { codex: "Codex", "claude-code": "Claude Code", "acp-example": "Example", pi: "Pi" };
const IDS = Object.keys(NAMES) as (keyof typeof NAMES)[];

const host = vi.hoisted(() => ({
  call: vi.fn(),
  models: vi.fn(),
  setSelection: vi.fn(),
  openPopup: vi.fn(),
  closePopup: vi.fn(),
  selection: {} as Record<string, unknown>,
  scope: {} as Record<string, unknown>,
  listeners: new Set<() => void>(),
  directory: { status: "ready", providers: [] as unknown[] },
}));
vi.mock("@get-bb/plugin-sdk/app", () => {
  const rpc = {
    call: async (method: string, input: unknown) => {
      // Like the BB client, refuse an input that JSON would change.
      if (JSON.stringify(input) !== JSON.stringify(JSON.parse(JSON.stringify(input))) ||
        Object.values(input as object).includes(undefined)) throw Error("rpc input is not JSON");
      return host.call(method, input);
    },
  };
  const sdk = { providers: { models: host.models } };
  return {
    definePluginApp: (setup: unknown) => setup,
    useRpc: () => rpc,
    useSdk: () => sdk,
    useComposer: () => ({
      key: "composer-one",
      scope: host.scope,
      selection: useSyncExternalStore(
        (changed) => {
          host.listeners.add(changed);
          return () => host.listeners.delete(changed);
        },
        () => host.selection,
      ),
      setSelection: host.setSelection,
      experimental_openPopup: host.openPopup,
      experimental_closePopup: host.closePopup,
    }),
    experimental_useProviders: () => host.directory,
    experimental_Icon: ({ name }: { name: string }) => <span data-icon={name} />,
    experimental_ProviderIcon: () => null,
  };
});

const pool: PoolSnapshot = {
  routing: { codex: true, claude: false },
  accounts: [{ provider: "codex", enabled: true }],
};
const catalog = (snapshot: PoolSnapshot | null = pool, states: [string, string][] = []) => ({
  hostId: "host-one",
  hosts: [{ id: "host-one", name: "Test machine" }],
  environmentId: kept.environmentId,
  projectId: kept.projectId,
  currentProviderId: kept.currentProviderId,
  poolAvailable: snapshot !== null,
  ...(snapshot ? {} : { poolTimedOut: true }),
  connections: classifyConnections(
    IDS.map((id) => ({ id, name: NAMES[id], available: true, logoUrl: null, icon: "Bot" })),
    new Map([
      ["codex", "ready"], ["claude-code", "ready"], ["acp-example", "ready"], ["pi", "not_installed"],
      ...states,
    ]),
    snapshot,
    [],
    null,
    snapshot === null,
  ),
});
let kept: Record<string, unknown>;
let answers: Record<string, (input: Input) => unknown>;
const never = () => new Promise(() => {});
const modelsOf = (id: string) => ({
  modelLoadError: null,
  models: ["One", "Two"].map((n) => ({
    model: `${id}/${n.toLowerCase()}`,
    displayName: `${NAMES[id as keyof typeof NAMES]} ${n}`,
  })),
});
const calls = (method: string) => host.call.mock.calls.filter((call) => call[0] === method).map((call) => call[1]);
const order = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-provider]")).map((row) => row.dataset.provider);
const groups = () => screen.queryAllByRole("region").map((group) => group.getAttribute("aria-label"));
const providerRow = (id: string) =>
  document.querySelector<HTMLButtonElement>(`[data-provider="${id}"]`)!;
const type = (value: string) =>
  fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
const inThread = () => {
  host.scope = { kind: "thread", threadId: "thread-one" };
  kept = { ...kept, environmentId: "environment-one", projectId: "project-one", currentProviderId: "codex" };
};
async function open() {
  render(<ModelPopup />);
  await waitFor(() => expect(providerRow("codex")).not.toBeNull());
}
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("oxi-ui-language", "en");
  for (const mock of [host.call, host.models, host.setSelection, host.openPopup, host.closePopup]) mock.mockReset();
  answers = { picker: () => kept, catalog: () => catalog(), favorite: () => ({ ok: true }), visibility: () => ({ ok: true }) };
  host.call.mockImplementation(async (method: string, input: Input) => answers[method]!(input));
  host.models.mockImplementation(async ({ providerId }: { providerId: string }) => modelsOf(providerId));
  host.selection = { providerId: "codex", model: "codex/one" };
  host.setSelection.mockImplementation(async (next: Selection) => next);
  host.closePopup.mockReturnValue(true);
  host.scope = { kind: "new-thread", projectId: "project-one" };
  kept = { hostId: "host-one", environmentId: null, projectId: null, currentProviderId: null, hidden: [], favorites: [], groups: null };
  host.directory = {
    status: "ready",
    providers: IDS.map((id) => ({ id, displayName: NAMES[id], available: true, logoUrl: null, icon: { glyph: "Bot" } })),
  };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the button at the message field", () => {
  it("is registered for chats and for the new-chat form, next to the popup it opens", () => {
    const customize = vi.fn();
    const slots = new Proxy({}, { get: () => () => {} });
    (plugin as unknown as (app: unknown) => void)({ slots, composer: { customize } });
    expect(customize).toHaveBeenCalledTimes(1);
    const [registration] = customize.mock.calls[0]!;
    expect(registration.scopes).toEqual(["thread", "new-thread"]);
    expect(registration.actions[0].component).toBe(PickerButton);
    expect(registration.experimental_popups[0]).toMatchObject({ id: "models", component: ModelPopup });
  });
  it("opens the list and closes it again", () => {
    host.closePopup.mockReturnValueOnce(false);
    render(<PickerButton />);
    fireEvent.click(screen.getByRole("button", { name: "Choose a model" }));
    expect(host.openPopup).toHaveBeenCalledWith("models");
    fireEvent.click(screen.getByRole("button", { name: "Choose a model" }));
    expect(host.openPopup).toHaveBeenCalledTimes(1);
  });
  it("starts a new list on every opening, also when BB kept the last one", async () => {
    host.closePopup.mockReturnValue(false);
    render(<><PickerButton /><ModelPopup /></>);
    await waitFor(() => expect(providerRow("codex")).not.toBeNull());
    type("pi");
    answers.picker = () => ({ ...kept, hidden: ["acp-example"] });
    fireEvent.click(screen.getByRole("button", { name: "Choose a model" }));
    await waitFor(() => expect(order()).toEqual(["codex", "claude-code", "pi", "acp-example"]));
    expect(screen.getByRole<HTMLInputElement>("searchbox").value).toBe("");
    expect(screen.getByText("Hidden · 1")).toBeTruthy();
  });
  it("keeps a press beside the buttons from the message field, which would close the list", async () => {
    const field = vi.fn();
    render(<form onMouseDown={field}><ModelPopup /></form>);
    await waitFor(() => expect(providerRow("codex")).not.toBeNull());
    for (const target of [screen.getByText("All providers"), screen.getByRole("status"), providerRow("codex")])
      // The browser still handles it: it selects text and moves the focus.
      expect(fireEvent.mouseDown(target)).toBe(true);
    expect(field).not.toHaveBeenCalled();
  });
  it("closes on Escape and walks through the rows with the arrows", async () => {
    await open();
    const shown = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as never);
    const field = screen.getByRole("searchbox");
    field.focus();
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(document.activeElement).toBe(providerRow("codex"));
    fireEvent.keyDown(providerRow("codex"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(providerRow("claude-code"));
    fireEvent.keyDown(providerRow("claude-code"), { key: "ArrowUp" });
    fireEvent.keyDown(providerRow("codex"), { key: "ArrowUp" });
    expect(document.activeElement).toBe(field);
    shown.mockRestore();
    expect(host.closePopup).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(host.closePopup).toHaveBeenCalledTimes(1);
  });
  it("reads the machine from the composer", () => {
    const at = (environment: unknown) =>
      placeOf({ scope: { kind: "new-thread", projectId: null }, selection: { environment } } as never);
    expect(at({ type: "reuse", environmentId: "e" })).toEqual({ environmentId: "e" });
    expect(at({ type: "host", hostId: "h", workspace: {} })).toEqual({ hostId: "h" });
    expect(at({ type: "provider", machine: { type: "existing", hostId: "h" } })).toEqual({ hostId: "h" });
    expect(at({ type: "project-default" })).toEqual({});
    expect(at(undefined)).toEqual({});
  });
});

describe("the list while the pool is silent", () => {
  it("shows the providers of BB before the machine and the pool answer", async () => {
    answers.catalog = never;
    await open();
    expect(order()).toEqual(IDS);
    expect(groups()).toEqual(["All providers"]);
    expect(screen.getByRole("status").textContent).toContain("Checking the pool");
    expect(host.models).not.toHaveBeenCalled();
  });
  it("does not wait for the favorites longer than half a second", async () => {
    vi.useFakeTimers();
    answers.picker = never;
    render(<ModelPopup />);
    await act(() => vi.advanceTimersByTimeAsync(499));
    expect(order()).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(order()).toEqual(IDS);
  });
  it("asks for no models until the machine of the chat is known", async () => {
    inThread();
    let late!: (value: unknown) => void;
    answers.picker = () => new Promise((resolve) => (late = resolve));
    await open();
    fireEvent.click(providerRow("claude-code"));
    expect(host.models).not.toHaveBeenCalled();
    await act(async () => late(kept));
    expect(host.models.mock.calls[0]![0]).toMatchObject({ environmentId: "environment-one" });
  });
  it("keeps every row in place when the answer comes and offers the new order", async () => {
    let answer!: (value: unknown) => void;
    answers.catalog = () => new Promise((resolve) => (answer = resolve));
    await open();
    await waitFor(() => expect(calls("catalog")).toEqual([{ hostId: "host-one", projectId: "project-one" }]));
    const before = Array.from(document.querySelectorAll("[data-provider]"));
    await act(async () => answer(catalog()));
    expect(Array.from(document.querySelectorAll("[data-provider]"))).toEqual(before);
    expect(groups()).toEqual(["All providers"]);
    expect(providerRow("codex").textContent).toContain("Via pool");
    fireEvent.click(screen.getByRole("button", { name: "Update the order" }));
    expect(groups()).toEqual(["Via the pool", "Direct"]);
    expect(order()).toEqual(["codex", "claude-code", "acp-example", "pi"]);
  });
  it("opens in the groups the pool confirmed last", async () => {
    answers.picker = () => ({ ...kept, groups: { codex: "local", "claude-code": "pool" } });
    answers.catalog = never;
    await open();
    expect(within(screen.getByRole("region", { name: "Via the pool" })).getByText("Claude Code")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Direct" })).getByText("Codex")).toBeTruthy();
  });
  it.each([["does not answer", () => catalog(null)], ["cannot be asked", () => Promise.reject(Error("down"))]])(
    "stays usable when the pool %s, and asks again on request", async (_name, answer) => {
      answers.catalog = answer;
      await open();
      await screen.findByRole("button", { name: "Retry" });
      // Without the pool nothing may claim the pool group.
      expect(groups()).toEqual(["All providers"]);
      fireEvent.click(providerRow("codex"));
      fireEvent.click(await screen.findByRole("button", { name: "Codex Two" }));
      await waitFor(() => expect(host.setSelection).toHaveBeenCalledWith({ providerId: "codex", model: "codex/two" }));
      answers.catalog = () => catalog();
      fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Retry" })).toBeNull());
      expect(calls("catalog")).toHaveLength(2);
    });
});

describe("a choice", () => {
  it("sets the model at the message field and closes the list", async () => {
    await open();
    fireEvent.click(providerRow("claude-code"));
    fireEvent.click(await screen.findByRole("button", { name: "Claude Code Two" }));
    await waitFor(() => expect(host.closePopup).toHaveBeenCalledTimes(1));
    expect(host.setSelection.mock.calls).toEqual([[{ providerId: "claude-code", model: "claude-code/two" }]]);
    expect(host.models.mock.calls.map(([args]) => [args.providerId, args.hostId, args.projectId, args.preferCached]))
      .toEqual([["claude-code", "host-one", "project-one", true]]);
  });
  it.each([
    ["sets another model", async () => ({ providerId: "codex", model: "codex/one" })],
    ["refuses", async () => Promise.reject(Error("no pickers"))],
  ])("says so and stays open when BB %s", async (_name, result) => {
    host.setSelection.mockImplementation(result);
    await open();
    fireEvent.click(providerRow("claude-code"));
    fireEvent.click(await screen.findByRole("button", { name: "Claude Code Two" }));
    expect((await screen.findByRole("alert")).textContent).toContain("BB did not set this model");
    expect(host.closePopup).not.toHaveBeenCalled();
  });
  it("says before the tap that another provider opens a new chat", async () => {
    inThread();
    answers.picker = () => ({ ...kept, favorites: [
      { providerId: "codex", model: "codex/one", name: "Codex One" },
      { providerId: "claude-code", model: "claude-code/one", name: "Claude Code One" },
    ] });
    await open();
    expect(calls("picker")).toEqual([{ threadId: "thread-one" }]);
    await waitFor(() => expect(calls("catalog")).toEqual([{ threadId: "thread-one" }]));
    expect(screen.getByRole("button", { name: /^Claude Code One/ }).textContent).toContain("new chat");
    expect(screen.getByRole("button", { name: /^Codex One/ }).textContent).not.toContain("new chat");
    fireEvent.click(providerRow("claude-code"));
    expect(await screen.findByText(/BB will continue the work in a new chat/)).toBeTruthy();
    expect((await screen.findByRole("button", { name: /^Claude Code Two/ })).textContent).toContain("new chat");
    fireEvent.click(screen.getByRole("button", { name: "Back to providers" }));
    fireEvent.click(providerRow("codex"));
    expect((await screen.findByRole("button", { name: /^Codex Two/ })).textContent).not.toContain("new chat");
    expect(host.models.mock.calls[0]![0]).toMatchObject({ environmentId: "environment-one" });
  });
  it("shows why a provider cannot be used and offers none of its models", async () => {
    answers.picker = () => ({ ...kept, favorites: [{ providerId: "pi", model: "pi/one", name: "Pi One" }] });
    await open();
    await waitFor(() => expect(providerRow("pi").textContent).toContain("Not installed"));
    const favorite = screen.getByRole<HTMLButtonElement>("button", { name: /^Pi One/ });
    expect(favorite.disabled).toBe(true);
    expect(favorite.textContent).toContain("Not installed");
    fireEvent.click(providerRow("pi"));
    expect(screen.getByText("It cannot be chosen now.")).toBeTruthy();
    expect(host.models).not.toHaveBeenCalled();
  });
  it("says why the models did not load and loads them on request", async () => {
    host.models.mockResolvedValueOnce({ modelLoadError: { code: "auth_required" }, models: [] });
    await open();
    fireEvent.click(providerRow("codex"));
    expect((await screen.findByRole("alert")).textContent).toContain("Sign-in required");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Codex One" })).toBeTruthy();
  });
});

describe("the search", () => {
  it("finds models and providers, and asks two providers at a time", async () => {
    await open();
    await waitFor(() => expect(providerRow("pi").textContent).toContain("Not installed"));
    const waiting: Record<string, () => void> = {};
    host.models.mockImplementation(({ providerId }: { providerId: string }) =>
      new Promise((resolve) => (waiting[providerId] = () => resolve(modelsOf(providerId)))));
    type("two");
    await waitFor(() => expect(Object.keys(waiting)).toEqual(["codex", "claude-code"]));
    expect(screen.getByRole("status").textContent).toBe("Searching models: 0 of 3");
    await act(async () => waiting["claude-code"]!());
    // A later answer goes below the results on screen, and the one that cannot be used is not asked.
    await act(async () => waiting.codex!());
    await act(async () => waiting["acp-example"]!());
    expect(groups()).toEqual(["Claude Code", "Codex", "Example"]);
    expect(Object.keys(waiting)).not.toContain("pi");
    expect(screen.getByRole("button", { name: /^Claude Code Two/ }).textContent).toContain("Claude Code");
    type("pi");
    expect(order()).toEqual(["pi"]);
    type("zzz");
    expect(screen.getByText("Nothing found")).toBeTruthy();
    expect(host.models).toHaveBeenCalledTimes(3);
  });
  it("searches the lists of the machine and asks for this very chat when a provider is opened", async () => {
    inThread();
    await open();
    await waitFor(() => expect(providerRow("codex").textContent).toContain("Via pool"));
    const places = () => host.models.mock.calls.map(([args]) => [args.providerId, args.hostId, args.environmentId]);
    const late: (() => void)[] = [];
    host.models.mockImplementation(({ providerId, environmentId }: { providerId: string; environmentId?: string }) =>
      environmentId
        ? new Promise((resolve) => late.push(() => resolve({ modelLoadError: null, models: [{ model: "own", displayName: "Codex own" }] })))
        : Promise.resolve(modelsOf(providerId)));
    type("two");
    await waitFor(() => expect(places()).toHaveLength(3));
    expect(places().every(([, hostId, environmentId]) => hostId === "host-one" && environmentId === undefined)).toBe(true);
    type("");
    fireEvent.click(providerRow("codex"));
    await waitFor(() => expect(places().at(-1)).toEqual(["codex", undefined, "environment-one"]));
    // The list of the machine stays on screen until the answer for the chat comes.
    expect(screen.getByRole("button", { name: /^Codex Two/ })).toBeTruthy();
    await act(async () => late[0]!());
    expect(screen.queryByRole("button", { name: /^Codex Two/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Codex own/ })).toBeTruthy();
    type("own");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(places()).toHaveLength(4);
  });
  it("shows the list of the machine while an opened provider answers for the chat", async () => {
    inThread();
    await open();
    await waitFor(() => expect(providerRow("codex").textContent).toContain("Via pool"));
    const own: ((answer: unknown) => void)[] = [];
    let machine: () => Promise<unknown> = async () => modelsOf("codex");
    host.models.mockImplementation(({ environmentId }: { environmentId?: string }) =>
      environmentId ? new Promise((resolve) => own.push(resolve)) : machine());
    fireEvent.click(providerRow("codex"));
    expect(await screen.findByRole("button", { name: /^Codex Two/ })).toBeTruthy();
    await act(async () => own[0]!({ modelLoadError: null, models: [{ model: "own", displayName: "Codex own" }] }));
    expect(screen.queryByRole("button", { name: /^Codex Two/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Codex own/ })).toBeTruthy();
    // A refusal of the machine says nothing while the chat still has to answer.
    fireEvent.click(screen.getByRole("button", { name: "Back to providers" }));
    machine = async () => { throw Error("down"); };
    fireEvent.click(providerRow("claude-code"));
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => own[1]!(modelsOf("claude-code")));
    expect(screen.getByRole("button", { name: /^Claude Code Two/ })).toBeTruthy();
    expect(host.models).toHaveBeenCalledTimes(4);
  });
  it("keeps the failure of an opened provider when a search finds no models on the machine either", async () => {
    host.models.mockImplementation(async ({ projectId }: { projectId?: string }) =>
      projectId ? Promise.reject(Error("down")) : { modelLoadError: null, models: [] });
    await open();
    await waitFor(() => expect(providerRow("codex").textContent).toContain("Via pool"));
    fireEvent.click(providerRow("codex"));
    await screen.findByRole("alert");
    type("two");
    await waitFor(() => expect(host.models).toHaveBeenCalledTimes(4));
    expect(screen.queryByText(/^Searching models/)).toBeNull();
    type("");
    fireEvent.click(providerRow("codex"));
    expect(screen.getByRole("alert")).toBeTruthy();
  });
  it.each(["the machine first", "the chat first"])("reports a failure for the chat when the machine has no models: %s", async (first) => {
    inThread();
    await open();
    await waitFor(() => expect(providerRow("codex").textContent).toContain("Via pool"));
    const answers: { own?: () => void; machine?: () => void } = {};
    host.models.mockImplementation(({ environmentId }: { environmentId?: string }) =>
      new Promise((resolve, reject) => {
        if (environmentId) answers.own = () => reject(Error("down"));
        else answers.machine = () => resolve({ modelLoadError: null, models: [] });
      }));
    fireEvent.click(providerRow("codex"));
    const [now, later] = first === "the machine first" ? [answers.machine, answers.own] : [answers.own, answers.machine];
    await act(async () => now!());
    expect(screen.queryByText("The provider has no available models")).toBeNull();
    await act(async () => later!());
    expect(screen.getByRole("alert")).toBeTruthy();
    host.models.mockImplementation(async () => modelsOf("codex"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: /^Codex Two/ })).toBeTruthy();
  });
  it("asks for nothing more once the search is cleared", async () => {
    await open();
    await waitFor(() => expect(providerRow("codex").textContent).toContain("Via pool"));
    const waiting: (() => void)[] = [];
    host.models.mockImplementation(({ providerId }: { providerId: string }) =>
      new Promise((resolve) => waiting.push(() => resolve(modelsOf(providerId)))));
    type("two");
    await waitFor(() => expect(waiting).toHaveLength(2));
    type("");
    await act(async () => waiting.forEach((answer) => answer()));
    expect(host.models).toHaveBeenCalledTimes(2);
    // The one that was left out is still asked when it is opened.
    fireEvent.click(providerRow("acp-example"));
    await waitFor(() => expect(host.models).toHaveBeenCalledTimes(3));
  });
});

describe("favorites and hidden providers", () => {
  it("keeps a starred model, and leaves the row of a removed one until the next opening", async () => {
    await open();
    fireEvent.click(providerRow("codex"));
    fireEvent.click(await screen.findByRole("button", { name: "Add to favorites: Codex Two" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to providers" }));
    const group = screen.getByRole("region", { name: "Favorites" });
    expect(within(group).getByText("Codex Two")).toBeTruthy();
    fireEvent.click(within(group).getByRole("button", { name: "Remove from favorites: Codex Two" }));
    expect(within(group).getByRole("button", { name: "Add to favorites: Codex Two" })).toBeTruthy();
    const favorite = { providerId: "codex", model: "codex/two", name: "Codex Two" };
    await waitFor(() =>
      expect(calls("favorite")).toEqual([{ favorite, starred: true }, { favorite, starred: false }]));
  });
  it("takes the star back when it was not saved", async () => {
    answers.favorite = () => Promise.reject(Error("disk"));
    await open();
    fireEvent.click(providerRow("codex"));
    fireEvent.click(await screen.findByRole("button", { name: "Add to favorites: Codex Two" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not save");
    expect(screen.getByRole("button", { name: "Add to favorites: Codex Two" })).toBeTruthy();
  });
  it("hides a provider with its favorites in this list only, finds it again and restores it", async () => {
    answers.picker = () => ({ ...kept, favorites: [{ providerId: "codex", model: "codex/one", name: "Codex One" }] });
    await open();
    fireEvent.click(providerRow("codex"));
    fireEvent.click(await screen.findByRole("button", { name: "Hide Codex" }));
    expect(groups()).toEqual(["All providers"]);
    expect(within(screen.getByRole("region")).queryByText("Codex")).toBeNull();
    expect(screen.getByText("Hidden · 1")).toBeTruthy();
    type("codex");
    expect(groups()).toEqual(["Providers"]);
    fireEvent.click(screen.getByRole("button", { name: "Restore Codex" }));
    type("");
    expect(groups()).toContain("Favorites");
    await waitFor(() =>
      expect(calls("visibility")).toEqual([
        { hostId: "host-one", providerId: "codex", hidden: true },
        { hostId: "host-one", providerId: "codex", hidden: false },
      ]));
    expect(host.setSelection).not.toHaveBeenCalled();
  });
});
