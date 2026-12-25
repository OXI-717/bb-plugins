import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkPluginPages } from './plugin-pages.mjs';

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const icons = read(new URL('./bb-icon-names.json', import.meta.url));
if (process.argv[2]) process.chdir(process.argv[2]);
const english = (value) => typeof value === 'string' && /^[\x20-\x7e]+$/.test(value);
const CYRILLIC_RE = /[\u0400-\u04FF]/;
const MD_LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)/g;
const VALID_CATEGORIES = new Set([
  'agents-and-providers',
  'cloud-and-remote',
  'code-and-reviews',
  'command-line',
  'environments',
  'file-viewers-and-editors',
  'memory-and-context',
  'notifications',
  'plugin-development',
  'security',
  'tasks-and-workflows',
  'themes-and-appearance',
  'thread-content',
  'thread-management',
  'token-usage-and-limits',
  'utilities',
]);
// Forks that intentionally preserve an upstream ID already listed in the official
// BB marketplace stay in marketplace.json (oxi-public) but are omitted from
// .bb/plugins.json so the official community crawler avoids ID collisions.
const CRAWLER_EXCLUDED_IDS = new Set(['auto-archive']);

const MARKETPLACE_V2_SCHEMA = 'https://getbb.app/schemas/marketplace-v2.schema.json';
const MAX_MARKETPLACE_OVERVIEW_CHARS = 4000;
const marketplace = read('marketplace.json');
const collection = read('.bb/plugins.json');
const seen = new Set();
const releaseTags = new Set();
assert.equal(marketplace.name, 'oxi-public');
assert.equal(marketplace.$schema, MARKETPLACE_V2_SCHEMA, 'marketplace.json must use the v2 schema URL');
assert.equal(marketplace.schemaVersion, 2, 'marketplace.json must use schemaVersion 2');
assert.equal(collection.schemaVersion, 1);
assert.equal(
  collection.plugins.length,
  marketplace.plugins.length - CRAWLER_EXCLUDED_IDS.size,
  'collection count must equal marketplace minus crawler-excluded forks',
);

for (const entry of marketplace.plugins) {
  assert.match(entry.id, /^[a-z][a-z0-9-]*$/);
  assert(!seen.has(entry.id), `duplicate plugin: ${entry.id}`);
  seen.add(entry.id);
  assert(english(entry.displayName) && /^OXI [A-Z0-9]/.test(entry.displayName), `OXI English name required: ${entry.id}`);
  assert(english(entry.description) && entry.description.trim() === entry.description && entry.description.length >= 30 && entry.description.length <= 140, `English description required: ${entry.id}`);
  assert.deepEqual(Object.keys(entry.source), ['git']);
  assert.match(entry.icon?.url ?? '', /^\.\/icons\/[a-z0-9-]+\.svg$/);
  assert(existsSync(entry.icon.url), `missing icon: ${entry.id}`);
  const source = entry.source.git;
  assert.deepEqual(Object.keys(source).sort(), ['range', 'subdir', 'tagPrefix', 'url']);
  assert.equal(source.url, 'https://github.com/OXI-717/bb-plugins.git');
  assert.equal(source.subdir, `plugins/${entry.id}`);
  assert.equal(source.tagPrefix, `${entry.id}/`);
  const inCollection = collection.plugins.some((p) => p.name === entry.id && p.source === `./${source.subdir}`);
  if (CRAWLER_EXCLUDED_IDS.has(entry.id)) {
    assert(!inCollection, `crawler-excluded fork must not be in .bb/plugins.json: ${entry.id}`);
  } else {
    assert(inCollection, `plugin missing from .bb/plugins.json: ${entry.id}`);
  }
  const manifest = read(`${source.subdir}/package.json`);
  assert.equal(manifest.name, `bb-plugin-${entry.id}`, 'persisted plugin ID must match the catalog');
  assert.equal(manifest.bb.name, entry.displayName);
  assert.equal(manifest.bb.description, entry.description);
  const market = manifest.bbMarketplace;
  assert(market && typeof market === 'object' && !Array.isArray(market), `missing bbMarketplace: ${entry.id}`);
  assert(VALID_CATEGORIES.has(market.category), `invalid bbMarketplace.category: ${entry.id}`);
  assert.equal(
    entry.category,
    market.category,
    `category mismatch for ${entry.id}: update marketplace.json or ${source.subdir}/package.json so both match`,
  );
  if (market.secondaryCategories !== undefined) {
    assert(Array.isArray(market.secondaryCategories) && market.secondaryCategories.length <= 3, `invalid secondaryCategories: ${entry.id}`);
    const secSeen = new Set();
    for (const sec of market.secondaryCategories) {
      assert(VALID_CATEGORIES.has(sec) && sec !== market.category && !secSeen.has(sec), `invalid secondary category ${sec}: ${entry.id}`);
      secSeen.add(sec);
    }
  }
  const lock = read(`${source.subdir}/package-lock.json`);
  assert.match(manifest.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  assert.equal(source.range, `^${manifest.version}`);
  assert.equal(manifest.version, lock.version);
  assert.equal(manifest.version, lock.packages[''].version);
  assert.equal(manifest.license, 'MIT');
  for (const kind of ['server', 'app']) {
    const file = manifest.bb[kind];
    if (kind === 'app' && file === undefined) continue;
    assert(file && !file.includes('..') && !file.startsWith('/'));
    assert(existsSync(resolve(source.subdir, file)));
  }
  const overviewPath = `${source.subdir}/PLUGIN_OVERVIEW.md`;
  assert(existsSync(overviewPath), `missing PLUGIN_OVERVIEW.md: ${entry.id}`);
  const overview = readFileSync(overviewPath, 'utf8');
  assert(overview.trim(), `empty PLUGIN_OVERVIEW.md: ${entry.id}`);
  assert(!CYRILLIC_RE.test(overview), `PLUGIN_OVERVIEW.md must be English only: ${entry.id}`);
  for (const match of overview.matchAll(MD_LINK_RE)) {
    assert(match[1].startsWith('https://'), `PLUGIN_OVERVIEW.md link must be https:// (${match[1]}): ${entry.id}`);
  }
  assert.equal(
    typeof entry.overview,
    'string',
    `missing overview for ${entry.id}: update marketplace.json to match ${overviewPath}`,
  );
  assert.equal(
    entry.overview,
    overview,
    `overview mismatch for ${entry.id}: update marketplace.json or ${overviewPath} so both match`,
  );
  const overviewChars = [...entry.overview.replace(/\n$/u, '')].length;
  assert(
    overviewChars <= MAX_MARKETPLACE_OVERVIEW_CHARS,
    `overview for ${entry.id} has ${overviewChars} characters (max ${MAX_MARKETPLACE_OVERVIEW_CHARS}): shorten ${overviewPath} and marketplace.json`,
  );
  assert(existsSync(`${source.subdir}/README.md`), `missing README.md: ${entry.id}`);
  releaseTags.add(`${entry.id}/v${manifest.version}`);
}
const packages = readdirSync('plugins').filter((id) => existsSync(`plugins/${id}/package.json`));
assert.deepEqual([...seen].sort(), packages.sort(), 'every plugin must be listed');
// Length, headings, the star line, icons and labels on the plugin page.
const pageFailures = checkPluginPages('.', packages, { icons });
assert.deepEqual(pageFailures, [], pageFailures.join('\n'));
const expectedCollection = [...seen].filter((id) => !CRAWLER_EXCLUDED_IDS.has(id)).sort();
assert.deepEqual(collection.plugins.map((p) => p.name).sort(), expectedCollection, 'collection IDs must match non-excluded plugins exactly');
if (process.env.GITHUB_REF_TYPE === 'tag') {
  assert(releaseTags.has(process.env.GITHUB_REF_NAME), 'tag must match a plugin version');
}
console.log(`Validated ${seen.size} public plugin(s) (${expectedCollection.length} in community crawler manifest).`);
