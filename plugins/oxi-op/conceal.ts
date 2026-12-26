const outputLimit = 32768;
const mark = '<concealed>';
// Encoded forms of shorter values are too common in ordinary output.
const encodedBytes = 6;
// The shortest part of a value that is recognised where captured output was cut.
const partLength = 4;

/** The output in a normalised form. Character `i` stands for `from[i]` up to `to[i]` in the output. */
type View = {text: string; from: Int32Array; to: Int32Array};
type Form = {view: View; needle: string; base64?: {before: boolean; after: boolean}};
type Range = [from: number, to: number];

const hexDigit = (code: number) => code >= 48 && code <= 57 ? code - 48 : (code | 32) >= 97 && (code | 32) <= 102 ? (code | 32) - 87 : -1;
const isBase64 = (char: string | undefined) => !!char && /[A-Za-z0-9+/]/.test(char);

/** One character per kept character of the output; `keep` answers -1 for one to leave out. */
function compact(raw: string, keep: (code: number) => number): View {
    const text = Buffer.alloc(raw.length), from = new Int32Array(raw.length), to = new Int32Array(raw.length);
    let size = 0;
    for (let index = 0; index < raw.length; index++) {
        const code = raw.charCodeAt(index);
        const kept = code > 127 ? 0 : keep(code);
        if (kept < 0) continue;
        text[size] = kept;
        from[size] = index;
        to[size++] = index + 1;
    }
    return {text: text.toString('latin1', 0, size), from, to};
}
const lineBreak = (code: number) => code === 10 || code === 13;
// Tools wrap long base64 into lines, so line breaks do not count. The URL alphabet becomes the usual one.
const base64View = (raw: string) => compact(raw, code => lineBreak(code) ? -1 : code === 45 ? 43 : code === 95 ? 47 : code);
const hexView = (raw: string) => compact(raw, code => lineBreak(code) || code === 32 || code === 9 || code === 58 ? -1 : code >= 65 && code <= 70 ? code + 32 : code);
/** The bytes of the output with percent sequences decoded, one byte per character. */
function percentView(raw: string): View {
    const text = Buffer.alloc(raw.length * 3), from = new Int32Array(raw.length * 3), to = new Int32Array(raw.length * 3);
    let size = 0;
    const put = (byte: number, start: number, end: number) => {text[size] = byte; from[size] = start; to[size++] = end;};
    for (let index = 0; index < raw.length;) {
        const code = raw.codePointAt(index)!;
        const high = code === 37 ? hexDigit(raw.charCodeAt(index + 1)) : -1, low = high < 0 ? -1 : hexDigit(raw.charCodeAt(index + 2));
        const end = index + (low >= 0 ? 3 : code > 0xffff ? 2 : 1);
        if (low >= 0) put(high * 16 + low, index, end);
        else if (code < 128) put(code, index, end);
        else for (const byte of Buffer.from(raw.slice(index, end))) put(byte, index, end);
        index = end;
    }
    return {text: text.toString('latin1', 0, size), from, to};
}

/** How base64 shows a value that starts at each of the three positions in a group of bytes. */
function base64Forms(bytes: Buffer, view: View): Form[] {
    return [0, 1, 2].map(shift => {
        const bits = (shift + bytes.length) * 8;
        // Characters at the edges also carry bits of the neighbouring bytes and are matched by position.
        const needle = Buffer.concat([Buffer.alloc(shift), bytes]).toString('base64').slice(Math.ceil(shift * 8 / 6), Math.floor(bits / 6));
        return {view, needle, base64: {before: shift > 0, after: bits % 6 > 0}};
    });
}

function rangeOf({view, base64}: Form, start: number, end: number): Range {
    if (base64?.before && isBase64(view.text[start - 1])) start--;
    if (base64?.after && isBase64(view.text[end])) end++;
    if (base64) for (let padding = 0; padding < 2 && view.text[end] === '='; padding++) end++;
    return [view.from[start], view.to[end - 1]];
}
function whole(form: Form, ranges: Range[]) {
    const {view: {text}, needle} = form;
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) ranges.push(rangeOf(form, at, at + needle.length));
}
/** Cut output can begin with the end of a value or end with its beginning, next to half a character. */
function parts(form: Form, length: number, ranges: Range[]) {
    const {view: {text}, needle} = form;
    for (let skipped = 0; skipped <= 3 && skipped + partLength <= text.length; skipped++) {
        const head = text.slice(skipped, skipped + partLength);
        for (let at = needle.indexOf(head); at >= 0; at = needle.indexOf(head, at + 1)) {
            if (!text.startsWith(needle.slice(at), skipped)) continue;
            ranges.push([0, rangeOf({...form, base64: form.base64 && {...form.base64, before: false}}, skipped, skipped + needle.length - at)[1]]);
            break;
        }
        const end = text.length - skipped, tail = text.slice(end - partLength, end);
        for (let at = needle.lastIndexOf(tail); at >= 0; at = at ? needle.lastIndexOf(tail, at - 1) : -1) {
            if (!text.endsWith(needle.slice(0, at + partLength), end)) continue;
            ranges.push([rangeOf(form, end - at - partLength, end)[0], length]);
            break;
        }
    }
}

/**
 * Replace key values in the full captured text, then cut it to the returned size. A value is found
 * as it is and, from six bytes on, in base64, hex, percent-encoding and as an escaped JSON
 * string. This keeps keys that a command prints out of the answer; the command itself has them and can do anything with them.
 */
export function concealOutput(raw: string, values: string[], alreadyTruncated: boolean) {
    const secrets = [...new Set(values.filter(Boolean))];
    const forms: Form[] = [];
    const plain = [...secrets];
    const encoded = secrets.map(value => ({value, bytes: Buffer.from(value)})).filter(({bytes}) => bytes.length >= encodedBytes);
    if (encoded.length) {
        const base64 = base64View(raw), hex = hexView(raw);
        const percent = raw.includes('%') || raw.includes('+') ? percentView(raw) : undefined;
        for (const {value, bytes} of encoded) {
            const escaped = JSON.stringify(value).slice(1, -1);
            if (escaped !== value) plain.push(escaped);
            forms.push(...base64Forms(bytes, base64), {view: hex, needle: bytes.toString('hex')});
            if (percent) for (const text of new Set([value, value.replaceAll(' ', '+')])) forms.push({view: percent, needle: Buffer.from(text).toString('latin1')});
        }
    }
    const ranges: Range[] = [];
    for (const form of forms) whole(form, ranges);
    for (const value of plain) for (let at = raw.indexOf(value); at >= 0; at = raw.indexOf(value, at + value.length)) ranges.push([at, at + value.length]);
    // Output above the limit is cut below, and its last line can be incomplete as well.
    const cut = alreadyTruncated || raw.length > outputLimit;
    if (cut) {
        for (const form of forms) parts(form, raw.length, ranges);
        const from = Int32Array.from({length: raw.length}, (_, index) => index);
        const view = {text: raw, from, to: from.map(index => index + 1)};
        for (const needle of plain) parts({view, needle}, raw.length, ranges);
    }
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const pieces: string[] = [];
    let done = 0;
    for (let index = 0; index < ranges.length;) {
        const from = ranges[index][0];
        let to = ranges[index++][1];
        while (index < ranges.length && ranges[index][0] < to) to = Math.max(to, ranges[index++][1]);
        pieces.push(raw.slice(done, from), mark);
        done = to;
    }
    let output = pieces.join('') + raw.slice(done);
    // Marks longer than the values can also bring the output above the limit.
    if (!cut && output.length > outputLimit) return concealOutput(raw, values, true);
    const truncated = alreadyTruncated || output.length > outputLimit;
    if (truncated) {
        if (output.length > outputLimit) output = output.slice(-outputLimit);
        const newline = output.indexOf('\n');
        if (newline >= 0 && newline < 4096) output = output.slice(newline + 1);
    }
    return {output, truncated};
}
