import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, basename, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkPluginPages, MAX_OVERVIEW_CHARS, STAR_LINE, UNFINISHED_PAGES } from './plugin-pages.mjs';

const checker = resolve('scripts/check-manifests.mjs');
test('all injected skills have valid BB frontmatter', () => {
  const files = globSync('plugins/*/skills/*/SKILL.md');
  assert.ok(files.length, 'no skill files found');
  const headers = files.map(file => {
    const header = /^\s*---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(readFileSync(file, 'utf8'));
    assert.ok(header, `${file}: missing frontmatter delimiters`);
    return header[1];
  });
  // The manifest job runs before npm install. Use the runner's standard Ruby YAML parser.
  const parsed = spawnSync('ruby', ['-ryaml', '-rjson', '-e', `
    puts JSON.generate(JSON.parse(STDIN.read).map do |header|
      # Unlike BB, Psych silently overwrites duplicate mapping keys.
      root = YAML.parse(header)&.root
      next unless root.is_a?(Psych::Nodes::Mapping)
      keys = root.children.each_slice(2).map { |key, _| key.value }
      YAML.safe_load(header) if keys.uniq == keys
    rescue Psych::Exception
      nil
    end)
  `],
    { input: JSON.stringify(headers), encoding: 'utf8', timeout: 10000 });
  assert.equal(parsed.status, 0, parsed.error?.message ?? 'invalid skill YAML');
  const metadata = JSON.parse(parsed.stdout);
  for (const [index, file] of files.entries()) {
    assert.ok(metadata[index], `${file}: invalid YAML mapping or duplicate keys`);
    const { name, description } = metadata[index];
    assert.equal(typeof name, 'string', `${file}: missing name`);
    assert.match(name.trim(), /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u, file);
    assert.equal(name.trim(), basename(dirname(file)), `${file}: skill directory mismatch`);
    assert.equal(typeof description, 'string', `${file}: missing description`);
    assert.ok(description.trim().length > 0 && description.trim().length <= 1024, `${file}: invalid description`);
  }
});

function check(mutate = () => {}, env = {}) {
  const root = mkdtempSync(join(tmpdir(), 'oxi-manifest-test-'));
  try {
    for (const path of ['plugins', 'icons', '.bb', 'marketplace.json']) {
      cpSync(path, join(root, path), { recursive: true, filter: (p) => !/\/(node_modules|dist|coverage)(\/|$)/.test(p) });
    }
    const edit = (path, fn) => {
      const file = join(root, path);
      const data = JSON.parse(readFileSync(file, 'utf8'));
      fn(data);
      writeFileSync(file, JSON.stringify(data));
    };
    mutate(edit, root);
    return spawnSync(process.execPath, [checker, root], { env: { ...process.env, GITHUB_REF_TYPE: 'branch', ...env }, encoding: 'utf8', timeout: 10000 });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
test('all packages and a matching release tag pass', () => {
  const result = check(); assert.equal(result.status, 0, result.stderr);
  const version = JSON.parse(readFileSync('plugins/federation-pilot/package.json')).version;
  assert.equal(check(undefined, { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: `federation-pilot/v${version}` }).status, 0);
});
const cases = {
  'v1 schema version': (m) => { m.schemaVersion = 1; },
  'wrong schema url': (m) => { m.$schema = 'https://getbb.app/schemas/marketplace.schema.json'; },
  'missing OXI prefix': (m) => { m.plugins[0].displayName = 'Account Pool'; },
  'non-English description': (m) => { m.plugins[0].description = 'Описание плагина'; },
  'empty description': (m) => { m.plugins[0].description = ''; },
  'branch pin': (m) => { m.plugins[0].source.git.ref = 'main'; },
  'commit pin': (m) => { m.plugins[0].source.git.commit = 'abc123'; },
  'wrong tag prefix': (m) => { m.plugins[0].source.git.tagPrefix = 'other/'; },
  'wrong range': (m) => { m.plugins[0].source.git.range = '^99.0.0'; },
  'missing category': (m) => { delete m.plugins[0].category; },
  'missing overview': (m) => { delete m.plugins[0].overview; },
  'missing package listing': (m) => { m.plugins.pop(); },
  'duplicate listing': (m) => { m.plugins[1] = m.plugins[0]; },
};
for (const [name, mutate] of Object.entries(cases)) {
  test(`rejects ${name}`, () => assert.notEqual(check((edit) => edit('marketplace.json', mutate)).status, 0));
}
test('rejects package text and lockfile drift', () => {
  for (const mutate of [d => { d.bb.name = 'OXI Different'; }, d => { d.bb.description = 'A different English description for this plugin.'; }]) {
    assert.notEqual(check(edit => edit('plugins/vpn-guard/package.json', mutate)).status, 0);
  }
  assert.notEqual(check(edit => edit('plugins/vpn-guard/package-lock.json', d => { d.version = '99.0.0'; })).status, 0);
});
test('rejects unknown and stale release tags', () => {
  for (const tag of ['unknown/v1.0.0', 'federation-pilot/v0.2.5']) {
    assert.notEqual(check(undefined, { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: tag }).status, 0);
  }
});
test('rejects crawler-excluded fork inside .bb/plugins.json', () => {
  const res = check(edit => edit('.bb/plugins.json', c => {
    c.plugins.push({ name: 'auto-archive', source: './plugins/auto-archive' });
  }));
  assert.notEqual(res.status, 0);
});
test('rejects missing or invalid bbMarketplace category', () => {
  assert.notEqual(check(edit => edit('plugins/vpn-guard/package.json', d => { delete d.bbMarketplace; })).status, 0);
  assert.notEqual(check(edit => edit('plugins/vpn-guard/package.json', d => { d.bbMarketplace.category = 'not-a-category'; })).status, 0);
  const drift = check(edit => edit('plugins/vpn-guard/package.json', d => { d.bbMarketplace.category = 'utilities'; }));
  assert.notEqual(drift.status, 0);
  assert.match(drift.stderr, /marketplace\.json/);
  assert.match(drift.stderr, /plugins\/vpn-guard\/package\.json/);
});
test('rejects category or overview drift in one file and names the file to update', () => {
  const fromPlugin = check((_edit, root) => {
    const file = join(root, 'plugins/auto-archive/PLUGIN_OVERVIEW.md');
    writeFileSync(file, `${readFileSync(file, 'utf8')}Extra line.\n`);
  });
  assert.notEqual(fromPlugin.status, 0);
  assert.match(fromPlugin.stderr, /marketplace\.json/);
  assert.match(fromPlugin.stderr, /plugins\/auto-archive\/PLUGIN_OVERVIEW\.md/);

  const fromCatalog = check(edit => edit('marketplace.json', m => {
    const entry = m.plugins.find(p => p.id === 'auto-archive');
    entry.overview = `${entry.overview}Extra line.\n`;
  }));
  assert.notEqual(fromCatalog.status, 0);
  assert.match(fromCatalog.stderr, /marketplace\.json/);
  assert.match(fromCatalog.stderr, /plugins\/auto-archive\/PLUGIN_OVERVIEW\.md/);

  const catalogCat = check(edit => edit('marketplace.json', m => {
    m.plugins.find(p => p.id === 'auto-archive').category = 'utilities';
  }));
  assert.notEqual(catalogCat.status, 0);
  assert.match(catalogCat.stderr, /marketplace\.json/);
  assert.match(catalogCat.stderr, /plugins\/auto-archive\/package\.json/);
});
test('rejects an overview longer than 4000 characters even for unfinished pages', () => {
  const longText = `${'a'.repeat(4001)}\n`;
  const res = check((edit, root) => {
    writeFileSync(join(root, 'plugins/oxi-projects/PLUGIN_OVERVIEW.md'), longText);
    edit('marketplace.json', m => {
      m.plugins.find(p => p.id === 'oxi-projects').overview = longText;
    });
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /4000/);
  assert.match(res.stderr, /plugins\/oxi-projects\/PLUGIN_OVERVIEW\.md/);
  assert.match(res.stderr, /marketplace\.json/);
});
test('rejects empty, non-English, or relative-link PLUGIN_OVERVIEW.md and missing README.md', () => {
  assert.notEqual(check((_edit, root) => writeFileSync(join(root, 'plugins/vpn-guard/PLUGIN_OVERVIEW.md'), '\n')).status, 0);
  assert.notEqual(check((_edit, root) => writeFileSync(join(root, 'plugins/vpn-guard/PLUGIN_OVERVIEW.md'), '# OXI VPN Guard\n\nSee [docs](docs/operations.md).\n')).status, 0);
  assert.notEqual(check((_edit, root) => writeFileSync(join(root, 'plugins/vpn-guard/PLUGIN_OVERVIEW.md'), '# OXI VPN Guard\n\nОписание на русском.\n')).status, 0);
  assert.notEqual(check((_edit, root) => unlinkSync(join(root, 'plugins/model-connections/README.md'))).status, 0);
});
test('runs the page rules on the listed plugins', () => {
  const card = 'plugins/pool-maintenance/PLUGIN_OVERVIEW.md';
  assert.ok(!UNFINISHED_PAGES.includes('pool-maintenance'));
  const text = `${'a'.repeat(500)}\n\n${STAR_LINE}\n`;
  const res = check((edit, root) => {
    writeFileSync(join(root, card), text);
    edit('marketplace.json', m => {
      m.plugins.find(p => p.id === 'pool-maintenance').overview = text;
    });
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /pool-maintenance: PLUGIN_OVERVIEW\.md may have 500 characters/);
});

// The rules of the plugin page, each on a small plugin that breaks only this rule.
const icons = JSON.parse(readFileSync('scripts/bb-icon-names.json', 'utf8'));
const page = {
  'package.json': { engines: { bb: '>=0.46.1' }, bb: { branding: { icon: 'Archive' } } },
  'PLUGIN_OVERVIEW.md': `Keeps the sidebar short.\n\n${STAR_LINE}\n`,
  'app.tsx': `import { actionTitle } from './names.js';
const label = "Продолжить";
// slots.navPanel({ id: 'old', title: 'Старое', component: Old })
export default (app) => {
  app.slots.navPanel({ id: 'demo', title: 'Demo', component: () => <h1 title="Привет">BB's {label}</h1> });
  app.slots.experimental_threadAction({ id: 'go', title: actionTitle, item: () => ({ label, title: 'Видимый текст' }) });
};
`,
  'names.ts': 'export const actionTitle: string = "Continue thread";\n',
  'server.ts': `const on = true;
bb.cli.register(defineCli({ name: 'demo', summary: 'Show the demo', commands: {
  set: cliCommand({ summary: on ? 'Turn on' : 'Turn off', async run() { return { summary: 'Готово', stdout: \`\${on ? 'Да' : "Нет"}\` }; } }),
} }));
`,
  'server.test.ts': "defineCli({ summary: 'Тест' });\n",
};
function pages(changes = {}, unfinished = [], wrongIcons = {}) {
  const root = mkdtempSync(join(tmpdir(), 'oxi-plugin-page-'));
  try {
    for (const [path, content] of Object.entries({ ...page, ...changes })) {
      const file = join(root, 'plugins/demo', path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    }
    return checkPluginPages(root, ['demo'], { icons, unfinished, wrongIcons });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const rejects = (changes, ...messages) => {
  const failures = pages(changes);
  assert.equal(failures.length, messages.length, failures.join('\n'));
  messages.forEach((message, index) => assert.match(failures[index], message));
};
const manifest = (icon, bb = '>=0.46.1') => ({ 'package.json': { engines: { bb }, bb: { branding: { icon } } } });

test('accepts a finished page and Russian text that BB does not print in Capabilities', () => {
  assert.deepEqual(pages(), []);
});
test('an overview may have 500 characters and no more', () => {
  const card = (length) => ({ 'PLUGIN_OVERVIEW.md': `${'a'.repeat(length - STAR_LINE.length - 3)}\n\n${STAR_LINE}\n` });
  assert.equal(MAX_OVERVIEW_CHARS, 500);
  assert.deepEqual(pages(card(500)), []);
  rejects(card(501), /^demo: PLUGIN_OVERVIEW\.md may have 500 characters, found 501/);
});
test('an overview has no heading, no install command and ends with the star line', () => {
  const card = (text) => ({ 'PLUGIN_OVERVIEW.md': text });
  for (const heading of ['# Demo', '## Features']) rejects(card(`${heading}\n\nText.\n\n${STAR_LINE}\n`), /must not have a # heading/);
  rejects(card(`Run bb plugin install demo.\n\n${STAR_LINE}\n`), /must not have "bb plugin install"/);
  rejects(card('Text.\n'), /must end with this line/);
  rejects(card(`Text.\n\n${STAR_LINE.replace('if useful', 'please')}\n`), /must end with this line/);
  rejects(card(`${STAR_LINE}\n\nText.\n`), /must end with this line/);
});
test('an icon is a known BB name or an SVG file inside the plugin', () => {
  rejects(manifest('Network'), /BB has no icon "Network" and would show a lightning bolt/);
  rejects(manifest(undefined), /icon is missing/);
  rejects(manifest('./assets/icon.svg'), /icon \.\/assets\/icon\.svg does not exist/);
  assert.deepEqual(pages({ ...manifest('./assets/icon.svg'), 'assets/icon.svg': '<svg/>' }), []);
  rejects({ ...manifest('./icon.png'), 'icon.png': 'x' }, /must be an SVG file inside the plugin/);
  rejects(manifest('./../../icon.svg'), /must be an SVG file inside the plugin/);
});
test('recorded icon names do not vouch for an older BB', () => {
  assert.deepEqual(pages(manifest('Archive', '>=0.43.3')), []);
  rejects(manifest('Archive', '>=0.43.2'), /recorded since BB 0\.43\.3, but engines\.bb is >=0\.43\.2/);
  rejects(manifest('Archive', '>=0.42'), /recorded since BB 0\.43\.3/);
});
test('an icon has to exist in the oldest BB of the plugin', () => {
  rejects(manifest('FolderSearch', '>=0.51.0'), /icon "FolderSearch" only since 0\.52\.0, but engines\.bb is >=0\.51\.0/);
  assert.deepEqual(pages(manifest('FolderSearch', '>=0.52.0')), []);
});
test('icon names in the interface exist in BB', () => {
  const app = (code, more = {}) => ({ 'app.tsx': code, ...more });
  const wrong = /^demo: app\.tsx:\d+: BB has no icon "RefreshCw" and would show a lightning bolt/;
  for (const code of [
    '<Icon name="RefreshCw" className="x" />',
    '<Icon className={cn("x", { y: true })}\n  name={"RefreshCw"} />',
    "<RegisteredIcon name={busy === 'Shown' ? 'Check' : 'RefreshCw'} />",
    '<MenuItem icon="RefreshCw" />',
    "slots.action({ id: 'go', title: 'Go', icon: 'RefreshCw', item: () => null });",
    "h(Row, { icon: 'RefreshCw', label });",
  ]) rejects(app(code), wrong);
  assert.match(pages(app('<Icon name="refresh" />')).join(), /has no icon "refresh"/);
  assert.match(pages(app("const item = { icon: 'FolderSearch' };")).join(), /only since 0\.52\.0/);
  // Data, other values of icon, tests, previews and own copies of BB components.
  assert.deepEqual(pages(app(`<Icon name={row.icon} />; <Icon name="Check" />; const mark = { icon: 'laptop' };
<Row icon="./assets/icon.svg" />; // <Icon name="RefreshCw" />`, {
    'app.test.tsx': '<Icon name="RefreshCw" />', 'preview/main.tsx': '<Icon name="RefreshCw" />', 'components/ui/button.tsx': '<Icon name="RefreshCw" />',
  })), []);
});
test('an allowed wrong icon has to be needed', () => {
  const allowed = (code) => pages({ 'app.tsx': code }, [], { demo: ['Shield'] });
  assert.deepEqual(allowed('<Icon name="Shield" />'), []);
  assert.match(allowed('<Icon name="RefreshCw" />; <Icon name="Shield" />').join(), /^demo: app\.tsx:1: BB has no icon "RefreshCw"[^,]*$/);
  const fixed = allowed('<Icon name="Lock" />');
  assert.equal(fixed.length, 1);
  assert.match(fixed[0], /^demo: KNOWN_WRONG_ICONS .* does not need "Shield" any more/);
});
test('the title of a registration is English', () => {
  const app = (code) => ({ 'app.tsx': code });
  const russian = /^demo: app\.tsx:\d+: title must be English/;
  rejects(app("app.slots.navPanel({ id: 'demo', title: 'Страница', component: Page });"), russian);
  rejects(app("app.slots.anything?.({ id: 'demo', title: `Страница` });"), russian);
  rejects(app("const text = 'Продолжить';\nexport const action = { id: 'go', title: text, item: () => null };"), russian);
  rejects(app("export const action = { id: 'go', 'title': 'Продолжить', run() {} };"), russian);
  rejects(app("const p = <p>BB's list</p>;\nslots.tab({ title: compact ? 'Tab' : 'Вкладка', component: Tab });"), russian);
  // Characters outside the basic plane must not shift the places of later text.
  rejects(app(`const marks = '${'📌'.repeat(40)}';\nslots.tab({ id: 'demo', title: 'Вкладка', component: Tab });`), russian);
  rejects({ 'names.ts': 'export const actionTitle = "Продолжить";\n' }, russian);
  rejects(app('slots.tab({ title: makeTitle(), component: Tab });'), /cannot read this title/);
});
test('the summary of a command is English', () => {
  const server = (code) => ({ 'server.ts': code });
  const russian = /^demo: server\.ts:\d+: summary must be English/;
  rejects(server("bb.cli.register({ name: 'demo', summary: 'Показать', async run() {} });"), russian);
  rejects(server("bb.cli.register({ name: 'demo', summary: 'Demo', commands: [{ name: 'a', summary: 'Показать', usage: 'a' }] });"), russian);
  rejects(server("const command = cliCommand({ options: { json: { type: 'boolean' } }, summary: on ? 'On' : 'Выключить' });"), russian);
  rejects(server('const command = cliCommand({ summary: texts.show });'), /cannot read this summary/);
});
test('an entry of the unfinished list has to be needed', () => {
  assert.deepEqual(pages({ 'PLUGIN_OVERVIEW.md': '# Demo\n' }, ['demo']), []);
  assert.deepEqual(pages({ 'server.ts': "defineCli({ summary: 'Показать' });" }, ['demo']), []);
  assert.match(pages({}, ['demo']).join(), /^demo: the page follows all rules now, remove the plugin from UNFINISHED_PAGES/);
  assert.match(pages({}, ['gone']).join(), /^gone: .*names an unknown plugin/);
});
