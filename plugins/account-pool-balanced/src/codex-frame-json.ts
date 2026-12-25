import { isUtf8 } from 'node:buffer';

// Project a Responses envelope directly from the buffered wire bytes. Validate
// skipped JSON too, without constructing echoed instructions or tool schemas.
export function frameJson(bytes: Uint8Array, mode: 'projection' | 'syntax' = 'projection'): unknown {
  const syntax = mode === 'syntax';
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
        if (!syntax && i - from > 1024) invalid();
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
  function value(depth: number, keep: boolean, field = '', response = false, headerValue = false): unknown {
    if (depth > 64) invalid();
    space();
    const c = bytes[i];
    if (headerValue && c!==34 && c!==91 && c!==110) invalid();
    // Service values, including messages and header values, are never materialized.
    if (c === 34) return string(keep && ['type','status','code','response_id','object','id','summary'].includes(field));
    if (c === 123 || c === 91) {
      i++;
      const end = c === 123 ? 125 : 93;
      // Transport validation tracks duplicate names without projecting provider fields.
      const names = syntax && c === 123 ? new Set<string>() : undefined;
      const object: Record<string, unknown> | undefined = keep && c === 123 ? Object.create(null) : undefined;
      space();
      const empty = bytes[i] === end;
      if (!empty) {
        do {
          space();
          if (c === 123) {
            const key = string(keep || syntax);
            if (names?.has(key)) invalid();
            names?.add(key);
            space();
            if (bytes[i++] !== 58) invalid();
            if (object && (++fields > 512 || Object.hasOwn(object, key))) invalid();
            // Only skip known request echoes in the response itself. The same
            // names inside extensions must not hide an action or a delta.
            // Where the counted tokens came from is a list of any length and says nothing about output.
            const echo = response && ['instructions','tools','input'].includes(key) || field==='usage' && key==='attribution';
            const child = syntax ? value(depth+1,false) : field==='headers'
              ? value(depth+1,false,'',false,true)
              : value(depth+1, keep && !echo, key, depth===0 && key==='response');
            if (object) object[key] = child;
          } else {
            if (headerValue && bytes[i]!==34) invalid();
            // Only the emptiness of an output array matters.
            value(depth+1, false);
          }
          space();
          if (bytes[i] !== 44) break;
          i++;
        } while (true);
      }
      if (bytes[i++] !== end) invalid();
      if(field==='headers' && object)return Object.create(null);
      return keep ? object ?? (empty ? [] : [true]) : undefined;
    }
    const start = i;
    while (i < bytes.length && ![32,9,10,13,44,125,93].includes(bytes[i]!)) i++;
    if (i === start || i - start > 128) invalid();
    return JSON.parse(decoder.decode(bytes.subarray(start, i)));
  }
  space();
  if (syntax && bytes[i] !== 123) invalid();
  const result = value(0, !syntax);
  space();
  if (i !== bytes.length) invalid();
  return result;
}
