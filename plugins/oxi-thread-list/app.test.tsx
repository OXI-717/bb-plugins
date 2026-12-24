// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import {
  loadPluginApp,
  renderSlot,
  type RenderSlotOptions,
} from "@get-bb/plugin-sdk/testing/app";
import { makePluginProject, listViewport, makeSidebarThread } from "./app/model/fixtures.js";
import { resetRolesSyncForTest } from "./app/roles/roles-sync.js";
import {
  resetPreferencesSyncForTest,
  setPreferencesMirrorStorageForTest,
} from "./app/preferences/preferences-sync.js";
import {
  defaultPreferences,
  type PreferenceValues,
} from "./shared/preferences.js";

const app = await loadPluginApp(() => import("./app"));
const registration = app.threadLists[0];
if (!registration) throw new Error("thread-list slot not registered");

const PERSONAL_PROJECT_ID = "proj_personal";

const PROJECTS = [
  makePluginProject({
    id: PERSONAL_PROJECT_ID,
    name: "Personal",
    isPersonal: true,
  }),
  makePluginProject({ id: "proj_app", name: "App" }),
  makePluginProject({ id: "proj_web", name: "Web" }),
];

const SECTIONS = [
  { id: "sec_later", name: "Later", createdAt: 1, updatedAt: 1 },
  { id: "sec_review", name: "Review", createdAt: 2, updatedAt: 2 },
];

const THREADS = [
  makeSidebarThread({
    id: "thr_pinned",
    projectId: "proj_app",
    title: "Pinned thread",
    isPinned: true,
    pinnedAt: 10,
    pinSortKey: "a",
    createdAt: 10,
    updatedAt: 10,
    latestAttentionAt: 10,
  }),
  makeSidebarThread({
    id: "thr_parent",
    projectId: "proj_app",
    title: "Parent thread",
    createdAt: 8,
    updatedAt: 8,
    latestAttentionAt: 8,
  }),
  makeSidebarThread({
    id: "thr_child",
    projectId: "proj_app",
    title: "Child thread",
    parentThreadId: "thr_parent",
    createdAt: 7,
    updatedAt: 7,
    latestAttentionAt: 7,
  }),
  makeSidebarThread({
    id: "thr_later",
    projectId: "proj_web",
    title: "Later thread",
    sectionId: "sec_later",
    createdAt: 6,
    updatedAt: 6,
    latestAttentionAt: 6,
    host: { id: "host_laptop", name: "Laptop" },
    environment: {
      id: "env_web",
      name: null,
      branchName: "main",
      path: null,
      providerId: null,
      isWorktree: false,
      workspaceDisplayKind: "other",
    },
  }),
  makeSidebarThread({
    id: "thr_personal",
    projectId: PERSONAL_PROJECT_ID,
    title: "Personal thread",
    createdAt: 5,
    updatedAt: 5,
    latestAttentionAt: 5,
  }),
];

function props(): PluginThreadListProps {
  return {
    activeThreadId: null,
    activeProjectId: null,
    isCompactViewport: false,
    onNavigate: vi.fn(),
    ...listViewport(),
  };
}

function renderList(
  preferences: Partial<PreferenceValues>,
  options: RenderSlotOptions = {},
) {
  return renderSlot(registration, props(), {
    sidebarThreads: {
      projects: PROJECTS,
      sections: SECTIONS,
      threads: THREADS,
    },
    rpc: {
      listPreferences: () => ({
        preferences: { ...defaultPreferences(), ...preferences },
      }),
      setPreference: (input: unknown) => input,
      listRoles: () => ({
        roles: { thr_parent: "conductor", thr_later: "orchestrator" },
        threadIds: ["thr_later", "thr_parent"],
      }),
    },
    ...options,
  });
}

function sectionHeaders(): string[] {
  return Array.from(
    document.querySelectorAll('[data-sidebar-sticky-tier="label"] [title]'),
    (element) => element.getAttribute("title") ?? "",
  );
}

function threadIds(): string[] {
  return Array.from(
    document.querySelectorAll("[data-sidebar-thread-id]"),
    (element) => element.getAttribute("data-sidebar-thread-id") ?? "",
  );
}

afterEach(() => {
  cleanup();
  resetPreferencesSyncForTest();
  resetRolesSyncForTest();
  setPreferencesMirrorStorageForTest(undefined);
});

describe("thread-list plugin", () => {
  it("shows the navigation skeleton until preferences load", () => {
    setPreferencesMirrorStorageForTest(null);
    renderSlot(registration, props(), {
      sidebarThreads: {
        projects: PROJECTS,
        sections: SECTIONS,
        threads: THREADS,
      },
      rpc: { listPreferences: () => new Promise(() => undefined) },
    });
    expect(screen.getByLabelText("Loading sidebar navigation")).not.toBeNull();
    expect(threadIds()).toEqual([]);
  });

  it("keeps the selected thread usable while layout is pending and then restores the full tree", async () => {
    setPreferencesMirrorStorageForTest(null);
    const write = vi.fn();
    let resolve!: (value: { preferences: PreferenceValues }) => void;
    const pending = new Promise<{ preferences: PreferenceValues }>(done => {
      resolve = done;
    });
    renderSlot(registration, { ...props(), activeThreadId: "thr_parent" }, {
      sidebarThreads: { projects: PROJECTS, sections: SECTIONS, threads: THREADS },
      rpc: {
        listPreferences: () => pending,
        setPreference: write,
        listRoles: () => ({ roles: {}, threadIds: [] }),
      },
    });
    expect(threadIds()).toEqual(["thr_parent"]);
    expect(screen.getByText("Parent thread")).toBeTruthy();
    expect(write).not.toHaveBeenCalled();
    await act(async () => resolve({ preferences: defaultPreferences() }));
    await screen.findByText("Pinned thread");
    expect(threadIds().filter(id => id === "thr_parent")).toHaveLength(1);
    expect(screen.queryByLabelText("Loading sidebar navigation")).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it("lets a project-only view recover from failed preferences without remounting", async () => {
    setPreferencesMirrorStorageForTest(null);
    const listPreferences = vi.fn()
      .mockRejectedValueOnce(new Error("private response"))
      .mockResolvedValue({ preferences: defaultPreferences() });
    renderList({}, { rpc: {
      listPreferences,
      listRoles: () => ({ roles: {}, threadIds: [] }),
    } });
    const retry = await screen.findByRole("button", { name: "Retry sidebar settings" });
    expect(screen.queryByText(/private response/)).toBeNull();
    expect(threadIds()).toEqual([]);
    fireEvent.click(retry);
    await screen.findByText("Pinned thread");
    expect(listPreferences).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not render a hidden active thread during startup or after a failed read", async () => {
    setPreferencesMirrorStorageForTest(null);
    const hidden = makeSidebarThread({ id: "thr_hidden", projectId: "proj_app", isHidden: true });
    renderSlot(registration, { ...props(), activeThreadId: hidden.id }, {
      sidebarThreads: { projects: PROJECTS, sections: SECTIONS, threads: [hidden] },
      rpc: { listPreferences: async () => { throw Error("offline"); } },
    });
    expect(threadIds()).toEqual([]);
    await screen.findByRole("alert");
    expect(threadIds()).toEqual([]);
  });

  it("does not persist normalized mirror values before the layout arrives", async () => {
    const key = "bb.thread-list.preferences.v1";
    const raw = JSON.stringify({ chronologicalSort: "none", collapsedSections: ["threads", "threads"] });
    window.localStorage.setItem(key, raw);
    const write = vi.fn();
    try {
      renderList({}, {
        pluginId: "thread-list",
        rpc: {
          listPreferences: () => new Promise(() => undefined),
          setPreference: write,
        },
      });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 210)); });
      expect(write).not.toHaveBeenCalled();
      expect(window.localStorage.getItem(key)).toBe(raw);
    } finally {
      window.localStorage.removeItem(key);
    }
  });

  it("offers retry after a failed read on remount", async () => {
    setPreferencesMirrorStorageForTest(null);
    renderList({});
    await screen.findByText("Pinned thread");
    cleanup();
    renderList({}, {
      rpc: { listPreferences: async () => { throw Error("offline"); } },
    });
    await screen.findByRole("button", { name: "Retry sidebar settings" });
    expect(threadIds()).toEqual([]);
  });

  it("marks role rows from one list call and follows the realtime signal", async () => {
    setPreferencesMirrorStorageForTest(null);
    const slot = renderList({ organizationMode: "chronological" });
    await waitFor(() =>
      expect(
        document.querySelectorAll('[data-conductor="true"]'),
      ).toHaveLength(1),
    );
    const row = (threadId: string) =>
      document
        .querySelector(`[data-sidebar-thread-id="${threadId}"]`)
        ?.closest("[data-sidebar-rename-row]");
    expect(row("thr_parent")?.querySelector('[data-thread-role="conductor"]')).not.toBeNull();
    expect(row("thr_later")?.querySelector('[data-thread-role="orchestrator"]')).not.toBeNull();
    await act(() =>
      slot.behavior.emitRealtime("thread-roles", {
        roles: { thr_later: "conductor", thr_pinned: "conductor", thr_parent: "orchestrator" },
        origin: null,
      }),
    );
    expect(document.querySelectorAll('[data-conductor="true"]')).toHaveLength(2);
    expect(row("thr_parent")?.querySelector("[data-conductor]")).toBeNull();
    expect(row("thr_parent")?.querySelector('[data-thread-role="orchestrator"]')).not.toBeNull();
    expect(
      slot.inspection.rpcCalls.filter((call) => call.method === "listRoles"),
    ).toHaveLength(1);
    // Rows never ask per thread.
    expect(
      slot.inspection.rpcCalls.filter((call) => call.method !== "listRoles" && call.method !== "listPreferences"),
    ).toEqual([]);
  });

  it("renders pinned, custom sections, and loose threads in chronological mode", async () => {
    setPreferencesMirrorStorageForTest(null);
    const { rpcCalls } = renderList({ organizationMode: "chronological" });

    await screen.findByText("Pinned thread");
    expect(rpcCalls.map((call) => call.method)).toEqual([
      "listPreferences",
      "listRoles",
    ]);
    expect(sectionHeaders()).toEqual(["Pinned", "Later", "Review", "Threads"]);
    expect(threadIds()).toEqual([
      "thr_pinned",
      "thr_later",
      "thr_parent",
      "thr_child",
      "thr_personal",
    ]);
    expect(
      screen.getByRole("button", { name: "Collapse Parent thread threads" }),
    ).not.toBeNull();
  });

  it("groups pinned worktree roots when environment grouping is enabled", async () => {
    setPreferencesMirrorStorageForTest(null);
    const environment = {
      id: "env_review",
      name: "Reviewer worktree group",
      branchName: "review",
      path: null,
      providerId: null,
      isWorktree: true,
      workspaceDisplayKind: "managed-worktree" as const,
    };
    const pinnedWorktreeThreads = [
      makeSidebarThread({
        id: "thr_worktree_a",
        projectId: "proj_app",
        title: "Worktree root A",
        pinnedAt: 20,
        pinSortKey: "a",
        environment,
      }),
      makeSidebarThread({
        id: "thr_worktree_b",
        projectId: "proj_app",
        title: "Worktree root B",
        pinnedAt: 19,
        pinSortKey: "b",
        environment,
      }),
    ];
    renderList(
      {
        organizationMode: "chronological",
        environmentGrouping: true,
      },
      {
        sidebarThreads: {
          projects: PROJECTS,
          sections: SECTIONS,
          threads: [...THREADS, ...pinnedWorktreeThreads],
        },
      },
    );

    const environmentGroup = (
      await screen.findByText("Reviewer worktree group")
    ).closest("[data-sidebar-sticky-group]");
    expect(environmentGroup).not.toBeNull();
    expect(
      within(environmentGroup as HTMLElement).getByText("Worktree root A"),
    ).not.toBeNull();
    expect(
      within(environmentGroup as HTMLElement).getByText("Worktree root B"),
    ).not.toBeNull();
  });

  it("groups threads by machine in machine mode", async () => {
    setPreferencesMirrorStorageForTest(null);
    renderList({ organizationMode: "machine" });

    await screen.findByText("Pinned thread");
    expect(sectionHeaders()).toEqual(["Pinned", "Laptop", "No machine"]);
    const laptop = screen
      .getByTitle("Laptop")
      .closest("[data-sidebar-sticky-group]");
    expect(laptop).not.toBeNull();
    expect(
      within(laptop as HTMLElement).getByText("Later thread"),
    ).not.toBeNull();
    const noMachine = screen
      .getByTitle("No machine")
      .closest("[data-sidebar-sticky-group]");
    expect(
      within(noMachine as HTMLElement).getByText("Personal thread"),
    ).not.toBeNull();
  });

  it("opens the composer on the machine named by its section", async () => {
    setPreferencesMirrorStorageForTest(null);
    const { inspection } = renderList({ organizationMode: "machine" });

    fireEvent.click(
      await screen.findByRole("button", { name: "New thread in Laptop" }),
    );

    expect(inspection.navigateCalls).toContainEqual({
      method: "toCompose",
      options: {
        projectId: PERSONAL_PROJECT_ID,
        hostId: "host_laptop",
        placement: { sectionId: null, pinned: false },
        focusPrompt: true,
      },
    });
  });

  it("shows a machine section before it has any threads", async () => {
    setPreferencesMirrorStorageForTest(null);
    renderList(
      { organizationMode: "machine" },
      {
        sidebarThreads: {
          projects: PROJECTS,
          sections: SECTIONS,
          threads: THREADS,
          experimental_hosts: [
            { id: "host_laptop", name: "Laptop" },
            { id: "host_empty", name: "Studio Mac" },
          ],
        },
      },
    );

    await screen.findByText("Pinned thread");
    expect(sectionHeaders()).toEqual([
      "Pinned",
      "Laptop",
      "Studio Mac",
      "No machine",
    ]);
  });

  it("groups threads by project in project mode", async () => {
    setPreferencesMirrorStorageForTest(null);
    renderList({ organizationMode: "project" });

    await screen.findByText("Pinned thread");
    expect(sectionHeaders()).toEqual(["Pinned", "App", "Web", "Threads"]);
    const appGroup = screen
      .getByTitle("App")
      .closest("[data-sidebar-sticky-group]") as HTMLElement;
    expect(within(appGroup).getByText("Parent thread")).not.toBeNull();
    expect(within(appGroup).getByText("Child thread")).not.toBeNull();
    const webGroup = screen
      .getByTitle("Web")
      .closest("[data-sidebar-sticky-group]") as HTMLElement;
    expect(within(webGroup).getByText("Later thread")).not.toBeNull();
    const threadsGroup = screen
      .getByTitle("Threads")
      .closest("[data-sidebar-sticky-group]") as HTMLElement;
    expect(within(threadsGroup).getByText("Personal thread")).not.toBeNull();
  });

  it("keys its slot and preferences mirror by its own plugin id", async () => {
    window.localStorage.clear();
    expect(registration.id).toBe("thread-list");
    renderList({ organizationMode: "machine" }, { pluginId: "thread-list" });

    await screen.findByText("Pinned thread");
    expect(
      JSON.parse(
        window.localStorage.getItem("bb.thread-list.preferences.v1") ?? "{}",
      ).organizationMode,
    ).toBe("machine");
    window.localStorage.clear();
  });

  it.each([true, false])(
    "renders personal rows once with standard projects: %s",
    async (includeStandardProjects) => {
      setPreferencesMirrorStorageForTest(null);
      renderList(
        { organizationMode: "project" },
        {
          sidebarThreads: {
            projects: includeStandardProjects
              ? PROJECTS
              : PROJECTS.filter((project) => project.isPersonal),
            sections: [],
            threads: THREADS.filter(
              (thread) => thread.projectId === PERSONAL_PROJECT_ID,
            ),
          },
        },
      );

      await screen.findByTitle("Threads");
      expect(threadIds()).toEqual(["thr_personal"]);
      expect(sectionHeaders()).toEqual(
        includeStandardProjects ? ["App", "Web", "Threads"] : ["Threads"],
      );
    },
  );

  it("calls onNavigate when a thread row is opened", async () => {
    setPreferencesMirrorStorageForTest(null);
    const listProps = props();
    renderSlot(registration, listProps, {
      sidebarThreads: {
        projects: PROJECTS,
        sections: SECTIONS,
        threads: THREADS,
      },
      rpc: {
        listPreferences: () => ({
          preferences: {
            ...defaultPreferences(),
            organizationMode: "chronological",
          },
        }),
      },
    });
    const link = await screen.findByRole("link", {
      name: "Open Personal thread",
    });
    link.click();
    await waitFor(() => expect(listProps.onNavigate).toHaveBeenCalledOnce());
  });
});
