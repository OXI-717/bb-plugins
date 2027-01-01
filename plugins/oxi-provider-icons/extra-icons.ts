import { LETTERS, markNames, type IconSpec, type MarkName } from "./marks.js";
import type { UiLanguage } from "./ui-language.js";

/**
 * The "Extra icons" setting: one provider per line,
 *
 *   <provider id> <mark> [pool]
 *
 * where the mark is one or two letters or the `@name` of a ready drawing.
 * Each line stands alone: a wrong one is reported and the others still work.
 */

export interface ExtraIcon extends IconSpec {
  providerId: string;
}

export type ProblemCode =
  | "tooLong"
  | "id"
  | "noMark"
  | "unknownMark"
  | "letters"
  | "route"
  | "extra"
  | "duplicate";

export interface ExtraIconProblem {
  line: number;
  code: ProblemCode;
  value: string;
}

export const MAX_SETTING_CHARS = 8000;

// The ids BB accepts for a provider icon.
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,128}$/;
const POOL_WORDS = new Set(["pool", "пул"]);
const DIRECT_WORDS = new Set(["direct", "прямой"]);

export function parseExtraIcons(text: string): {
  icons: ExtraIcon[];
  problems: ExtraIconProblem[];
} {
  const icons: ExtraIcon[] = [];
  const problems: ExtraIconProblem[] = [];
  if (text.length > MAX_SETTING_CHARS) {
    return { icons, problems: [{ line: 1, code: "tooLong", value: "" }] };
  }
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((source, index) => {
    const content = source.trim();
    if (content === "" || content.startsWith("#")) return;
    const fail = (code: ProblemCode, value = "") =>
      problems.push({ line: index + 1, code, value: value.slice(0, 40) });

    const [providerId = "", mark, route, ...rest] = content
      .split(/[\s,;:=]+/)
      .filter(Boolean);
    if (!PROVIDER_ID.test(providerId)) return fail("id", providerId);
    if (mark === undefined) return fail("noMark", providerId);

    let parsed: IconSpec["mark"];
    if (mark.startsWith("@")) {
      const name = mark.slice(1).toLowerCase();
      if (!markNames.includes(name as MarkName)) return fail("unknownMark", mark);
      parsed = { name: name as MarkName };
    } else if (LETTERS.test(mark)) {
      parsed = { letters: mark };
    } else {
      return fail("letters", mark);
    }

    const word = route?.toLowerCase();
    if (word !== undefined && !POOL_WORDS.has(word) && !DIRECT_WORDS.has(word)) {
      return fail("route", route);
    }
    if (rest.length > 0) return fail("extra", rest.join(" "));
    if (seen.has(providerId)) return fail("duplicate", providerId);
    seen.add(providerId);
    icons.push({
      providerId,
      mark: parsed,
      pool: word !== undefined && POOL_WORDS.has(word),
    });
  });
  return { icons, problems };
}

const markList = markNames.map((name) => `@${name}`).join(", ");

const PROBLEM_TEXT: Record<
  UiLanguage,
  Record<ProblemCode, (value: string) => string>
> = {
  en: {
    tooLong: () => `the list is longer than ${MAX_SETTING_CHARS} characters`,
    id: (value) =>
      `"${value}" is not a provider id. Use letters, digits, "-" and "_"`,
    noMark: (value) => `"${value}" has no icon. Add one or two letters or a ready mark`,
    unknownMark: (value) => `there is no ready mark "${value}". Use one of: ${markList}`,
    letters: (value) =>
      `"${value}" does not fit. Use one or two letters or digits, or a ready mark with @`,
    route: (value) => `"${value}" is not clear. Write "pool" or leave it out`,
    extra: (value) => `"${value}" is not needed. One line describes one provider`,
    duplicate: (value) => `"${value}" is already in the list above`,
  },
  ru: {
    tooLong: () => `список длиннее ${MAX_SETTING_CHARS} знаков`,
    id: (value) =>
      `«${value}» не похоже на id провайдера. Допустимы латинские буквы, цифры, «-» и «_»`,
    noMark: (value) => `у «${value}» нет значка. Добавьте одну или две буквы либо готовый знак`,
    unknownMark: (value) => `готового знака «${value}» нет. Есть: ${markList}`,
    letters: (value) =>
      `«${value}» не подходит. Нужны одна или две буквы или цифры либо готовый знак с @`,
    route: (value) => `непонятно «${value}». Напишите «pool» или уберите это слово`,
    extra: (value) => `«${value}» лишнее. Одна строка описывает одного провайдера`,
    duplicate: (value) => `«${value}» уже есть в списке выше`,
  },
};

export function problemText(problem: ExtraIconProblem, language: UiLanguage): string {
  const line = language === "ru" ? "Строка" : "Line";
  return `${line} ${problem.line}: ${PROBLEM_TEXT[language][problem.code](problem.value)}.`;
}

/**
 * Checks the setting before BB stores it. The server does not know the
 * language of the reader, so the message under the field has both.
 */
export const extraIconsSchema = {
  "~standard": {
    version: 1 as const,
    vendor: "oxi-provider-icons",
    validate(value: unknown) {
      if (typeof value !== "string") {
        return { issues: [{ message: "Text expected. / Нужен текст." }] };
      }
      const { problems } = parseExtraIcons(value);
      if (problems.length === 0) return { value };
      return {
        issues: problems.map((problem) => ({
          message: `${problemText(problem, "ru")} / ${problemText(problem, "en")}`,
        })),
      };
    },
  },
};
