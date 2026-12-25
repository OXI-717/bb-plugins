import { copy, type Copy, type DetailCode } from "./copy";

type Texts = Record<string, string>;

/**
 * The text in the language of the page when it is, as a whole, one of our own
 * Russian texts. Anything else comes back untouched: a longer message can carry
 * the name of a project, a machine or a model that reads like one of ours.
 */
function known(russian: Texts, own: Texts, text: string): string {
  const key = Object.keys(russian).find((name) => russian[name] === text);
  return (key && own[key]) ?? text;
}

/** An error of the plugin server, which always answers in Russian. */
export function serverText(t: Copy, text: string): string {
  return known(copy.ru.server, t.server, text);
}

/** The state of a connection. The code counts only while it fits the text. */
export function connectionDetail(
  t: Copy,
  row: { detail: string; detailCode?: DetailCode },
): string {
  if (row.detailCode && row.detail === copy.ru.details[row.detailCode])
    return t.details[row.detailCode];
  return known(copy.ru.details, t.details, row.detail);
}
