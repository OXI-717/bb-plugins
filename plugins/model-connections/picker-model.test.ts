import { describe, expect, it } from "vitest";
import { classifyConnections } from "./catalog";
import { copy } from "./copy";
import {
  groupProviders,
  isOutdated,
  matchesModel,
  matchesProvider,
  stateOf,
  type Arrangement,
  type PickerProvider,
} from "./picker-model";

const t = copy.en;
const provider = (id: string, displayName = id): PickerProvider => ({
  id,
  displayName,
  available: true,
  logoUrl: null,
});
const arrangement = (change: Partial<Arrangement> = {}): Arrangement => ({
  groups: null,
  favorites: [],
  hidden: [],
  ...change,
});
const star = { providerId: "codex", model: "model-one", name: "Model one" };
const ids = (sections: ReturnType<typeof groupProviders>) =>
  sections.map((section) => [section.group, section.providers.map((p) => p.id)]);

describe("the order of the model list", () => {
  const providers = ["claude-code", "codex", "bb-harness", "pi"].map((id) => provider(id));
  it("names no group until the pool has confirmed one", () => {
    expect(ids(groupProviders(providers, arrangement({ hidden: ["pi"] })))).toEqual([
      ["all", ["claude-code", "codex", "bb-harness"]],
    ]);
  });
  it("puts a provider in the pool group by the answer of the pool, never by its name", () => {
    expect(
      ids(groupProviders(providers, arrangement({ groups: { codex: "pool", "claude-code": "local" } }))),
    ).toEqual([
      ["pool", ["codex"]],
      ["local", ["claude-code", "bb-harness", "pi"]],
    ]);
    expect(
      ids(groupProviders(providers, arrangement({ groups: { "bb-harness": "pool" } })))[0],
    ).toEqual(["pool", ["bb-harness"]]);
  });
  it("offers a new order only when a row would stand elsewhere", () => {
    const shown = arrangement({ groups: { codex: "pool" }, favorites: [star] });
    expect(isOutdated(providers, shown, shown)).toBe(false);
    // A provider that is gone from BB, and a favorite that was just removed, move nothing.
    expect(
      isOutdated(providers, shown, arrangement({ groups: { codex: "pool", gone: "pool" } })),
    ).toBe(false);
    for (const known of [
      arrangement({ groups: { codex: "local" }, favorites: [star] }),
      arrangement({ groups: { codex: "pool" }, hidden: ["pi"] }),
      arrangement({ groups: { codex: "pool" }, favorites: [star, { ...star, model: "two" }] }),
    ])
      expect(isOutdated(providers, shown, known)).toBe(true);
    expect(isOutdated(providers, arrangement(), arrangement({ groups: {} }))).toBe(true);
  });
});

describe("the state of a provider", () => {
  const row = (state: string | undefined, pool: Parameters<typeof classifyConnections>[2], late = false) =>
    classifyConnections(
      [{ id: "codex", name: "Codex", available: true, logoUrl: null, icon: "Bot" }],
      new Map(state ? [["codex", state]] : []),
      pool,
      [],
      null,
      late,
    )[0]!;
  const codex = provider("codex");
  const pooled = { routing: { codex: true }, accounts: [{ provider: "codex", enabled: true }] };
  it("refuses what is known not to work and says why", () => {
    for (const [answer, text] of [
      [row("not_installed", pooled), "Not installed"],
      [row("unauthenticated", { routing: { codex: false }, accounts: [] }), "Sign-in required"],
      [row("ready", { routing: { codex: true }, accounts: [] }), "No enabled accounts"],
    ] as const)
      expect(stateOf(t, codex, answer, "ready")).toEqual({ text, blocked: true });
    expect(stateOf(t, { ...codex, available: false }, undefined, "checking")).toEqual({
      text: "Connection unavailable",
      blocked: true,
    });
    // The machine answered and does not have this provider.
    expect(stateOf(t, codex, undefined, "ready").blocked).toBe(true);
  });
  it("leaves the choice open while nothing is known", () => {
    for (const [answer, check, text] of [
      [undefined, "checking", "Checking…"],
      [undefined, "failed", "State not checked"],
      [row("ready", null, true), "ready", "Pool did not respond in time"],
      [row("ready", null), "ready", "Pool unavailable"],
      [row(undefined, { routing: { codex: false }, accounts: [] }), "ready", "Connection check needed"],
      [row("ready", pooled), "ready", "Via pool"],
    ] as const)
      expect(stateOf(t, codex, answer, check)).toEqual({ text, blocked: false });
  });
});

describe("the search", () => {
  const codex = provider("codex", "Codex");
  const model = { model: "vendor/fast-1", displayName: "Fast One", routeProviderLabel: "Vendor" };
  it("finds a model by its name, its provider and its route together", () => {
    for (const query of ["fast", "  FAST one ", "codex fast", "vendor/fast", "vendor one"])
      expect(matchesModel(codex, model, query)).toBe(true);
    for (const query of ["slow", "fast slow"])
      expect(matchesModel(codex, model, query)).toBe(false);
  });
  it("does not list every model of a provider for its name alone", () => {
    expect(matchesModel(codex, model, "codex")).toBe(false);
    expect(matchesProvider(codex, "Cod")).toBe(true);
    expect(matchesProvider(codex, "codex fast")).toBe(false);
  });
});
