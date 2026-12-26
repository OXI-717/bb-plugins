// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AccountJournal,
  describeJournalEntry,
  formatJournalSource,
  formatJournalTime,
} from "./account-journal";
import { copy } from "./copy";
import { saveUiLanguage } from "./ui-language";
import type { AdminJournalEntry, AdminJournalListInput, AdminJournalPage } from "./src/admin-journal.js";

afterEach(() => { cleanup(); localStorage.clear(); });

const SAMPLE_ENTRIES: AdminJournalEntry[] = [
  {
    id: "2",
    at: Date.UTC(2026, 4, 10, 14, 30),
    action: "account.projects",
    provider: "claude",
    targetId: "acc-1",
    outcome: "ok",
    reasonCode: null,
    origin: "bb-client",
    threadId: null,
    before: { projects: { onlySelected: false, rules: [] } },
    after: { projects: { onlySelected: true, rules: [{ projectId: "proj-1", role: "primary" }] } },
  },
  {
    id: "1",
    at: Date.UTC(2026, 4, 10, 14, 25),
    action: "account.role",
    provider: "codex",
    targetId: "acc-2",
    outcome: "refused",
    reasonCode: "conflict",
    origin: "operator-cli",
    threadId: "thr_abc123",
    before: { role: "primary" },
    after: null,
  },
];

describe("one entry", () => {
  const none = { accounts: new Map<string, string>(), projects: new Map<string, string>() };
  it("names a provider once when the account is not known", () => {
    const entry = { ...SAMPLE_ENTRIES[1]!, action: "native.set-egress" as const, provider: "agy" as const, targetId: null };
    expect(describeJournalEntry(entry, none, "ru").match(/Antigravity/g)).toHaveLength(1);
    expect(describeJournalEntry({ ...entry, action: "routing.set", provider: "codex" }, none, "en")).toContain("Codex");
  });
  it("writes the month as a word, as the rest of the page does", () => {
    expect(formatJournalTime(Date.UTC(2026, 1, 10, 12), "en")).toMatch(/10 Feb/);
    expect(formatJournalTime(Date.UTC(2026, 1, 10, 12), "ru")).toMatch(/10 февр/);
  });
});

describe("AccountJournal component", () => {
  it("stays collapsed by default, loads on open, resolves account and project names, and paginates", async () => {
    const load = vi.fn(async (query: AdminJournalListInput): Promise<AdminJournalPage> => {
      if ((query.offset ?? 0) === 0) {
        return { entries: [SAMPLE_ENTRIES[0]!], total: 2, offset: 0, limit: 1, hasMore: true };
      }
      return { entries: [SAMPLE_ENTRIES[1]!], total: 2, offset: 1, limit: 1, hasMore: false };
    });

    render(
      <AccountJournal
        load={load}
        pageSize={1}
        accounts={[
          { id: "acc-1", label: "Work Claude", provider: "claude" },
          { id: "acc-2", label: "former label", email: "reserve@example.com", provider: "codex" },
        ]}
        projects={[{ id: "proj-1", name: "Core Backend" }]}
      />,
    );

    expect(load).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: copy.ru.journal.title }));

    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Проекты Work Claude: все проекты → выбранные: Core Backend (основной)")).toBeTruthy();
    expect(screen.queryByText(/acc-1/)).toBeNull();
    expect(screen.queryByText(/proj-1/)).toBeNull();
    expect(screen.getByText(copy.ru.journal.sourceClient)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: copy.ru.journal.loadMore }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Роль reserve@example.com — Отказ: данные изменились")).toBeTruthy();
    expect(screen.getByText(/Команда · thr_abc123/)).toBeTruthy();
  });

  it("keeps the loaded pages when the page refreshes itself, and follows its language", async () => {
    const load = vi.fn(async ({ offset = 0 }: AdminJournalListInput): Promise<AdminJournalPage> =>
      ({ entries: [SAMPLE_ENTRIES[offset]!], total: 2, offset, limit: 1, hasMore: offset === 0 }));
    // Like the settings page: the call and the list of accounts are new at every render.
    const journal = () => <AccountJournal load={query => load(query)} pageSize={1} accounts={[{ id: "acc-1", label: "Work Claude", provider: "claude" }]} />;
    const { rerender } = render(journal());
    fireEvent.click(screen.getByRole("button", { name: copy.ru.journal.title }));
    fireEvent.click(await screen.findByRole("button", { name: copy.ru.journal.loadMore }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
    rerender(journal());
    await act(async () => { await Promise.resolve(); });
    expect(load).toHaveBeenCalledTimes(2);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);

    act(() => saveUiLanguage("en"));
    expect(screen.getByRole("button", { name: copy.en.journal.title })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/[А-Яа-яЁё]/);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("supports English localization from the shared texts", () => {
    const names = {
      accounts: new Map([["acc-1", "Work Claude"], ["acc-2", "Reserve Codex"]]),
      projects: new Map([["proj-1", "Core Backend"]]),
    };

    const ruText = describeJournalEntry(SAMPLE_ENTRIES[0]!, names, "ru");
    const enText = describeJournalEntry(SAMPLE_ENTRIES[0]!, names, "en");
    expect(ruText).toContain("Проекты Work Claude");
    expect(ruText).toContain("Core Backend (основной)");
    expect(enText).toContain("Projects Work Claude");
    expect(enText).toContain("Core Backend (primary)");

    const enRefused = describeJournalEntry(SAMPLE_ENTRIES[1]!, names, "en");
    expect(enRefused).toContain("Refused: changed concurrently");
    expect(formatJournalSource(SAMPLE_ENTRIES[1]!, "en")).toBe("CLI · thr_abc123");
  });
});
