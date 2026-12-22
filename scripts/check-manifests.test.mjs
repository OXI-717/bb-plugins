import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, basename, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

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
  'missing OXI prefix': (m) => { m.plugins[0].displayName = 'Account Pool'; },
  'non-English description': (m) => { m.plugins[0].description = 'Описание плагина'; },
  'empty description': (m) => { m.plugins[0].description = ''; },
  'branch pin': (m) => { m.plugins[0].source.git.ref = 'main'; },
  'commit pin': (m) => { m.plugins[0].source.git.commit = 'abc123'; },
  'wrong tag prefix': (m) => { m.plugins[0].source.git.tagPrefix = 'other/'; },
  'wrong range': (m) => { m.plugins[0].source.git.range = '^99.0.0'; },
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
});
test('rejects oversized, non-English, or relative-link PLUGIN_OVERVIEW.md and missing README.md', () => {
  assert.notEqual(check((_edit, root) => writeFileSync(join(root, 'plugins/vpn-guard/PLUGIN_OVERVIEW.md'), 'a'.repeat(4001))).status, 0);
  assert.notEqual(check((_edit, root) => writeFileSync(join(root, 'plugins/vpn-guard/PLUGIN_OVERVIEW.md'), '# OXI VPN Guard\n\nSee [docs](docs/operations.md).\n')).status, 0);
  assert.notEqual(check((_edit, root) => writeFileSync(join(root, 'plugins/vpn-guard/PLUGIN_OVERVIEW.md'), '# OXI VPN Guard\n\nОписание на русском.\n')).status, 0);
  assert.notEqual(check((_edit, root) => unlinkSync(join(root, 'plugins/model-connections/README.md'))).status, 0);
});
