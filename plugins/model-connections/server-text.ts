import { copy, type Copy, type DetailCode } from "./copy";

type Known = {
  russian: string;
  length: number;
  own: (t: Copy) => string;
};

const dictionary = (section: "details" | "server"): Known[] =>
  Object.entries(copy.ru[section]).map(([key, russian]) => ({
    russian,
    length: russian.length,
    own: (t: Copy) => (t[section] as Record<string, string>)[key] ?? russian,
  }));

// Longer texts first, so that none is taken for a part of another.
const entries: Known[] = [
  ...dictionary("details"),
  ...dictionary("server"),
].sort((a, b) => b.length - a.length);

/** Translate known server errors and connection details while keeping foreign details. */
export function serverText(t: Copy, text: string): string {
  if (t === copy.ru) return text;
  return entries.reduce(
    (result, { russian, own }) => result.replaceAll(russian, () => own(t)),
    text,
  );
}

/** Prefer the server's detail code; fall back to translating the text when absent or overridden. */
export function connectionDetail(
  t: Copy,
  row: { detail: string; detailCode?: DetailCode },
): string {
  if (row.detailCode && row.detail === copy.ru.details[row.detailCode]) {
    return t.details[row.detailCode];
  }
  return serverText(t, row.detail);
}
