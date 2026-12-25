// @vitest-environment jsdom
import {readdirSync, readFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {cleanup} from '@testing-library/react';
import {loadPluginApp, renderSlot} from '@get-bb/plugin-sdk/testing/app';

// jsdom has no media queries; the new-thread panel reads one.
vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}));
const app = await loadPluginApp(() => import('./app'));
const settings = app.settingsSections.find(section => section.id === 'connections')!;
const REPOSITORY = 'https://github.com/OXI-717/bb-plugins';
const marker = /★|star on github|поставить звезду|github\.com\/OXI-717\/bb-plugins|user\/starred/iu;
afterEach(() => {cleanup(); localStorage.clear();});

it.each([null, 'proj_example'])('ends the project settings with one quiet GitHub link (project %s)', projectId => {
  const slot = renderSlot(settings, {}, {context: {projectId}});
  const links = slot.getAllByRole('link');
  expect(links).toHaveLength(1);
  const link = links[0]!;
  expect(link.textContent).toBe('Star on GitHub');
  expect(slot.getByRole('link', {name: 'Star on GitHub'})).toBe(link);
  // The logo and the arrow are decoration; the underlined words are the name.
  expect([...link.children].map(part => part.getAttribute('data-icon') ?? part.textContent)).toEqual(['Github', 'Star on GitHub', 'ExternalLink']);
  expect(link.querySelectorAll('[aria-hidden=true]')).toHaveLength(2);
  expect(link.children[1]!.className).toMatch(/(^| )underline( |$)/);
  expect(link.getAttribute('href')).toBe(REPOSITORY);
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  // Last in the section, after its explanation and action.
  expect(slot.container.firstElementChild?.lastElementChild?.contains(link)).toBe(true);
  expect(link.parentElement?.querySelector('button, input')).toBeNull();
  expect(slot.inspection.rpcCalls).toEqual([]);
  slot.rerender(<settings.component/>);
  expect(slot.getAllByRole('link')).toHaveLength(1);
});

const surface = <T,>(list: readonly T[], match: (entry: T) => boolean) => {
  const found = list.find(match);
  if (!found) throw new Error('Missing surface');
  return found;
};
const thread = {threadId: 'thr_example', params: null};
const surfaces: [string, () => ReturnType<typeof renderSlot>][] = [
  ['board', () => renderSlot(app.navPanels[0]!, {subPath: ''}, host)],
  ['project setup and tracker access', () => renderSlot(app.navPanels[0]!, {subPath: 'manage/proj_example'}, host)],
  ['thread panel', () => renderSlot(surface(app.threadPanelActions, a => a.id === 'taskboard-panel'), thread, host)],
  ['task detail', () => renderSlot(surface(app.threadPanelActions, a => a.id === 'project-task-detail'), thread, host)],
  ['new-thread panel', () => renderSlot(app.newThreadPanelActions[0]!, {projectId: 'proj_example'} as never, host)],
  ['composer action', () => renderSlot({component: app.composerCustomizations[0]!.actions![0]!.component} as never, {}, host)],
  ['machine marks settings', () => renderSlot(surface(app.settingsSections, s => s.id === 'machine-marks'), {}, host)],
  ['credentials form', () => renderSlot(app.pendingInteractions[0]!, {
    interaction: {id: 'int_example', threadId: 'thr_example', title: 'Credentials', createdAt: 1, expiresAt: null,
      payload: {projectId: 'proj_example', projectName: 'Example', linearTeamKey: 'DEMO', jiraBaseUrl: '', jiraEmail: '',
        linearCredentialConfigured: false, jiraCredentialConfigured: false}},
    submit: async () => {}, cancel: async () => {}
  }, host)]
];
const host = {
  context: {projectId: 'proj_example', threadId: 'thr_example'},
  rpc: {
    threadProject: () => ({projectId: 'proj_example'}),
    listProjects: () => ({projects: [{id: 'proj_example', name: 'Example', sources: []}]})
  }
} as never;

it.each(surfaces)('keeps the GitHub request out of the %s', async (_name, open) => {
  const slot = open();
  // Let the surface leave its loading state: every other RPC method rejects.
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(slot.container.ownerDocument.body.innerHTML).not.toMatch(marker);
});

it('ships the GitHub request once, only inside the settings section', () => {
  const root = import.meta.dirname;
  const skipped = new Set(['node_modules', 'dist', 'preview', 'test']);
  const files = (dir: string): string[] => readdirSync(dir, {withFileTypes: true}).flatMap(entry =>
    entry.isDirectory() ? (skipped.has(entry.name) ? [] : files(join(dir, entry.name)))
      : /\.(tsx?|css)$/u.test(entry.name) && !/\.test\.tsx?$/u.test(entry.name) ? [join(dir, entry.name)] : []);
  const shipped = files(root);
  expect(shipped.length).toBeGreaterThan(50);
  expect(shipped.filter(file => marker.test(readFileSync(file, 'utf8'))).map(file => relative(root, file))).toEqual(['app.tsx']);
  const source = readFileSync(join(root, 'app.tsx'), 'utf8');
  const section = source.match(/\nfunction TaskboardSettingsInfo\(\) \{[\s\S]*?\n\}\n/u)?.[0] ?? '';
  expect(section.split(REPOSITORY)).toHaveLength(2);
  expect(section).not.toContain('★');
  expect(section.match(/star on github/giu)).toHaveLength(1);
  expect(source.replace(section, '')).not.toMatch(marker);
  // One declaration and one registration: no other surface renders the section.
  expect(source.match(/\bTaskboardSettingsInfo\b/gu)).toHaveLength(2);
});
