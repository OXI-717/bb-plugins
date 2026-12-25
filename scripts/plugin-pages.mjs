// Rules for the page BB shows for a plugin: the text of PLUGIN_OVERVIEW.md, the
// icon and the labels in Capabilities. The check is static and needs no packages
// or network. check-manifests.mjs runs it for every listed plugin.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

/** The only limit for the length of an overview, counted over the whole file. */
export const MAX_OVERVIEW_CHARS = 500;
export const STAR_LINE = 'Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)';
/** Plugins whose pages are not ready yet. Remove a plugin here together with the fix of its page. */
export const UNFINISHED_PAGES = ['account-pool-balanced', 'automation-catalog', 'oxi-projects', 'model-connections', 'vpn-guard'];
/** BB shows the title of a tab in the interface too, so this one stays in Russian. */
const VISIBLE_RUSSIAN_TITLES = { 'oxi-projects': ['Задача проекта'] };

const CYRILLIC = /[\u0400-\u04FF]/;
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'coverage', 'test', 'tests', 'preview', 'skills', 'docs']);
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_FILE = /\.(?:test|integration)\./;
const COMMAND_CALL = /\b(?:cliCommand|defineCli|cli\s*\??\.\s*register)\s*(?:\?\.\s*)?\(\s*$/;
const SLOT_CALL = /\bslots(?:\s+as\s+\w+\s*\))?\s*\??\.\s*\w+\s*(?:\?\.\s*)?\(\s*$/;

/** Blanks comments and the text of strings. Every other character keeps its place. */
function mask(source) {
  const out = source.split('');
  const blank = (from, to) => { for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' '; };
  const templates = [];
  let depth = 0;
  let last = '';
  const template = (start) => {
    let i = start;
    for (; i < source.length; i++) {
      if (source[i] === '\\') i++;
      else if (source[i] === '`') { blank(start, i); return i; }
      else if (source[i] === '$' && source[i + 1] === '{') {
        blank(start, i + 1);
        templates.push(depth++);
        return i + 1;
      }
    }
    return i;
  };
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    const next = source[i + 1];
    if (char === '/' && next === '/' && last !== ':') {
      const end = source.indexOf('\n', i);
      blank(i, end === -1 ? source.length : end);
      i = end === -1 ? source.length : end;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      blank(i, end === -1 ? source.length : end + 2);
      i = end === -1 ? source.length : end + 1;
    } else if (char === '"' || char === "'") {
      // An apostrophe in JSX text has no closing quote on its line.
      let end = i + 1;
      while (end < source.length && source[end] !== char && source[end] !== '\n') end += source[end] === '\\' ? 2 : 1;
      if (source[end] === char) { blank(i + 1, end); i = end; }
      last = char;
    } else if (char === '`') {
      i = template(i + 1);
      last = '`';
    } else if (char === '/' && /[(,=:[!&|?{;]/.test(last)) {
      const match = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\//.exec(source.slice(i, i + 2000));
      if (match) { blank(i + 1, i + match[0].length - 1); i += match[0].length - 1; }
      last = '/';
    } else {
      if (char === '{') depth++;
      if (char === '}') {
        depth--;
        if (templates.at(-1) === depth) {
          templates.pop();
          i = template(i + 1);
          last = '`';
          continue;
        }
      }
      if (!/\s/.test(char)) last = char;
    }
  }
  return out.join('');
}

/** Every object literal of a file with the places of its own properties. */
function objects(source, code) {
  const found = [];
  const stack = [];
  const close = (frame, end) => { if (frame.key) frame.keys.set(frame.key, { start: frame.value, end }); frame.key = null; };
  let last = '';
  for (let i = 0; i < code.length; i++) {
    const char = code[i];
    if (/\s/.test(char)) continue;
    const frame = stack.at(-1);
    if (frame?.open === '{' && (last === '{' || last === ',')) {
      const property = /^(?:async\s+)?(?:([A-Za-z_$][\w$]*)|(["'])\s*\2)\s*(:|\(|,|\})/.exec(code.slice(i, i + 200));
      if (property) {
        const [text, name, quote, after] = property;
        const key = name ?? source.slice(i + 1, i + text.indexOf(quote, 1));
        if (after === ':') { frame.key = key; frame.value = i + text.length; }
        else frame.keys.set(key, after === '(' ? null : { start: i, end: i + key.length });
        i += text.length - (after === ':' ? 1 : 2);
        last = code[i];
        continue;
      }
    }
    if ('{[('.includes(char)) stack.push({ open: char, start: i, keys: new Map(), key: null });
    else if ('}])'.includes(char)) {
      const done = stack.pop();
      if (done?.open === '{') { close(done, i); found.push(done); }
    } else if (char === ',' && frame) close(frame, i);
    last = char;
  }
  return found;
}

function* walk(dir, root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (!SKIPPED_DIRS.has(entry.name)) yield* walk(path, root); }
    else if (entry.isFile() && SOURCE.test(entry.name) && !TEST_FILE.test(entry.name)) yield relative(root, path).split(sep).join('/');
  }
}

/** Finds Russian or unreadable labels that BB prints in Capabilities. */
function labelFailures(dir, id) {
  const failures = [];
  const files = [...walk(dir, dir)].sort().map((path) => {
    const source = readFileSync(join(dir, path), 'utf8');
    let code;
    return { path, source, get code() { return code ??= mask(source); } };
  });
  const constant = (file, name, exported) => {
    if (!file.source.includes(name)) return null;
    const { code } = file;
    const match = new RegExp(String.raw`${exported ? String.raw`\bexport\s+` : String.raw`\b`}const\s+${name}\b(?:\s*:[^=;]+)?\s*=\s*`).exec(code);
    if (!match) return null;
    const start = match.index + match[0].length;
    const end = code.slice(start).search(/;|\n\s*\n|\n(?=\s*(?:export|const|let|function|async|type|interface)\b)|$/);
    return { start, end: start + end };
  };
  /** The text of a label, or null when this check cannot read it. */
  const read = (file, start, end, seen = new Set()) => {
    const code = file.code.slice(start, end)
      .replace(/\bas\s+(?:const|string)\b/g, '')
      // The condition of a ?: expression is not part of the label.
      .replace(/[^?:]*[^?:]\?(?![.?])/g, '');
    if (/[.(]|=>/.test(code)) return null;
    let text = file.source.slice(start, end);
    for (const [name] of code.matchAll(/[A-Za-z_$][\w$]*/g)) {
      const key = `${file.path}:${name}`;
      if (seen.has(key)) return null;
      seen.add(key);
      const own = constant(file, name, false);
      const places = own ? [[file, own]] : files.map((other) => [other, constant(other, name, true)]).filter(([, value]) => value);
      if (!places.length) return null;
      for (const [other, value] of places) {
        const inner = read(other, value.start, value.end, seen);
        if (inner === null) return null;
        text += inner;
      }
    }
    return text;
  };
  for (const file of files) {
    if (!/\b(?:title|summary)\b/.test(file.source)) continue;
    for (const object of objects(file.source, file.code)) {
      const before = file.code.slice(Math.max(0, object.start - 200), object.start);
      const has = (...keys) => keys.some((key) => object.keys.has(key));
      const labels = [];
      if (has('title') && (has('component', 'item', 'run') || SLOT_CALL.test(before))) labels.push('title');
      if (has('summary') && (has('run', 'commands', 'usage') || COMMAND_CALL.test(before))) labels.push('summary');
      for (const label of labels) {
        const place = object.keys.get(label);
        const text = place && read(file, place.start, place.end);
        const at = `${file.path}:${file.source.slice(0, place?.start ?? object.start).split('\n').length}`;
        if (text === null) failures.push(`${at}: the check cannot read this ${label}. Write it as text or as a constant with text`);
        else if (CYRILLIC.test(text) && !(label === 'title' && VISIBLE_RUSSIAN_TITLES[id]?.some((title) => text.includes(title)))) {
          failures.push(`${at}: ${label} must be English, BB prints it in Capabilities`);
        }
      }
    }
  }
  return failures;
}

const version = (range) => /^>=\s*(\d+)\.(\d+)(?:\.(\d+))?/.exec(range ?? '')?.slice(1).map((part) => Number(part ?? 0));
const older = (a, b) => { const i = a.findIndex((part, index) => part !== b[index]); return i !== -1 && a[i] < b[i]; };

function iconFailures(dir, manifest, icons) {
  const icon = manifest.bb?.branding?.icon;
  if (typeof icon !== 'string' || !icon) return ['bb.branding.icon is missing'];
  if (icon.startsWith('./')) {
    const file = resolve(dir, icon);
    if (!file.endsWith('.svg') || !file.startsWith(resolve(dir) + sep)) return [`icon ${icon} must be an SVG file inside the plugin`];
    return existsSync(file) ? [] : [`icon ${icon} does not exist`];
  }
  if (!icons.names.includes(icon)) return [`BB ${icons.bbVersion} has no icon "${icon}" and would show a lightning bolt`];
  const lowest = version(manifest.engines?.bb);
  if (!lowest || older(lowest, version(`>=${icons.bbVersion}`))) return [`icon names are recorded for BB ${icons.bbVersion}, but engines.bb is ${manifest.engines?.bb}`];
  return [];
}

function overviewFailures(text) {
  const failures = [];
  if (text.length > MAX_OVERVIEW_CHARS) failures.push(`PLUGIN_OVERVIEW.md may have ${MAX_OVERVIEW_CHARS} characters, found ${text.length}`);
  if (/^ {0,3}#{1,6}(?:\s|$)/m.test(text)) failures.push('PLUGIN_OVERVIEW.md must not have a # heading, the page shows the name already');
  if (/\bbb\s+plugin\s+install\b/.test(text)) failures.push('PLUGIN_OVERVIEW.md must not have "bb plugin install", the page has a button for it');
  if (text.trimEnd().split('\n').at(-1) !== STAR_LINE) failures.push(`PLUGIN_OVERVIEW.md must end with this line: ${STAR_LINE}`);
  return failures;
}

/** Checks plugins/<id> for each ID. Every failure is one line that starts with the plugin ID. */
export function checkPluginPages(root, ids, { icons, unfinished = UNFINISHED_PAGES }) {
  const failures = unfinished.filter((id) => !ids.includes(id))
    .map((id) => `${id}: UNFINISHED_PAGES in scripts/plugin-pages.mjs names an unknown plugin`);
  for (const id of ids) {
    const dir = join(root, 'plugins', id);
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const found = [
      ...overviewFailures(readFileSync(join(dir, 'PLUGIN_OVERVIEW.md'), 'utf8')),
      ...iconFailures(dir, manifest, icons),
    ];
    // One failure is enough to keep an unfinished plugin, reading its code takes longer.
    if (!unfinished.includes(id) || !found.length) found.push(...labelFailures(dir, id));
    if (!unfinished.includes(id)) failures.push(...found.map((failure) => `${id}: ${failure}`));
    else if (!found.length) failures.push(`${id}: the page follows all rules now, remove the plugin from UNFINISHED_PAGES in scripts/plugin-pages.mjs`);
  }
  return failures;
}
