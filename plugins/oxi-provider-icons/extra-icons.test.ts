import { describe, expect, it } from "vitest";
import {
  extraIconsSchema,
  MAX_SETTING_CHARS,
  parseExtraIcons,
  problemText,
  type ProblemCode,
} from "./extra-icons.js";

describe("the list of extra icons", () => {
  it("reads letters, ready marks and the way to the provider", () => {
    const text = [
      "# my providers",
      "",
      "acp-example-one EX",
      "  acp-example-two = @Gemini, pool",
      "acp-example-three: Б пул",
      "acp-example-four 7 direct",
      "codex @codex pool",
    ].join("\r\n");
    expect(parseExtraIcons(text)).toEqual({
      problems: [],
      icons: [
        { providerId: "acp-example-one", mark: { letters: "EX" }, pool: false },
        { providerId: "acp-example-two", mark: { name: "gemini" }, pool: true },
        { providerId: "acp-example-three", mark: { letters: "Б" }, pool: true },
        { providerId: "acp-example-four", mark: { letters: "7" }, pool: false },
        { providerId: "codex", mark: { name: "codex" }, pool: true },
      ],
    });
  });

  it.each<[string, ProblemCode, string]>([
    ["acp/example EX", "id", "acp/example"],
    ["acp-example", "noMark", "acp-example"],
    ["acp-example @nothing", "unknownMark", "@nothing"],
    ["acp-example EXA", "letters", "EXA"],
    ["acp-example <b>", "letters", "<b>"],
    ["acp-example EX maybe", "route", "maybe"],
    ["acp-example EX pool now", "extra", "now"],
    ["acp-good NO", "duplicate", "acp-good"],
  ])("skips only the wrong line: %s", (line, code, value) => {
    const { icons, problems } = parseExtraIcons(`acp-good OK\n${line}\nacp-last LA`);
    expect(icons.map((icon) => icon.providerId)).toEqual(["acp-good", "acp-last"]);
    expect(problems).toEqual([{ line: 2, code, value }]);
  });

  it("refuses a list that is too long and shortens long values", () => {
    expect(parseExtraIcons("x".repeat(MAX_SETTING_CHARS + 1)).problems[0]!.code).toBe("tooLong");
    expect(parseExtraIcons(`acp-example ${"x".repeat(500)}`).problems[0]!.value).toHaveLength(40);
  });
});

describe("the check before saving", () => {
  const validate = extraIconsSchema["~standard"].validate;

  it("accepts an empty and a correct list", () => {
    for (const value of ["", "acp-example EX pool"]) expect(validate(value)).toEqual({ value });
  });

  it("names the line and the reason in both languages", () => {
    const result = validate("acp-good OK\nacp-example EXA");
    expect(result.issues).toHaveLength(1);
    const { message } = result.issues![0]!;
    expect(message).toContain("Строка 2: «EXA» не подходит");
    expect(message).toContain('Line 2: "EXA" does not fit');
  });

  it("refuses a value that is not text", () => {
    expect(validate(7).issues).toHaveLength(1);
  });

  it("lists the ready marks when the name is wrong", () => {
    const [problem] = parseExtraIcons("acp-example @nothing").problems;
    for (const language of ["ru", "en"] as const) {
      expect(problemText(problem!, language)).toContain("@antigravity, @claude, @codex");
    }
  });
});
