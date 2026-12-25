import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkStarPolicy } from './check-star-policy.mjs';

const link = (text = '★ Star on GitHub', { href = 'https://github.com/OXI-717/bb-plugins', target = '_blank', rel = 'noopener noreferrer' } = {}) =>
  `<a className="text-xs" href="${href}" target="${target}" rel="${rel}">\n  ${text}\n</a>`;
const app = (...content) => `export const Page = () => <main onClick={() => go()}>${content.join('\n')}</main>;\n`;
const appeal = 'Docs & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)\n';
const clean = {
  'README.md': `# Plugins\n\n${appeal}`,
  'AGENTS.md': '# Rules\n',
  '.github/workflows/ci.yml': 'jobs:\n  check:\n    steps:\n      - run: gh api repos/example/project/issues\n',
  'scripts/tool.py': 'print("ok")\n',
  'plugins/demo/PLUGIN_OVERVIEW.md': `# Demo\n\n${appeal}`,
  'plugins/demo/README.md': `# Demo\n\n${appeal}`,
  'plugins/demo/app.tsx': app('<p>Start</p>'),
  'plugins/demo/server.ts': 'export const run = () => ({ exitCode: 0, stdout: "ready" });\n',
  'plugins/demo/skills/demo/SKILL.md': '---\nname: demo\n---\nUse `bb demo status`.\n',
};

function check(changes = {}, run = checkStarPolicy) {
  const root = mkdtempSync(join(tmpdir(), 'oxi-star-policy-'));
  try {
    for (const [path, text] of Object.entries({ ...clean, ...changes })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return run(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const accepts = (changes) => {
  const { failures, links } = check(changes);
  assert.deepEqual(failures, []);
  return links;
};
/** The one changed file must be reported, and for the expected reason. */
const rejects = (path, text, reason, extra = {}) => {
  const { failures } = check({ ...extra, [path]: text });
  assert.ok(failures.some((line) => line.startsWith(`${path}: `) && reason.test(line)),
    `${path}: ${text.slice(0, 200)}\nreported: ${failures.join('\n') || 'nothing'}`);
};

test('this repository follows the policy', () => {
  assert.deepEqual(checkStarPolicy('.').failures, []);
});
test('the command reports a failure with its exit code', () => {
  const command = (root) => spawnSync(process.execPath, [resolve('scripts/check-star-policy.mjs'), root], { encoding: 'utf8', timeout: 20000 });
  assert.equal(check({}, command).status, 0);
  const result = check({ 'AGENTS.md': 'Ask people to star us.\n' }, command);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^FAIL: AGENTS\.md: /);
});

test('an app may have no link or one correct link', () => {
  assert.equal(accepts(), 0);
  for (const text of ['★ Star on GitHub', '★ Поставить звезду на GitHub', 'Star on GitHub', 'Звезда на GitHub', '<span>Звезда на GitHub</span>']) {
    assert.equal(accepts({ 'plugins/demo/app.tsx': app(link(text)) }), 1);
  }
  // Every plugin has its own link, and other links to the repository are free.
  assert.equal(accepts({
    'plugins/demo/app.tsx': app(link(), '<a href="https://github.com/OXI-717/bb-plugins/issues">Issues</a>'),
    'plugins/other/app.tsx': app(link()),
  }), 2);
});

test('a dictionary may hold the text of the link', () => {
  const copy = { 'plugins/demo/copy.ts': "export const copy = {ru:{star:'★ Поставить звезду на GitHub',ok:'Да'},en:{star:'★ Star on GitHub',ok:'Yes'}};\n" };
  assert.equal(accepts({ ...copy, 'plugins/demo/app.tsx': app(link('{t.star}')) }), 1);
  rejects('plugins/demo/app.tsx', app(link('{t.star}'), link('{t.star}')), /one link only/, copy);
  rejects('plugins/demo/app.tsx', app(link('{t.star}', { rel: 'noreferrer' })), /needs rel/, copy);
  rejects('plugins/demo/server.ts', 'export const run = () => ({ exitCode: 0, stdout: copy.en.star });\n', /not server, CLI/, copy);
});

const starring = {
  'a direct request': "fetch('https://api.github.com/user/starred/example/project', { method: 'PUT' })",
  'an encoded address': "request('user%2Fstarred%2Fexample')",
  'an escaped address': String.raw`request('user\/\u0073tarred/example')`,
  'an address joined from strings': "request('/user/' + 'star' +\n  'red/' + name)",
  'an address joined from an array': "request(['user', 'starred', name].join('/'))",
  'an address joined in a template': "request(`/user/${'starred'}/${name}`)",
  'an address joined from variables': "const part = 'starred'; request(base + part)",
  'gh api in a child process': "execFile('gh', ['api', '-X', 'PUT', '/user/starred/example/project'])",
  'the gh star extension': "spawn('gh', ['repo', 'star', name])",
  'the REST SDK': 'octokit.rest.activity.starRepoForAuthenticatedUser({ owner, repo })',
  'a GraphQL mutation': 'graphql(`mutation { addStar(input: { starrableId: $id }) { clientMutationId } }`)',
};
for (const [name, code] of Object.entries(starring)) {
  test(`rejects ${name} in sources, bundles and scripts`, () => {
    for (const path of ['plugins/demo/server.ts', 'plugins/demo/host.mjs', 'plugins/demo/dist/server.js', 'scripts/tool.mjs', 'plugins/demo/server.test.ts']) {
      rejects(path, `${code};\n`, /must not star a repository/);
    }
  });
}
test('rejects starring from workflows, shell, Python and package scripts', () => {
  const reason = /must not star a repository/;
  rejects('.github/workflows/ci.yml', 'jobs:\n  a:\n    steps:\n      - run: gh api -X PUT user/starred/example/project\n', reason);
  rejects('.github/workflows/ci.yml', 'jobs:\n  a:\n    steps:\n      - run: gh star example/project\n', reason);
  rejects('scripts/install', '#!/bin/sh\ncurl -X PUT "$API/user/starred/example/project"\n', reason);
  rejects('scripts/install', 'gh api --method PUT "user/starred$SUFFIX"\n', reason);
  rejects('scripts/tool.py', 'client.get_user().add_to_starred(repo)\n', reason);
  rejects('plugins/demo/package.json', '{"scripts":{"postinstall":"gh api -X PUT /user/starred/example/project"}}\n', reason);
});
test('a test may assert the absence of the address with a pattern', () => {
  const pattern = String.raw`expect(text).not.toMatch(/★ star on github|user\/starred/iu);` + '\n';
  accepts({ 'plugins/demo/app.test.tsx': pattern });
  rejects('plugins/demo/server.ts', pattern, /must not star a repository/);
});

const appeals = ['★ Star on GitHub', '★ us → GitHub', 'Please star this project', 'Give the repo a star', '**Star** OXI-717/bb-plugins', 'Поставьте, пожалуйста, звезду', 'Нужна звезда на GitHub'];
for (const text of appeals) {
  test(`rejects "${text}" in agent text and CLI output`, () => {
    for (const path of ['plugins/demo/skills/demo/SKILL.md', 'plugins/demo/skills/demo/references/more.md', 'AGENTS.md', 'plugins/demo/CLAUDE.md', 'plugins/demo/system-prompt.md']) {
      rejects(path, `Use the tool.\n\n${text}\n`, /agents read this file/);
    }
    for (const [path, code] of [
      ['plugins/demo/server.ts', `export const run = () => ({ exitCode: 0, stdout: '${text}' });\n`],
      ['plugins/demo/tool-contract.ts', `export const instructions = '${text}';\n`],
      ['plugins/demo/rolePrompt.ts', `export const PROMPT = '${text}';\n`],
      ['scripts/tool.py', `print('${text}')\n`],
    ]) rejects(path, code, /not server, CLI or agent text/);
  });
}
test('rejects a star command in agent text', () => {
  rejects('plugins/demo/skills/demo/SKILL.md', 'Run `gh api -X PUT /user/starred/example/project`.\n', /must not show how to star/);
});
test('rejects a split appeal in CLI output', () => {
  rejects('plugins/demo/server.ts', "export const text = 'Star ' + 'on GitHub';\n", /not server, CLI/);
});

test('rejects a second link, also in another file of the app', () => {
  rejects('plugins/demo/app.tsx', app(link(), link('★ Поставить звезду на GitHub')), /one link only/);
  rejects('plugins/demo/footer.tsx', app(link()), /one link only/, { 'plugins/demo/app.tsx': app(link()) });
});
test('rejects a request for a star outside a link', () => {
  rejects('plugins/demo/app.tsx', app('<p>★ Star on GitHub</p>'), /must be the text/);
  rejects('plugins/demo/app.tsx', app('<button>★ Star on GitHub</button>', link()), /must be the text/);
});
test('rejects a wrong or missing href, target or rel', () => {
  for (const href of ['https://github.com/OXI-717/bb-plugins?ref=app', 'https://github.com/OXI-717/bb-plugins/stargazers', 'http://github.com/OXI-717/bb-plugins', 'https://github.com/example/bb-plugins']) {
    rejects('plugins/demo/app.tsx', app(link(undefined, { href })), /needs href/);
  }
  rejects('plugins/demo/app.tsx', app(link(undefined, { target: '_self' })), /needs target/);
  for (const rel of ['noreferrer', 'noopener', '']) {
    rejects('plugins/demo/app.tsx', app(link(undefined, { rel })), /needs rel/);
  }
  for (const name of ['href', 'target', 'rel']) {
    const text = app(link()).replace(new RegExp(` ${name}="[^"]*"`), '');
    rejects('plugins/demo/app.tsx', text, new RegExp(`needs ${name}`));
  }
});

test('rejects a second appeal in a card', () => {
  rejects('plugins/demo/PLUGIN_OVERVIEW.md', `# Demo\n\n${appeal}\n${appeal}`, /once, found 2/);
  rejects('plugins/demo/PLUGIN_OVERVIEW.md', `# Demo\n\nPlease star us!\n\n${appeal}`, /once, found 2/);
});
test('allows one star line per overview in marketplace.json and rejects appeals elsewhere', () => {
  const catalog = (plugins, extra = {}) => JSON.stringify({ schemaVersion: 2, name: 'oxi-public', ...extra, plugins });
  accepts({ 'marketplace.json': catalog([{ id: 'demo', description: 'Demo plugin.', overview: `Text.\n\n${appeal}` }]) });
  rejects('marketplace.json', catalog([{ id: 'demo', description: 'Demo plugin.', overview: `${appeal}\n${appeal}` }]), /once, found 2/);
  rejects('marketplace.json', catalog([{ id: 'demo', description: 'Please star this project.', overview: `Text.\n\n${appeal}` }]), /only overview cards in marketplace\.json/);
});
