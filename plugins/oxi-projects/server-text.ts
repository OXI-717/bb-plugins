import {copy, type Copy} from './copy';

type Text = string | ((...values: string[]) => string);
type Known = {source: string | RegExp; length: number; own: (t: Copy) => Text};
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A text with values becomes a pattern: each value stands between two fixed parts. */
function known(source: Text, own: Known['own']): Known {
  if (typeof source === 'string') return {source, length: source.length, own};
  const marks = Array.from({length: source.length}, (_, index) => `\u0001${index}`);
  const text = source(...marks);
  return {source: new RegExp(escaped(text).replace(/\u0001\d/g, '([^\\n]*?)'), 'g'), length: text.length, own};
}
// Longer texts first, so that none is taken for a part of another.
const dictionary = <Section extends 'server' | 'messages' | 'findings' | 'answers'>(language: Copy, section: Section) =>
  Object.entries(language[section]).map(([key, source]) =>
    known(source, t => t[section][key as keyof Copy[Section]] as Text));
const byLength = (texts: Known[]) => texts.sort((a, b) => b.length - a.length);
const russianAnswers = byLength([...dictionary(copy.ru, 'server'), ...dictionary(copy.ru, 'messages')]);
const englishAnswers = byLength(dictionary(copy.en, 'answers'));
const differences = byLength(dictionary(copy.ru, 'findings'));

const translated = (t: Copy, text: string, texts: Known[]) => texts.reduce((result, {source, own}) => {
  const other = own(t);
  if (typeof source === 'string') return result.replaceAll(source, () => other as string);
  return result.replace(source, (_, ...found) => (other as (...values: string[]) => string)(...found as string[]));
}, text);

/** A message of the page or an answer of the server. It may hold several known sentences and foreign details. */
export const serverText = (t: Copy, text: string) => translated(t, text, t === copy.ru ? englishAnswers : russianAnswers);
/** A difference between the autopilot, the panel and the BB projects. */
export const findingText = (t: Copy, text: string) => t === copy.ru ? text : translated(t, text, differences);
