import {copy, type Copy} from './copy';

type Known = {russian: string | RegExp; length: number; own: (t: Copy) => string | ((...values: string[]) => string)};
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A text with values becomes a pattern: each value stands between two fixed parts. */
function known(russian: string | ((...values: string[]) => string), own: Known['own']): Known {
  if (typeof russian === 'string') return {russian, length: russian.length, own};
  const marks = Array.from({length: russian.length}, (_, index) => `\u0001${index}`);
  const text = russian(...marks);
  return {russian: new RegExp(escaped(text).replace(/\u0001\d/g, '([^\\n]*?)'), 'g'), length: text.length, own};
}
// Longer texts first, so that none is taken for a part of another.
const dictionary = <Section extends 'server' | 'messages' | 'findings'>(section: Section) =>
  Object.entries(copy.ru[section]).map(([key, russian]) =>
    known(russian, t => t[section][key as keyof Copy[Section]] as ReturnType<Known['own']>));
const byLength = (texts: Known[]) => texts.sort((a, b) => b.length - a.length);
const answers = byLength([...dictionary('server'), ...dictionary('messages')]);
const differences = byLength(dictionary('findings'));

const translated = (t: Copy, text: string, texts: Known[]) => t === copy.ru ? text : texts.reduce((result, {russian, own}) => {
  const other = own(t);
  if (typeof russian === 'string') return result.replaceAll(russian, () => other as string);
  return result.replace(russian, (_, ...found) => (other as (...values: string[]) => string)(...found as string[]));
}, text);

/** A message of the page or an answer of the server. It may hold several known sentences and foreign details. */
export const serverText = (t: Copy, text: string) => translated(t, text, answers);
/** A difference between the autopilot, the panel and the BB projects. */
export const findingText = (t: Copy, text: string) => translated(t, text, differences);
