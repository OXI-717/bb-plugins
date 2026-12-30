import { describe, it, expect } from "vitest";
import {
  affectedSnapshots,
  countThreadExclusions,
  planSweep,
  planRoot,
  planPrune,
  DAY,
  type Snapshot,
  type Config,
} from "./policy.js";
const HOUR = 3_600_000;
const now = 100 * DAY;
const config: Config = {
  inactivityDays: 14,
  sinceInstallAt: DAY,
  keepThreadIds: [],
  detachActiveDescendants: false,
};
const t = (id: string, extra: Partial<Snapshot> = {}): Snapshot => ({
  id,
  title: id,
  parentThreadId: null,
  lifecycleOwnerThreadId: null,
  sourceThreadId: null,
  visibility: "visible",
  latestAttentionAt: 70 * DAY,
  status: "idle",
  pinnedAt: null,
  workspace: "clean",
  ...extra,
});
const ids = (p: ReturnType<typeof planSweep>) => p.actions.map((a) => a.rootId);
describe("archive policy", () => {
  it("uses inclusive 14 day cutoff, preserves install backlog", () => {
    expect(
      ids(
        planSweep(
          [
            t("edge", { latestAttentionAt: 86 * DAY }),
            t("fresh", { latestAttentionAt: 86 * DAY + 1 }),
            t("backlog", { latestAttentionAt: 0 }),
          ],
          config,
          now,
        ),
      ),
    ).toEqual(["edge"]);
  });
  it.each(["parentThreadId", "lifecycleOwnerThreadId"] as const)(
    "recent descendant through %s protects root",
    (key) => {
      expect(
        ids(
          planSweep(
            [t("root"), t("child", { [key]: "root", latestAttentionAt: now })],
            config,
            now,
          ),
        ),
      ).toEqual([]);
    },
  );
  it.each([
    { pinnedAt: 1 },
    { title: "📌 permanent" },
    { id: "keep" },
    { workspace: "dirty" },
    { workspace: "unknown" },
  ] as Partial<Snapshot>[])(
    "protects every member and ancestor: %j",
    (extra) => {
      expect(
        ids(
          planSweep(
            [t("root"), t("child", { parentThreadId: "root", ...extra })],
            { ...config, keepThreadIds: ["keep"] },
            now,
          ),
        ),
      ).toEqual([]);
    },
  );
  it("archives a quiet multi-level tree once", () => {
    expect(
      planSweep(
        [
          t("r"),
          t("c", { parentThreadId: "r" }),
          t("g", { lifecycleOwnerThreadId: "c" }),
        ],
        config,
        now,
      ).actions[0].archiveIds,
    ).toEqual(["r", "c", "g"]);
  });
  it("detaches recent parent-linked branch with its descendants", () => {
    const p = planSweep(
      [
        t("r"),
        t("c", { parentThreadId: "r", latestAttentionAt: now }),
        t("g", { parentThreadId: "c" }),
      ],
      { ...config, detachActiveDescendants: true },
      now,
    );
    expect(p.actions[0]).toEqual({
      rootId: "r",
      detachIds: ["c"],
      archiveIds: ["r"],
    });
  });
  it("cannot detach immutable owner or hidden source dependencies", () => {
    for (const extra of [
      { lifecycleOwnerThreadId: "r" },
      { sourceThreadId: "r", visibility: "hidden" as const },
    ]) {
      const p = planSweep(
        [t("r"), t("c", { ...extra, latestAttentionAt: now })],
        { ...config, detachActiveDescendants: true },
        now,
      );
      expect(p.actions).toEqual([]);
      expect(p.blocked.length).toBeGreaterThan(0);
    }
  });
  it("detects cycles and dangling references without archiving", () => {
    expect(
      ids(
        planSweep(
          [t("a", { parentThreadId: "b" }), t("b", { parentThreadId: "a" })],
          config,
          now,
        ),
      ),
    ).toEqual([]);
    expect(
      ids(planSweep([t("a", { parentThreadId: "missing" })], config, now)),
    ).toEqual([]);
  });
  it("queued work and waiting interactions protect ancestors", () => {
    for (const extra of [{ busy: true }, { status: "pending" }])
      expect(
        ids(
          planSweep(
            [t("r"), t("c", { parentThreadId: "r", ...extra })],
            config,
            now,
          ),
        ),
      ).toEqual([]);
  });
  it("allows archiving a quiet thread when its working directory is definitely missing, while keeping dirty, unknown and other protections", () => {
    const rows = [
      t("missing-root", { workspace: "missing" }),
      t("dirty-root", { workspace: "dirty" }),
      t("unknown-root", { workspace: "unknown" }),
      t("missing-pinned", { workspace: "missing", pinnedAt: 1 }),
      t("missing-permanent", { workspace: "missing", permanent: true }),
      t("missing-kept", { workspace: "missing" }),
      t("missing-hidden", { workspace: "missing", visibility: "hidden" }),
      t("missing-busy", { workspace: "missing", busy: true }),
      t("missing-running", { workspace: "missing", status: "running" }),
      t("missing-with-live-child", { workspace: "missing" }),
      t("live-child", { parentThreadId: "missing-with-live-child", latestAttentionAt: now }),
    ];
    expect(
      ids(planSweep(rows, { ...config, keepThreadIds: ["missing-kept"] }, now)),
    ).toEqual(["missing-root"]);
  });
});
describe("prune", () => {
  it("keeps target subtree, detaches target and active sibling, archives old ancestors and quiet branches", () => {
    const p = planPrune(
      [
        t("r"),
        t("mid", { parentThreadId: "r" }),
        t("keep", { parentThreadId: "mid", latestAttentionAt: now }),
        t("child", { parentThreadId: "keep" }),
        t("side", { parentThreadId: "r" }),
        t("active", { parentThreadId: "r", latestAttentionAt: now }),
      ],
      config,
      now,
      "keep",
    );
    expect(p.detachIds).toContain("keep");
    expect(p.actions[0].archiveIds).toEqual(["r", "mid", "side"]);
    expect(p.actions[0].detachIds).toContain("active");
  });
  it("explicit prune may handle pre-install backlog", () => {
    expect(
      planPrune(
        [t("r", { latestAttentionAt: 0 }), t("k", { parentThreadId: "r" })],
        config,
        now,
        "k",
      ).actions[0].rootId,
    ).toBe("r");
  });
  it("blocks immutable lifecycle owner without partial detach", () => {
    const p = planPrune(
      [t("r"), t("k", { parentThreadId: "r", lifecycleOwnerThreadId: "r" })],
      config,
      now,
      "k",
    );
    expect(p.actions).toEqual([]);
    expect(p.detachIds).toEqual([]);
    expect(p.blocked.join()).toContain("lifecycle");
  });
  it("preserves pinned old ancestor", () => {
    expect(
      planPrune(
        [t("r", { pinnedAt: 1 }), t("k", { parentThreadId: "r" })],
        config,
        now,
        "k",
      ).actions,
    ).toEqual([]);
  });
});
it.each([false, true])(
  "retains active subtrees across roots (detach=%s)",
  (detachActiveDescendants) => {
    const p = planSweep(
      [
        t("r1"),
        t("r2"),
        t("a", { parentThreadId: "r1", latestAttentionAt: now }),
        t("leaf", { parentThreadId: "a", lifecycleOwnerThreadId: "r2" }),
      ],
      { ...config, detachActiveDescendants },
      now,
    );
    expect(ids(p)).toEqual(detachActiveDescendants ? ["r1"] : []);
    expect(p.actions.flatMap((a) => a.archiveIds)).not.toContain("leaf");
  },
);
it("prune selects quiet side branches beneath a recent ancestor", () => {
  const p = planPrune(
    [
      t("r", { latestAttentionAt: now }),
      t("target", { parentThreadId: "r", latestAttentionAt: now }),
      t("side", { parentThreadId: "r" }),
    ],
    config,
    now,
    "target",
  );
  expect(p.detachIds).toEqual(["target"]);
  expect(ids(p)).toEqual(["side"]);
});
it("protects a kept branch across independent root ownership", () => {
  const p = planSweep(
    [
      t("r1"),
      t("r2"),
      t("kept", { parentThreadId: "r1", pinnedAt: 1 }),
      t("leaf", { parentThreadId: "kept", lifecycleOwnerThreadId: "r2" }),
    ],
    { ...config, detachActiveDescendants: true },
    now,
  );
  expect(ids(p)).toEqual([]);
});
it("prune never archives target descendants through a second ancestor owner", () => {
  const p = planPrune(
    [
      t("r2"),
      t("r1", { parentThreadId: "r2" }),
      t("target", { parentThreadId: "r1", latestAttentionAt: now }),
      t("leaf", { parentThreadId: "target", lifecycleOwnerThreadId: "r2" }),
    ],
    config,
    now,
    "target",
  );
  expect(ids(p)).toEqual(["r1"]);
  expect(p.actions.flatMap((a) => a.archiveIds)).not.toContain("leaf");
});
describe("permanent metadata", () => {
  it.each([
    "VPN - GLM",
    "GROWTH. AUTOMATION",
    "📌 ДЕНЬ",
    "DB",
    "BB_MIMO_V26_PRO_READY_20260922",
    "АВТОПИЛОТ",
    "A 1 Я 😀",
  ])("protects %s and its ancestors", (title) => {
    expect(
      ids(
        planSweep(
          [t("r"), t("c", { parentThreadId: "r", title, permanent: true })],
          config,
          now,
        ),
      ),
    ).toEqual([]);
  });
  it.each(["DB", "АВТОПИЛОТ", "Handoff: VPN Kimi", "", "A", "Я", "12 - 😀", "vpn", "День", null])(
    "does not protect %j by title alone",
    (title) => {
      expect(ids(planSweep([t("r", { title })], config, now))).toEqual(["r"]);
    },
  );
  it("keeps legacy pin-prefix protection and counts overlapping reasons independently", () => {
    const rows = [
      t("a", { title: "📌 ДЕНЬ", pinnedAt: 1 }),
      t("b", { title: "DB", permanent: true }),
      t("c", { title: "Handoff: VPN Kimi" }),
      t("archived", { title: "OLD", archived: true }),
    ];
    expect(
      countThreadExclusions(rows, { ...config, keepThreadIds: ["a", "c"] }),
    ).toEqual({ pinned: 1, pinPrefix: 1, permanent: 1, keepThreadIds: 2, automation: 0, automationsUnavailable: 0 });
  });
});
it("preserves legacy pin-prefix protection from fallback without uppercase fallback protection", () => {
  const pin = t("p", { title: null, titleFallback: "📌 permanent" });
  const upper = t("u", { title: null, titleFallback: "PERMANENT" });
  expect(ids(planSweep([pin, upper], config, now))).toEqual(["u"]);
  expect(countThreadExclusions([pin, upper], config)).toEqual({
    pinned: 0,
    pinPrefix: 1,
    permanent: 0,
    keepThreadIds: 0, automation: 0, automationsUnavailable: 0,
  });
});

describe("unarchive grace extension", () => {
  it("extends inactivity window and resets grace from lastUnarchivedAt", () => {
    const extConfig = { ...config, inactivityDays: 14, unarchiveGraceMultiplier: 2 };
    // Quiet for 20 days (>14d), but unarchived once -> effective window 28d -> stays active!
    const extended = t("ext", {
      latestAttentionAt: now - 20 * DAY,
      unarchiveCount: 1,
    });
    // Quiet for 30 days (>28d) -> eligible for re-archive
    const expired = t("exp", {
      latestAttentionAt: now - 30 * DAY,
      unarchiveCount: 1,
    });
    // Quiet for 60 days, but freshly unarchived 2 days ago -> stays active!
    const freshlyUnarchived = t("fresh", {
      latestAttentionAt: now - 60 * DAY,
      unarchiveCount: 1,
      lastUnarchivedAt: now - 2 * DAY,
    });
    expect(
      ids(planSweep([extended, expired, freshlyUnarchived], extConfig, now)),
    ).toEqual(["exp"]);
  });
});

describe("child inactivity", () => {
  const branch = (extra: Partial<Snapshot> = {}) => [
    t("root", { permanent: true }),
    t("parent", { parentThreadId: "root", status: "running" }),
    t("worker", {
      lifecycleOwnerThreadId: "parent",
      latestAttentionAt: now - 6 * HOUR,
      ...extra,
    }),
  ];
  const childAction = (rows: Snapshot[], settings = config) =>
    planRoot(rows, settings, now, "worker", undefined, [], "child");

  it.each([
    ["idle", 6 * HOUR],
    ["error", 14 * DAY],
  ] as const)("archives a quiet %s cascade once", (status, quietMs) => {
    const rows = [
      t("leaf", { parentThreadId: "worker" }),
      ...branch({ status, latestAttentionAt: now - quietMs }),
    ];
    const actions = planSweep(rows, config, now).actions;
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      scope: "child", rootId: "worker", detachIds: [],
    });
    expect([...actions[0].archiveIds].sort()).toEqual(["leaf", "worker"]);
    expect(childAction(rows)).toEqual(actions[0]);
    expect(planSweep(rows, config, now, false).actions).toEqual([]);
  });

  it("uses root level one, default 6h child cutoff, explicit hours, legacy days compatibility and keeps root cutoff at 14 days", () => {
    const rows = branch().slice(0, 2);
    rows[1].status = "idle";
    expect(ids(planSweep(rows, config, now))).toEqual([]);
    expect(ids(planSweep(rows, { ...config, childMinDepth: 2 }, now))).toEqual(["parent"]);
    // Default 6 hours inclusive: 6h quiet is eligible, 6h - 1ms stays live.
    expect(ids(planSweep(branch({ latestAttentionAt: now - 6 * HOUR }), config, now))).toEqual(["worker"]);
    expect(ids(planSweep(branch({ latestAttentionAt: now - 6 * HOUR + 1 }), config, now))).toEqual([]);
    // Root inactivity threshold stays 14 days and is unaffected by the 6h child cutoff.
    expect(ids(planSweep([t("young-root", { latestAttentionAt: now - 6 * HOUR })], config, now))).toEqual([]);
    expect(ids(planSweep([t("young-root", { latestAttentionAt: now - 13 * DAY })], config, now))).toEqual([]);
    // Non-power-of-two hour boundary (7h) must remain exact without day-fraction rounding drift.
    const cfg7h: Config = { ...config, childInactivityHours: 7 };
    expect(ids(planSweep(branch({ latestAttentionAt: now - 7 * HOUR }), cfg7h, now))).toEqual(["worker"]);
    expect(ids(planSweep(branch({ latestAttentionAt: now - 7 * HOUR + 1 }), cfg7h, now))).toEqual([]);
    // Legacy childInactivityDays remains compatible when childInactivityHours is unset.
    expect(ids(planSweep(branch({ latestAttentionAt: now - DAY }), { ...config, childInactivityDays: 2 }, now))).toEqual([]);
    expect(ids(planSweep(branch({ latestAttentionAt: now - 2 * DAY }), { ...config, childInactivityDays: 2 }, now))).toEqual(["worker"]);
    // Explicit childInactivityHours takes precedence over legacy childInactivityDays.
    const both: Config = { ...config, childInactivityHours: 6, childInactivityDays: 2 };
    expect(ids(planSweep(branch({ latestAttentionAt: now - 6 * HOUR }), both, now))).toEqual(["worker"]);
    // Invalid childInactivityHours fails closed.
    for (const bad of [0, -1, NaN, Infinity]) {
      expect(ids(planSweep(branch({ latestAttentionAt: now - 10 * DAY }), { ...config, childInactivityHours: bad }, now))).toEqual([]);
    }
    // Missing working copy does not protect a quiet child by itself.
    expect(ids(planSweep(branch({ workspace: "missing" }), config, now))).toEqual(["worker"]);
  });

  it("extends the hourly child threshold with unarchiveGraceMultiplier", () => {
    const ext = { ...config, unarchiveGraceMultiplier: 2 };
    // 6h * 2 = 12h after one unarchive.
    expect(ids(planSweep(branch({ latestAttentionAt: now - 11 * HOUR, unarchiveCount: 1 }), ext, now))).toEqual([]);
    expect(ids(planSweep(branch({ latestAttentionAt: now - 12 * HOUR, unarchiveCount: 1 }), ext, now))).toEqual(["worker"]);
  });

  it("protects errored child branches for the larger of child and root windows", () => {
    const cfg7d: Config = { ...config, inactivityDays: 7 };
    // Idle child still archives after 7h (6h default window).
    expect(ids(planSweep(branch({ status: "idle", latestAttentionAt: now - 7 * HOUR }), cfg7d, now))).toEqual(["worker"]);
    // Errored child stays live after 7h and just under 7d, and archives at/after 7d.
    const err7h = branch({ status: "error", latestAttentionAt: now - 7 * HOUR });
    expect(ids(planSweep(err7h, cfg7d, now))).toEqual([]);
    expect(typeof childAction(err7h, cfg7d)).toBe("string");
    const errUnder7d = branch({ status: "error", latestAttentionAt: now - 7 * DAY + 1 });
    expect(ids(planSweep(errUnder7d, cfg7d, now))).toEqual([]);
    expect(typeof childAction(errUnder7d, cfg7d)).toBe("string");
    const errAt7d = branch({ status: "error", latestAttentionAt: now - 7 * DAY });
    expect(ids(planSweep(errAt7d, cfg7d, now))).toEqual(["worker"]);
    expect(childAction(errAt7d, cfg7d)).toMatchObject({ scope: "child", rootId: "worker" });
    expect(ids(planSweep(branch({ status: "error", latestAttentionAt: now - 7 * DAY - 1 }), cfg7d, now))).toEqual(["worker"]);

    // When the child window is larger than the root window, the child window applies.
    const cfgChildLarger: Config = { ...cfg7d, childInactivityHours: 10 * 24 };
    expect(ids(planSweep(branch({ status: "error", latestAttentionAt: now - 8 * DAY }), cfgChildLarger, now))).toEqual([]);
    expect(ids(planSweep(branch({ status: "error", latestAttentionAt: now - 10 * DAY + 1 }), cfgChildLarger, now))).toEqual([]);
    expect(ids(planSweep(branch({ status: "error", latestAttentionAt: now - 10 * DAY }), cfgChildLarger, now))).toEqual(["worker"]);
    // Legacy childInactivityDays larger than root window behaves the same.
    const cfgLegacyLarger: Config = { ...cfg7d, childInactivityDays: 10 };
    expect(ids(planSweep(branch({ status: "error", latestAttentionAt: now - 8 * DAY }), cfgLegacyLarger, now))).toEqual([]);
    expect(ids(planSweep(branch({ status: "error", latestAttentionAt: now - 10 * DAY }), cfgLegacyLarger, now))).toEqual(["worker"]);

    // Unarchive grace extends the errored child window the same way.
    const ext7d: Config = { ...cfg7d, unarchiveGraceMultiplier: 2 };
    expect(ids(planSweep(branch({ status: "error", latestAttentionAt: now - 14 * DAY + 1, unarchiveCount: 1 }), ext7d, now))).toEqual([]);
    expect(ids(planSweep(branch({ status: "error", latestAttentionAt: now - 14 * DAY, unarchiveCount: 1 }), ext7d, now))).toEqual(["worker"]);
    const extChildLarger: Config = { ...cfgChildLarger, unarchiveGraceMultiplier: 2 };
    expect(ids(planSweep(branch({ status: "error", latestAttentionAt: now - 20 * DAY + 1, unarchiveCount: 1 }), extChildLarger, now))).toEqual([]);
    expect(ids(planSweep(branch({ status: "error", latestAttentionAt: now - 20 * DAY, unarchiveCount: 1 }), extChildLarger, now))).toEqual(["worker"]);
  });

  describe("errorInactivityHours", () => {
    const failed = (quietMs: number, extra: Partial<Snapshot> = {}) =>
      branch({ status: "error", latestAttentionAt: now - quietMs, ...extra });
    const cfg7d: Config = { ...config, inactivityDays: 7 };
    const cfg24h: Config = { ...cfg7d, errorInactivityHours: 24 };

    it("keeps the seven days of inactivityDays while it is unset", () => {
      expect(ids(planSweep(failed(7 * DAY - 1), cfg7d, now))).toEqual([]);
      expect(ids(planSweep(failed(7 * DAY), cfg7d, now))).toEqual(["worker"]);
    });

    it("never shortens a longer child threshold", () => {
      const longChild: Config = { ...cfg24h, childInactivityHours: 48 };
      expect(ids(planSweep(failed(47 * HOUR), longChild, now))).toEqual([]);
      expect(ids(planSweep(failed(48 * HOUR), longChild, now))).toEqual(["worker"]);
    });

    it("is extended after an unarchive", () => {
      const grace: Config = { ...cfg24h, unarchiveGraceMultiplier: 2 };
      expect(ids(planSweep(failed(47 * HOUR, { unarchiveCount: 1 }), grace, now))).toEqual([]);
      expect(ids(planSweep(failed(48 * HOUR, { unarchiveCount: 1 }), grace, now))).toEqual(["worker"]);
    });
  });

  it("keeps ancestors whose archive would take an errored descendant along", () => {
    const cfg7d: Config = { ...config, inactivityDays: 7 };
    const withGrandchild = (grandchildAt: number) => [
      ...branch({ status: "idle", latestAttentionAt: now - 30 * DAY }),
      t("grandchild", {
        parentThreadId: "worker",
        status: "error",
        latestAttentionAt: grandchildAt,
      }),
    ];
    expect(planSweep(withGrandchild(now - 7 * HOUR), cfg7d, now).actions).toEqual([]);
    expect(typeof childAction(withGrandchild(now - 7 * HOUR), cfg7d)).toBe("string");
    expect(planSweep(withGrandchild(now - 7 * DAY + 1), cfg7d, now).actions).toEqual([]);
    expect(planSweep(withGrandchild(now - 7 * DAY), cfg7d, now).actions).toMatchObject([
      { scope: "child", rootId: "worker", archiveIds: ["worker", "grandchild"] },
    ]);

    // Also holds through an archived intermediary.
    const viaBridge = [
      ...branch({ status: "idle", latestAttentionAt: now - 30 * DAY }),
      t("bridge", { archived: true, parentThreadId: "worker" }),
      t("grandchild", {
        parentThreadId: "bridge",
        status: "error",
        latestAttentionAt: now - 7 * HOUR,
      }),
    ];
    expect(planSweep(viaBridge, cfg7d, now).actions).toEqual([]);
    expect(typeof childAction(viaBridge, cfg7d)).toBe("string");
  });

  it.each([
    { latestAttentionAt: now - 6 * HOUR + 1 }, { latestAttentionAt: NaN },
    { latestAttentionAt: 0 }, { busy: true }, { status: "running" },
    { status: "error" },
    { pinnedAt: 1 }, { titleFallback: "📌 worker", title: null },
    { permanent: true }, { visibility: "hidden" },
    { workspace: "dirty" }, { workspace: "unknown" },
    { lastUnarchivedAt: now }, { unarchiveCount: 1 },
  ] satisfies Partial<Snapshot>[])("keeps an ineligible cascade member: %j", (extra) => {
    const rows = [...branch(), t("leaf", {
      parentThreadId: "worker", latestAttentionAt: now - 6 * HOUR, ...extra,
    })];
    const settings = { ...config, unarchiveGraceMultiplier: 2 };
    expect(planSweep(rows, settings, now).actions).toEqual([]);
    expect(typeof childAction(rows, settings)).toBe("string");
  });

  it("checks live descendants across archived intermediaries", () => {
    const rows = [
      ...branch(),
      t("bridge", { archived: true, parentThreadId: "worker" }),
      t("leaf", { parentThreadId: "bridge" }),
    ];
    expect(childAction(rows)).toMatchObject({ archiveIds: ["worker", "leaf"] });
    rows[4].busy = true;
    expect(planSweep(rows, config, now).actions).toEqual([]);
    expect(typeof childAction(rows)).toBe("string");
  });

  it("archives quiet siblings while preserving pinned ancestors and their branches", () => {
    const rows = [
      ...branch({ pinnedAt: 1 }),
      t("child", { parentThreadId: "worker" }),
      t("sibling", { parentThreadId: "parent" }),
    ];
    expect(ids(planSweep(rows, config, now))).toEqual(["sibling"]);
  });

  it("rechecks exclusions and current ancestry", () => {
    expect(typeof childAction(branch(), { ...config, keepThreadIds: ["worker"] })).toBe("string");
    for (const extra of [
      { lifecycleOwnerThreadId: "root" },
      { lifecycleOwnerThreadId: "missing" },
      { parentThreadId: "root" },
      { lifecycleOwnerThreadId: "worker" },
    ]) {
      const rows = branch(extra);
      expect(ids(planSweep(rows, config, now))).toEqual([]);
      expect(typeof childAction(rows)).toBe("string");
    }
  });

  it("rejects shared or duplicate members including archived cascade links", () => {
    for (const malformed of [
      [t("bridge", { parentThreadId: "worker", lifecycleOwnerThreadId: "root", archived: true })],
      [t("leaf", { parentThreadId: "worker" }), t("leaf", { parentThreadId: "worker" })],
      [t("parent", { parentThreadId: "root" })],
    ]) {
      const rows = [...branch(), ...malformed];
      expect(planSweep(rows, config, now).actions).toEqual([]);
      expect(typeof childAction(rows)).toBe("string");
    }
  });

  it("leaves a root action and its pending detach cascade alone", () => {
    const rows = branch();
    rows[0].permanent = false;
    const plan = planSweep(rows, { ...config, detachActiveDescendants: true }, now);
    expect(plan.actions).toEqual([{ rootId: "root", archiveIds: ["root"], detachIds: ["parent"] }]);
  });
});

it("ignores the pin and the activity of an archived thread", () => {
  const archived = t("old", { parentThreadId: "root", archived: true, pinnedAt: 1, latestAttentionAt: now });
  expect(ids(planSweep([t("root"), archived], config, now))).toEqual(["root"]);
});

it("lists a cascade in inventory order, so that two reads of it can be compared", () => {
  const rows = [t("leaf", { parentThreadId: "child" }), t("child", { parentThreadId: "root" }), t("root")];
  const plan = planSweep(rows, config, now);
  expect(plan.actions[0].archiveIds).toEqual(["leaf", "child", "root"]);
  expect(affectedSnapshots(rows, plan)).toEqual(rows);
});

// The plugin plans inside the BB server process: rescanning the archived
// history for every live thread freezes the server for everybody.
it.each([
  ["a sweep", (rows: Snapshot[]) => planSweep(rows, config, now)],
  ["a root revalidation", (rows: Snapshot[]) => planRoot(rows, config, now, "quiet")],
  ["a prune", (rows: Snapshot[]) => planPrune(rows, config, now, "live0")],
  ["the affected threads", (rows: Snapshot[]) =>
    affectedSnapshots(rows, { ...planSweep([], config, now), detachIds: rows.map((row) => row.id) })],
])("keeps the work of planning %s proportional to the inventory", (_name, plan) => {
  let ownerReads = 0;
  const row = (id: string, parentThreadId: string | null, extra: Partial<Snapshot> = {}) =>
    Object.defineProperty(t(id, extra), "parentThreadId", {
      enumerable: true,
      get: () => {
        ownerReads++;
        return parentThreadId;
      },
    });
  const rows = [row("quiet", null)];
  for (let root = 0; root < 150; root++) {
    rows.push(row("live" + root, null, { latestAttentionAt: now }));
    for (let depth = 0; depth < 20; depth++)
      rows.push(row(`old${root}-${depth}`, depth ? `old${root}-${depth - 1}` : "live" + root, { archived: true }));
  }
  plan(rows);
  expect(ownerReads).toBeLessThan(rows.length * 20);
});
