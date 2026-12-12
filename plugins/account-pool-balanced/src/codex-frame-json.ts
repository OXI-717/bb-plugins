import { isUtf8 } from 'node:buffer';

// Project a Responses envelope directly from the buffered wire bytes. Validate
// skipped JSON too, without constructing echoed instructions or tool schemas.
export function frameJson(bytes: Uint8Array): unknown {
  if (!isUtf8(bytes)) throw Error('Invalid UTF-8');
  let i = 0, fields = 0;
  const decoder = new TextDecoder();
  const invalid = (): never => { throw Error('Invalid or ambiguous frame'); };
  const space = () => {
    while ([32, 9, 10, 13].includes(bytes[i]!)) i++;
  };
  function string(keep: boolean) {
    const from = i;
    if (bytes[i++] !== 34) invalid();
    while (i < bytes.length) {
      const c = bytes[i++]!;
      if (c === 34) {
        if (!keep) return '';
        if (i - from > 1024) invalid();
        return JSON.parse(decoder.decode(bytes.subarray(from, i))) as string;
      }
      if (c < 32) invalid();
      if (c === 92) {
        const escape = bytes[i++]!;
        if (escape === 117) {
          for (let j = 0; j < 4; j++) {
            const h = bytes[i++]!;
            if (!(h >= 48 && h <= 57 || h >= 65 && h <= 70 || h >= 97 && h <= 102)) invalid();
          }
        } else if (![34,92,47,98,102,110,114,116].includes(escape)) invalid();
      }
    }
    return invalid();
  }
  function value(depth: number, keep: boolean): unknown {
    if (depth > 64) invalid();
    space();
    const c = bytes[i];
    if (c === 34) return string(keep);
    if (c === 123 || c === 91) {
      i++;
      const end = c === 123 ? 125 : 93;
      const object: Record<string, unknown> | undefined = keep && c === 123 ? Object.create(null) : undefined;
      space();
      const empty = bytes[i] === end;
      if (!empty) {
        do {
          space();
          if (c === 123) {
            const key = string(keep);
            space();
            if (bytes[i++] !== 58) invalid();
            if (object && (++fields > 512 || Object.hasOwn(object, key))) invalid();
            const child = value(depth+1, keep && !['instructions','tools','input','message','text','metadata_config'].includes(key));
            if (object) object[key] = child;
          } else {
            // Only the emptiness of an output array matters.
            value(depth+1, false);
          }
          space();
          if (bytes[i] !== 44) break;
          i++;
        } while (true);
      }
      if (bytes[i++] !== end) invalid();
      return keep ? object ?? (empty ? [] : [true]) : undefined;
    }
    const start = i;
    while (i < bytes.length && ![32,9,10,13,44,125,93].includes(bytes[i]!)) i++;
    if (i === start || i - start > 128) invalid();
    return JSON.parse(decoder.decode(bytes.subarray(start, i)));
  }
  const result = value(0, true);
  space();
  if (i !== bytes.length) invalid();
  return result;
}
