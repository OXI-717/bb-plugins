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
const dictionary = <Section extends 'server'>(section: Section) =>
  Object.entries(copy.ru[section]).map(([key, russian]) =>
    known(russian as string | ((...values: string[]) => string),
      t => t[section][key as keyof Copy[Section]] as ReturnType<Known['own']>));
const answers = dictionary('server').sort((a, b) => b.length - a.length);

/** A server answer or policy summary. It may hold known Russian sentences and foreign details. */
export const serverText = (t: Copy, text: string) => t === copy.ru ? text : answers.reduce((result, {russian, own}) => {
  const other = own(t);
  if (typeof russian === 'string') return result.replaceAll(russian, () => other as string);
  return result.replace(russian, (_, ...found) => (other as (...values: string[]) => string)(...found as string[]));
}, text);
