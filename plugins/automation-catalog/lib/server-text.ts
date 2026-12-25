import { copy, type Copy } from "../copy";

// Longer texts first, so that none is taken for a part of another.
const server = (Object.entries(copy.ru.server) as [keyof Copy["server"], string][])
  .sort((a, b) => b[1].length - a[1].length);
const journal = new Map((Object.entries(copy.ru.journal) as [keyof Copy["journal"], string][])
  .map(([key, text]) => [text, key]));

/** A message or note of the server. It may hold several known sentences and foreign details. */
export function serverText(t: Copy, text: string): string {
  return server.reduce((result, [key, russian]) => result.replaceAll(russian, t.server[key]), text);
}

/** A journal field: only the texts the server writes itself, never the words of a person or an agent. */
export function journalText(t: Copy, text: string): string {
  const key = journal.get(text);
  return key ? t.journal[key] : text;
}

function swapStart(text: string, russian: string, own: string) {
  return text.startsWith(russian) ? own + text.slice(russian.length) : text;
}
export const taskName = (t: Copy, name: string) => swapStart(name, copy.ru.collected.oneOffName, t.collected.oneOffName);
export const taskDescription = (t: Copy, text: string) => swapStart(text, copy.ru.collected.launchdDisabled, t.collected.launchdDisabled);
/** The machine as people read it. Filters and saved choices keep the collected value. */
export const machineName = (t: Copy, host: string) => host === copy.ru.collected.unknownHost ? t.collected.unknownHost : host;
export const matchText = (t: Copy, excerpt: string) => excerpt === copy.ru.collected.threadMatch
  ? t.collected.threadMatch : swapStart(excerpt, copy.ru.collected.promptMatch, t.collected.promptMatch);
