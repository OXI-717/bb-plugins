import { describe, it, expect } from "vitest";
import { classifyConnections, type CatalogProvider } from "./catalog";

const provider = (id: string, name = id): CatalogProvider => ({
  id,
  name,
  available: true,
  logoUrl: null,
  icon: "Toolbox",
});
const pool = {
  routing: {
    codex: true,
    claude: true,
    cursor: true,
    devin: true,
    kimi: true,
    zai: true,
    "opencode-go": true,
  },
  accounts: [
    { provider: "codex", enabled: true },
    { provider: "cursor", enabled: true },
  ],
};
describe("connection grouping", () => {
  it("uses routing, not provider name, and removes exact duplicate IDs", () => {
    const rows = classifyConnections(
      [
        provider("codex"),
        provider("codex"),
        provider("acp-cursor", "Cursor"),
        provider("acp-oxi-cursor", "Cursor"),
      ],
      new Map([["acp-cursor", "ready"]]),
      pool,
      [],
      null,
    );
    expect(rows.map((x) => [x.id, x.group])).toEqual([
      ["codex", "pool"],
      ["acp-cursor", "local"],
      ["acp-oxi-cursor", "pool"],
    ]);
  });
  it("lists NeuralDeep with the pool and never as a local connection", () => {
    const row = (routing: Record<string, boolean>, enabled: boolean) =>
      classifyConnections(
        [provider("acp-opencode-neuraldeep", "NeuralDeep")],
        new Map([["acp-opencode-neuraldeep", "ready"]]),
        { routing, accounts: [{ provider: "neuraldeep", enabled }] },
        [],
        null,
      )[0]!;
    expect(row({ neuraldeep: true }, true)).toMatchObject({
      group: "pool", selectable: true, detailCode: "viaPool",
    });
    expect(row({ neuraldeep: true }, false)).toMatchObject({
      group: "pool", selectable: false, detailCode: "noEnabledAccounts",
    });
    expect(row({ neuraldeep: false }, true)).toMatchObject({
      group: "pool", selectable: false, detailCode: "routeDisabled",
    });
  });
  it("lists Antigravity through the pool by its route and the state of the client", () => {
    // As the pool answers: the route is there, the Antigravity accounts are not.
    const row = (routed: boolean, state?: string) =>
      classifyConnections(
        [provider("acp-agy", "Antigravity")],
        new Map(state ? [["acp-agy", state]] : []),
        { routing: { agy: routed }, accounts: [{ provider: "codex", enabled: true }] },
        [],
        null,
      )[0]!;
    expect(row(true, "ready")).toMatchObject({
      group: "pool", selectable: true, detailCode: "viaPool",
    });
    for (const [routed, state, detailCode] of [
      [false, "ready", "routeDisabled"],
      [false, "unauthenticated", "routeDisabled"],
      [true, undefined, "needsCheck"],
      [true, "unauthenticated", "loginRequired"],
      [true, "expired", "reloginRequired"],
      [true, "unsupported_version", "updateRequired"],
      [true, "not_installed", "notInstalled"],
    ] as const)
      expect(row(routed, state)).toMatchObject({
        group: "pool", selectable: false, detailCode,
      });
  });
  it("keeps the Antigravity client that BB brings itself apart from the pooled one", () => {
    const rows = classifyConnections(
      [provider("acp-antigravity", "Antigravity"), provider("acp-agy", "Antigravity")],
      new Map([["acp-antigravity", "ready"], ["acp-agy", "ready"]]),
      { routing: { agy: true }, accounts: [] },
      [],
      null,
    );
    expect(rows.map((x) => [x.id, x.group, x.detailCode])).toEqual([
      ["acp-antigravity", "local", "localAuth"],
      ["acp-agy", "pool", "viaPool"],
    ]);
  });
  it("does not offer confirmed missing Pi or unknown local auth as usable", () => {
    const rows = classifyConnections(
      [provider("pi"), provider("acp-grok")],
      new Map([["pi", "not_installed"]]),
      pool,
      [],
      null,
    );
    expect(rows.every((x) => !x.selectable)).toBe(true);
    expect(rows[0].detail).toBe("Не установлен");
  });
  it("does not call an unknown pooled route local when Pooler is unavailable", () => {
    const [row] = classifyConnections(
      [provider("codex")],
      new Map([["codex", "ready"]]),
      null,
      [],
      null,
    );
    expect(row.group).toBe("pool");
    expect(row.selectable).toBe(false);
  });
  it("recognizes routing off and current-thread bypass without rewriting policy", () => {
    const rows = classifyConnections(
      [provider("codex"), provider("claude-code")],
      new Map([
        ["codex", "ready"],
        ["claude-code", "ready"],
      ]),
      { ...pool, routing: { ...pool.routing, claude: false } },
      [],
      "codex",
    );
    expect(rows.every((x) => x.group === "local" && x.selectable)).toBe(true);
  });
  it("keeps a dedicated pool wrapper unavailable when routing is off", () => {
    const [row] = classifyConnections(
      [provider("acp-oxi-cursor")],
      new Map([["acp-oxi-cursor", "ready"]]),
      { ...pool, routing: { ...pool.routing, cursor: false } },
      [],
      null,
    );
    expect(row.group).toBe("pool");
    expect(row.selectable).toBe(false);
  });
  it("hides only in this chooser and does not hide the current selection implicitly", () => {
    const [row] = classifyConnections(
      [provider("codex")],
      new Map(),
      pool,
      ["codex"],
      null,
    );
    expect(row.hidden).toBe(true);
    expect(row.selectable).toBe(true);
  });
  it("does not equate configured accounts with a successful network probe", () => {
    const [row] = classifyConnections(
      [provider("codex")],
      new Map(),
      pool,
      [],
      null,
    );
    expect(row.detail).toBe("Через пул");
    expect(row.selectable).toBe(true);
  });
  describe("a provider that runs in the BB server", () => {
    const classify = (
      provided: Partial<CatalogProvider>,
      state?: string,
      snapshot: typeof pool | null = pool,
    ) =>
      classifyConnections(
        [{ ...provider("any-engine"), ...provided }],
        new Map(state ? [["any-engine", state]] : []),
        snapshot,
        [],
        null,
      )[0];
    const server = { placement: "server" as const, modelCount: 2 };
    it.each([undefined, "unknown", "ready"])("is offered with models while its state is %s", (state) => {
      expect(classify(server, state)).toMatchObject({
        group: "local", selectable: true, placement: "server", detailCode: "onServer",
        detail: "Работает на сервере BB, не на машине",
      });
      expect(classify(server, state, null).selectable).toBe(true);
    });
    it.each([
      ["unauthenticated", "loginRequired"],
      ["expired", "reloginRequired"],
      ["not_installed", "notInstalled"],
      ["unsupported_version", "updateRequired"],
      ["state-of-a-newer-bb", "needsCheck"],
    ])("stays closed when it reports %s", (state, detailCode) => {
      expect(classify(server, state)).toMatchObject({ selectable: false, detailCode });
    });
    it.each([
      [0, undefined, "serverNoModels"],
      [0, "ready", "serverNoModels"],
      [null, undefined, "needsCheck"],
      [null, "ready", "needsCheck"],
    ])("does not promise a connection with models %s and state %s", (modelCount, state, detailCode) => {
      expect(classify({ ...server, modelCount }, state)).toMatchObject({ selectable: false, detailCode });
    });
    it("stays closed while BB calls it unavailable", () => {
      expect(classify({ ...server, available: false })).toMatchObject({
        selectable: false, detailCode: "connectionUnavailable",
      });
    });
    it("does not open an ordinary provider with an unknown state", () => {
      expect(classify({ modelCount: 2 })).toMatchObject({ selectable: false, detailCode: "needsCheck" });
    });
    it("does not bypass the rules of a pooled route", () => {
      const [row] = classifyConnections(
        [{ ...provider("acp-oxi-cursor"), ...server }],
        new Map(),
        { ...pool, routing: { ...pool.routing, cursor: false } },
        [],
        null,
      );
      expect(row).toMatchObject({ group: "pool", selectable: false, detailCode: "routeDisabled" });
    });
    it("keeps the number of models out of the row", () => {
      expect(classify(server)).not.toHaveProperty("modelCount");
    });
  });
  it("does not leak account identities into a catalog row", () => {
    const rows = classifyConnections(
      [provider("codex")],
      new Map(),
      pool,
      [],
      null,
    );
    expect(JSON.stringify(rows)).not.toMatch(/email|accountId|token/);
  });
});
