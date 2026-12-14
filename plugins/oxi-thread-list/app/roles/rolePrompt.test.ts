import { describe, expect, it } from "vitest";
import { ROLE_PROMPTS } from "./rolePrompt.js";

// Markers that would leak a project, person, path, address or thread into a
// generic prompt. The prompts ship in a public plugin and go into any thread.
const privateMarkers = [
  /\bthr_[a-z0-9]/i,
  /\bproj_[a-z0-9]/i,
  /https?:\/\//i,
  /[\w.-]+@[\w-]+\.[a-z]{2,}/i,
  /(^|\s)[~.]?\/[\w.-]+\//,
  /[A-Z]:\\/,
  /\/(home|Users|opt|var|tmp)\//,
  /\b\d{1,3}(\.\d{1,3}){3}\b/,
  /github|gitlab|linear|jira/i,
  /\bOXI\b/i,
  /bb-plugins|oxi-/i,
];

describe("role prompts", () => {
  it("contain no project, repository, person, path, address or thread markers", () => {
    for (const prompt of Object.values(ROLE_PROMPTS)) {
      for (const marker of privateMarkers) expect(prompt).not.toMatch(marker);
    }
  });

  describe("orchestrator", () => {
    const prompt = ROLE_PROMPTS.orchestrator;

    it("is not tied to a single level under a conductor", () => {
      expect(prompt).not.toMatch(/1-го уровня/);
      expect(prompt).not.toMatch(/2-го уровня/);
    });

    it("describes work under a parent conductor", () => {
      expect(prompt).toMatch(/под родителем-Дирижёром/i);
      expect(prompt).toMatch(/принимай задачи от Дирижёра/);
      expect(prompt).toMatch(/докладывай ему кратко/);
      expect(prompt).toMatch(/проверяемыми фактами и точными результатами/);
    });

    it("describes standalone work with the owner", () => {
      expect(prompt).toMatch(/без Дирижёра/i);
      expect(prompt).toMatch(/напрямую с владельцем/);
      expect(prompt).toMatch(/простым человеческим языком/);
      expect(prompt).toMatch(/AskUserQuestion \(рекомендованный вариант первым\)/);
      expect(prompt).toMatch(/длинные таймеры/);
    });

    it("keeps the shared duties for both modes", () => {
      expect(prompt).toMatch(/В обоих режимах/);
      for (const duty of [
        /постоянн\S+ контекст домена в постоянной папке проекта/,
        /узких исполнителей в изолированных рабочих деревьях/,
        /подходящей модели/,
        /диффы, тесты и независимое ревью/,
        /чистые временные worktree/,
        /архивируй завершённых одноразовых исполнителей/,
        /хуки и защитные проверки/,
        /мерж, релиз или деплой без прохождения гейтов и явного согласования/,
      ]) {
        expect(prompt).toMatch(duty);
      }
    });
  });
});
