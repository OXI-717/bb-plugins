import {copy, type Copy} from './copy';

type Known = {written: string | RegExp; length: number; own: (t: Copy) => string | ((...values: string[]) => string)};
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A text with values becomes a pattern: each value stands between two fixed parts. */
function known(source: string | ((...values: string[]) => string), own: Known['own']): Known {
  if (typeof source === 'string') return {written: source, length: source.length, own};
  const marks = Array.from({length: source.length}, (_, index) => `\u0001${index}`);
  const text = source(...marks);
  return {written: new RegExp(escaped(text).replace(/\u0001\d/g, '([^\\n]*?)'), 'g'), length: text.length, own};
}

// Longer texts first, so that none is taken for a part of another.
const dictionary = (written: Copy, section: 'server' | 'serverEnglish') => Object.entries(written[section]).map(([key, text]) =>
  known(text, t => (t[section] as Record<string, ReturnType<Known['own']>>)[key]!)).sort((a, b) => b.length - a.length);
/** What the server writes in Russian and what it writes in English. */
const foreign = new Map<Copy, Known[]>([[copy.en, dictionary(copy.ru, 'server')], [copy.ru, dictionary(copy.en, 'serverEnglish')]]);
/** Some answers of the server hold both languages: «Russian / English». */
const BOTH = /^([^\n]*[А-Яа-яЁё][^\n]*?) \/ ([^А-Яа-яЁё\n]+)$/;

/** A server answer or policy summary in the language of the page. It may hold known sentences and foreign details. */
export function serverText(t: Copy, text: string): string {
  const both = BOTH.exec(text);
  if (both) return t === copy.ru ? `${both[1]!.replace(/[.!]$/, '')}.` : both[2]!;
  return (foreign.get(t) ?? []).reduce((result, {written, own}) => {
    const other = own(t);
    if (typeof written === 'string') return result.replaceAll(written, () => other as string);
    return result.replace(written, (_, ...found) => (other as (...values: string[]) => string)(...found as string[]));
  }, text);
}
