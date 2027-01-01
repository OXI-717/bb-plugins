import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelAccess, modelClosedText } from "./model-access.js";
import type { ModelPair } from "./model-access-wire.js";

const HOUR = 3_600_000;
const FLASH = "deepseek-v4.1-flash";
const CHAT = { threadId: "thread-one", client: "host-one", projectId: "project-one" }, KEY = { threadId: null, client: "external_laptop", projectId: null };
const pair = (model: string, threadId: string | null = CHAT.threadId, client: string | null = null): ModelPair => ({ provider: "opencode-go", model, threadId, client, projectId: null });

beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2030, 0, 1, 12) }); });
afterEach(() => { vi.useRealTimers(); });

/** `saved` is what the plugin finds after a restart. */
async function start(saved = new Map<string, unknown>()) {
  const events = { changed: vi.fn(), unstored: vi.fn() };
  const storage = { get: async (key: string) => saved.get(key), set: vi.fn(async (key: string, value: unknown) => { saved.set(key, JSON.parse(JSON.stringify(value))); }) };
  const access = new ModelAccess(storage, () => Date.now(), events);
  await access.initialize();
  return { access, saved, storage, events };
}
async function limited() {
  const f = await start();
  await f.access.setOpen({ provider: "opencode-go", models: [FLASH], expected: [] });
  return f;
}

describe("the list of models without approval", () => {
  it("limits nothing until it is set, and again after it is emptied", async () => {
    const { access } = await start();
    expect(access.limited("opencode-go")).toBe(false);
    expect(access.closed("opencode-go", "any-model", CHAT)).toBeNull();
    expect(access.closed("opencode-go", null, CHAT)).toBeNull();
    await access.setOpen({ provider: "opencode-go", models: [FLASH], expected: [] });
    expect(access.closed("opencode-go", "any-model", CHAT)).toEqual([FLASH]);
    expect(access.closed("claude", "any-model", CHAT)).toBeNull();
    await access.setOpen({ provider: "opencode-go", models: [], expected: [FLASH] });
    expect(access.closed("opencode-go", "any-model", CHAT)).toBeNull();
    expect(access.report().providers).toEqual([]);
  });

  it("compares the whole id, without the name of the provider in front", async () => {
    const { access } = await limited();
    expect(access.closed("opencode-go", FLASH, CHAT)).toBeNull();
    expect(access.closed("opencode-go", `opencode-go/${FLASH}`, CHAT)).toBeNull();
    for (const model of [`${FLASH}-free`, `${FLASH}-fast`, "deepseek-v4.1", FLASH.toUpperCase(), ` ${FLASH}`, `${FLASH} `, `zai/${FLASH}`, `opencode-go/opencode-go/${FLASH}`])
      expect(access.closed("opencode-go", model, CHAT), model).toEqual([FLASH]);
  });

  it("refuses a request without a readable model and offers the owner nothing to open", async () => {
    const { access } = await limited();
    for (const model of [null, undefined, "", "two words", "x".repeat(500)]) expect(access.closed("opencode-go", model, CHAT)).toEqual([FLASH]);
    expect(access.report().refusals).toEqual([]);
  });

  it("is not saved over a change made elsewhere, nor for a provider whose models Pooler cannot read", async () => {
    const { access } = await limited();
    await expect(access.setOpen({ provider: "opencode-go", models: ["other"], expected: [] })).rejects.toThrow(/refresh the page/);
    await expect(access.setOpen({ provider: "cursor", models: ["other"], expected: [] })).rejects.toThrow(/not supported/);
    expect(access.report().providers).toEqual([{ provider: "opencode-go", models: [FLASH] }]);
  });

  it("drops the name of the provider and repeated ids when it is saved", async () => {
    const { access } = await start();
    await access.setOpen({ provider: "opencode-go", models: [`opencode-go/${FLASH}`, FLASH], expected: [] });
    expect(access.report().providers).toEqual([{ provider: "opencode-go", models: [FLASH] }]);
  });

  it("does not save the name of a provider without a model, which could not be read at the next start", async () => {
    const { access, saved } = await limited();
    for (const model of ["opencode-go/", "opencode-go//x"])
      await expect(access.setOpen({ provider: "opencode-go", models: [FLASH, model], expected: [FLASH] }), model).rejects.toThrow(/must follow opencode-go/);
    const { access: later } = await start(saved);
    expect(later.report().providers).toEqual([{ provider: "opencode-go", models: [FLASH] }]);
  });

  it("does not start with a damaged list: that would open everything", async () => {
    await expect(start(new Map([["open-models:v1", { "opencode-go": "all" }]]))).rejects.toThrow();
  });

  it("keeps the old list when the new one cannot be written", async () => {
    const { access, storage } = await limited();
    storage.set.mockRejectedValueOnce(Error("disk full"));
    await expect(access.setOpen({ provider: "opencode-go", models: [], expected: [FLASH] })).rejects.toThrow("disk full");
    expect(access.closed("opencode-go", "any-model", CHAT)).toEqual([FLASH]);
  });
});

describe("a model opened by the owner", () => {
  it("is open for its chat only, and only until its time", async () => {
    const { access } = await limited();
    access.closed("opencode-go", "glm-5.3", CHAT);
    await access.grant({ ...pair("glm-5.3"), hours: 4 });
    expect(access.report()).toMatchObject({ refusals: [], grants: [{ ...pair("glm-5.3"), grantedAt: Date.now(), expiresAt: Date.now() + 4 * HOUR }] });
    expect(access.closed("opencode-go", "glm-5.3", CHAT)).toBeNull();
    expect(access.closed("opencode-go", "opencode-go/glm-5.3", CHAT)).toBeNull();
    expect(access.closed("opencode-go", "glm-5.3-fast", CHAT)).toEqual([FLASH]);
    expect(access.closed("opencode-go", "glm-5.3", { ...CHAT, threadId: "thread-two" })).toEqual([FLASH]);
    expect(access.closed("opencode-go", "glm-5.3", { ...CHAT, threadId: null })).toEqual([FLASH]);
    vi.setSystemTime(Date.now() + 4 * HOUR - 1);
    expect(access.closed("opencode-go", "glm-5.3", CHAT)).toBeNull();
    vi.setSystemTime(Date.now() + 1);
    expect(access.closed("opencode-go", "glm-5.3", CHAT)).toEqual([FLASH]);
    expect(access.report().grants).toEqual([]);
  });

  it("is open for one key when no chat is named", async () => {
    const { access } = await limited();
    access.closed("opencode-go", "glm-5.3", KEY);
    await access.grant({ ...pair("glm-5.3", null, KEY.client), hours: 1 });
    expect(access.closed("opencode-go", "glm-5.3", KEY)).toBeNull();
    expect(access.closed("opencode-go", "glm-5.3", { ...KEY, client: "external_other" })).toEqual([FLASH]);
    // A chat is never covered by a key.
    expect(access.closed("opencode-go", "glm-5.3", { ...KEY, threadId: "thread-one" })).toEqual([FLASH]);
  });

  it("is open for one project of a machine, each of which has a key of its own", async () => {
    const { access } = await limited();
    const one = { threadId: null, client: "host-one", projectId: "project-one" };
    access.closed("opencode-go", "glm-5.3", one);
    await access.grant({ ...pair("glm-5.3", null, "host-one"), projectId: "project-one", hours: 1 });
    expect(access.closed("opencode-go", "glm-5.3", one)).toBeNull();
    for (const projectId of ["project-two", null]) expect(access.closed("opencode-go", "glm-5.3", { ...one, projectId })).toEqual([FLASH]);
  });

  it("is closed with the key it was given to, for good", async () => {
    const { access, storage, saved } = await limited();
    for (const caller of [KEY, { ...KEY, client: "external_other" }]) {
      access.closed("opencode-go", "glm-5.3", caller);
      access.closed("opencode-go", "mimo-v2.6-pro", caller);
      await access.grant({ ...pair("glm-5.3", null, caller.client), hours: 24 });
    }
    storage.set.mockRejectedValueOnce(Error("disk full"));
    await expect(access.forgetClient(KEY.client)).rejects.toThrow("disk full");
    expect(access.closed("opencode-go", "glm-5.3", KEY)).toEqual([FLASH]);
    // The repeated revocation writes what the first one could not.
    await access.forgetClient(KEY.client);
    await access.close();
    const { access: later } = await start(saved);
    expect(later.report().grants.map(row => row.client)).toEqual(["external_other"]);
    expect(later.report().refusals.map(row => row.client)).toEqual(["external_other"]);
  });

  it("can only be one that was refused", async () => {
    const { access } = await limited();
    await expect(access.grant({ ...pair("glm-5.3"), hours: 1 })).rejects.toThrow(/refresh the page/);
    expect(access.report().grants).toEqual([]);
  });

  it("is closed at once on demand, also when that cannot be written", async () => {
    const { access, storage } = await limited();
    access.closed("opencode-go", "glm-5.3", CHAT);
    await access.grant({ ...pair("glm-5.3"), hours: 24 });
    storage.set.mockRejectedValueOnce(Error("disk full"));
    await expect(access.revoke(pair("glm-5.3"))).rejects.toThrow("disk full");
    expect(access.closed("opencode-go", "glm-5.3", CHAT)).toEqual([FLASH]);
  });

  it("stays open over a restart, and no longer than it was given", async () => {
    const first = await limited();
    first.access.closed("opencode-go", "glm-5.3", CHAT);
    first.access.closed("opencode-go", "mimo-v2.6-pro", CHAT);
    await first.access.grant({ ...pair("glm-5.3"), hours: 1 });
    await first.access.close();
    const { access } = await start(first.saved);
    expect(access.report()).toEqual(first.access.report());
    expect(access.closed("opencode-go", "glm-5.3", CHAT)).toBeNull();
    vi.setSystemTime(Date.now() + HOUR);
    const { access: later } = await start(first.saved);
    expect(later.closed("opencode-go", "glm-5.3", CHAT)).toEqual([FLASH]);
  });
});

describe("the list of refusals", () => {
  it("has one row per chat and model, the latest first", async () => {
    const { access } = await limited();
    access.closed("opencode-go", "glm-5.3", CHAT);
    access.closed("opencode-go", "mimo-v2.6-pro", CHAT);
    vi.setSystemTime(Date.now() + 1_000);
    access.closed("opencode-go", "glm-5.3", CHAT);
    expect(access.report().refusals).toEqual([
      { ...pair("glm-5.3"), count: 2, lastAt: Date.now() }, { ...pair("mimo-v2.6-pro"), count: 1, lastAt: Date.now() - 1_000 }]);
    vi.setSystemTime(Date.now() + 7 * 24 * HOUR);
    expect(access.report().refusals).toEqual([]);
  });

  it("is not flooded by one chat", async () => {
    const { access } = await limited();
    access.closed("opencode-go", "glm-5.3", { ...CHAT, threadId: "thread-quiet" });
    for (let i = 0; i < 100; i++) access.closed("opencode-go", `model-${i}`, CHAT);
    const { refusals } = access.report();
    expect(refusals.filter(row => row.threadId === CHAT.threadId).map(row => row.model)).toEqual(expect.arrayContaining(["model-90", "model-99"]));
    expect(refusals).toHaveLength(11);
    for (let i = 0; i < 100; i++) access.closed("opencode-go", "glm-5.3", { ...CHAT, threadId: `thread-${i}` });
    expect(access.report().refusals).toHaveLength(50);
  });

  it("is written once for many refusals, and the page hears of it once", async () => {
    const { access, storage, events } = await limited();
    storage.set.mockClear(); events.changed.mockClear();
    for (let i = 0; i < 30; i++) access.closed("opencode-go", "glm-5.3", CHAT);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(storage.set).toHaveBeenCalledOnce();
    expect(events.changed).toHaveBeenCalledOnce();
    storage.set.mockRejectedValueOnce(Error("disk full"));
    access.closed("opencode-go", "glm-5.3", CHAT);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events.unstored).toHaveBeenCalledOnce();
    expect(access.report().refusals).toHaveLength(1);
  });
});

it("names the model, what to use instead and where the owner can open it, in both languages", () => {
  const text = modelClosedText("OpenCode Go", "opencode-go", "opencode-go/glm-5.3", [FLASH]);
  for (const part of ["Модель glm-5.3 в OpenCode Go закрыта", `используйте ${FLASH}`, "«Модели без подтверждения»", "closed model glm-5.3 of OpenCode Go", `use ${FLASH}`, '"Models without approval"'])
    expect(text).toContain(part);
  // What a client sends is not repeated unless it is an id.
  expect(modelClosedText("OpenCode Go", "opencode-go", "two\nwords", [FLASH])).not.toContain("words");
  expect(modelClosedText("Anthropic", "claude", "model-one", ["model-two"])).toContain("section Claude");
});
