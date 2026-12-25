// A request to star the repository may stand in documentation for people, once at
// the end of a store card and as one plain link in the app of a plugin. Nothing
// here may star a repository, or put the request into text that agents or
// programs read. The check is static and needs no packages: it finds the usual
// ways to write such a call or text, not a deliberately hidden one.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_URL = 'https://github.com/OXI-717/bb-plugins';
// These files have to spell out what they look for.
const OWN_FILES = new Set(['scripts/check-star-policy.mjs', 'scripts/check-star-policy.test.mjs', 'scripts/plugin-pages.mjs']);
const SKIPPED_DIRS = new Set(['.git', '.worktrees', '.task-runner', 'node_modules', 'coverage', '__pycache__']);
const NOT_CODE = /(?:\.(?:md|css|svg|png|map|sdk|zod)|(?:^|\/)(?:LICENSE|package-lock\.json|\.git))$/;
const TEST_FILE = /\.(?:test|integration)\.|(?:^|\/)(?:tests?|preview)\/|(?:^|\/)test_[^/]*$/;
const AGENT_TEXT = /(?:^|\/)(?:skills\/.*|(?:AGENTS|CLAUDE)\.md|[^/]*(?:prompt|instruction)[^/]*\.md)$/i;
const DICTIONARY = /(?:^|\/)copy\.ts$/;

const STARRING = [
  // The API address, also as separate parts: ['user', 'starred'], `user/${'starred'}`.
  /user[^a-z0-9]{0,20}starred/i,
  /['"`/]starred(?=['"`/])/i,
  // GraphQL, SDK methods and the gh command.
  /\b(?:add|remove)Star\b/,
  /\b(?:un)?starRepo(?:sitory)?(?:For\w*)?\b|\badd_to_starred\b/,
  /\bgh(?:\.exe)?['"`]?[\s,([]+(?:['"`]?repo['"`]?[\s,]+)?['"`]?star\b/i,
];
const GAP = String.raw`[\s*_\x60]+`;
const APPEAL = new RegExp([
  String.raw`[★☆⭐][^\n]{0,40}github`,
  String.raw`\bstar${GAP}(?:\S+${GAP}){0,3}?on${GAP}github`,
  String.raw`\bstar${GAP}(?:us|this|the|our)${GAP}(?:repo|project|plugin)`,
  String.raw`\bstar${GAP}(?:us\b|\S*bb-plugins)`,
  String.raw`\b(?:leave|give|drop)\b[^\n.]{0,30}\bstar\b`,
  String.raw`(?:постав|став)[а-яё]*[\s,]+(?:\S+\s+){0,3}?зв[её]зд`,
  String.raw`зв[её]зд[а-яё]*\s+(?:\S+\s+){0,2}?github`,
].join('|'), 'giu');

/** Joins string literals and decodes escapes, so that a split address reads as one. */
const normalize = (text) => text
  .replace(/\\u\{?([0-9a-f]{4,6})\}?|\\x([0-9a-f]{2})/gi, (all, long, short) => {
    const code = parseInt(long ?? short, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  })
  .replace(/%2f/gi, '/')
  .replace(/(['"`])\s*\+\s*(['"`])/g, '');

function* walk(dir, root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) yield* walk(path, root);
    } else if (entry.isFile()) yield relative(root, path).split(sep).join('/');
  }
}

/** Every <a> element: its opening tag and its place in the text. */
function anchors(text) {
  const found = [];
  for (const { index } of text.matchAll(/<a(?=[\s>])/g)) {
    let depth = 0;
    let quote = '';
    let end = index + 2;
    for (; end < text.length; end++) {
      const char = text[end];
      if (quote) quote = char === quote ? '' : quote;
      else if (/['"`]/.test(char)) quote = char;
      else if (char === '{') depth++;
      else if (char === '}') depth--;
      else if (char === '>' && depth === 0) break;
    }
    const close = text.indexOf('</a>', end);
    if (close !== -1) found.push({ index, close, tag: text.slice(index, end) });
  }
  return found;
}
const attribute = (tag, name) => {
  const match = new RegExp(String.raw`\s${name}=(?:\{\s*)?(["'\`])(.*?)\1`, 's').exec(tag);
  return match?.[2];
};
const pluginOf = (path) => /^plugins\/[^/]+/.exec(path)?.[0] ?? '';

/** Checks a repository tree. Every failure is one line that starts with the path. */
export function checkStarPolicy(root) {
  const failures = [];
  const fail = (path, message) => failures.push(`${path}: ${message}`);
  const files = [...walk(root, root)].filter((path) => !OWN_FILES.has(path)).sort();
  const read = (path) => readFileSync(join(root, path), 'utf8');

  // A dictionary may hold the text of the link. Its key then stands for the text.
  const dictionaryKeys = new Map();
  for (const path of files.filter((file) => DICTIONARY.test(file))) {
    const keys = dictionaryKeys.get(pluginOf(path)) ?? new Set();
    for (const [, key, , value] of normalize(read(path)).matchAll(/(\w+)['"]?\s*:\s*(['"`])(.*?)\2/g)) {
      if (value.search(APPEAL) !== -1) keys.add(key);
    }
    dictionaryKeys.set(pluginOf(path), keys);
  }

  const links = new Map();
  for (const path of files) {
    if (AGENT_TEXT.test(path)) {
      const text = normalize(read(path));
      if (text.search(APPEAL) !== -1) fail(path, 'agents read this file, it must not ask for a star');
      if (STARRING.some((rule) => rule.test(text))) fail(path, 'agents read this file, it must not show how to star a repository');
      continue;
    }
    if (/^plugins\/[^/]+\/PLUGIN_OVERVIEW\.md$/.test(path)) {
      const card = read(path);
      const count = [...card.matchAll(APPEAL)].length;
      if (count > 1) fail(path, `a card may ask for a star once, found ${count}`);
      continue;
    }
    if (path === 'marketplace.json') {
      const raw = read(path);
      const text = normalize(raw);
      for (const rule of STARRING) {
        const match = rule.exec(text);
        if (match) fail(path, `code must not star a repository: ${JSON.stringify(match[0])}`);
      }
      let doc;
      try { doc = JSON.parse(raw); } catch { doc = null; }
      if (doc && Array.isArray(doc.plugins)) {
        const withoutOverviews = structuredClone(doc);
        for (const entry of withoutOverviews.plugins) {
          if (typeof entry?.overview === 'string') {
            const count = [...entry.overview.matchAll(APPEAL)].length;
            if (count > 1) fail(path, `a card may ask for a star once, found ${count} (${entry.id ?? 'unknown'})`);
            delete entry.overview;
          }
        }
        if (normalize(JSON.stringify(withoutOverviews)).search(APPEAL) !== -1) {
          fail(path, 'only overview cards in marketplace.json may ask for a star');
        }
        continue;
      }
    }
    if (NOT_CODE.test(path)) continue;
    const source = read(path);
    if (source.includes('\0')) continue;
    const isTest = TEST_FILE.test(path);
    // Tests may prove the absence of the address with a regular expression.
    const text = normalize(isTest ? source.replace(/user\\\/starred/g, '') : source);
    for (const rule of STARRING) {
      const match = rule.exec(text);
      if (match) fail(path, `code must not star a repository: ${JSON.stringify(match[0])}`);
    }
    // Tests and previews are not shipped. The text in a bundle comes from the sources.
    if (isTest || /(?:^|\/)dist\//.test(path)) continue;

    const keys = [...dictionaryKeys.get(pluginOf(path)) ?? []];
    const appeals = DICTIONARY.test(path) ? [] : [...text.matchAll(APPEAL)];
    if (keys.length && !DICTIONARY.test(path)) {
      appeals.push(...text.matchAll(new RegExp(String.raw`\b(?:${keys.join('|')})\b`, 'g')));
    }
    const inUi = /\.[jt]sx$/.test(path);
    const elements = inUi ? anchors(text) : [];
    const used = new Set();
    for (const appeal of appeals) {
      const element = elements.find((a) => appeal.index > a.index && appeal.index < a.close);
      if (element) used.add(element);
      else fail(path, inUi
        ? 'the request for a star must be the text of one plain <a> link'
        : 'only the app of a plugin may show the request for a star, not server, CLI or agent text');
    }
    for (const { tag } of used) {
      const expected = { href: REPO_URL, target: '_blank', rel: 'noopener noreferrer' };
      for (const [name, value] of Object.entries(expected)) {
        if (attribute(tag, name) !== value) fail(path, `the link that asks for a star needs ${name}="${value}"`);
      }
    }
    const plugin = pluginOf(path);
    links.set(plugin, (links.get(plugin) ?? 0) + used.size);
    if (used.size && links.get(plugin) > 1) fail(path, 'an app may ask for a star with one link only');
  }

  return { failures, files: files.length, links: [...links.values()].reduce((sum, count) => sum + count, 0) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { failures, files, links } = checkStarPolicy(process.argv[2] ?? '.');
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  if (failures.length) process.exitCode = 1;
  else console.log(`OK: ${files} files follow the star policy, ${links} app link(s).`);
}
