// @vitest-environment jsdom
import React from 'react';
import {readdirSync, readFileSync} from 'node:fs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {act, cleanup, screen} from '@testing-library/react';
const said = vi.hoisted(() => [] as string[]);
vi.mock('sonner', () => {
  const say = (text: string, more?: {description?: string}) => { said.push(text, more?.description ?? ''); };
  return {toast: {error: say, success: say, warning: say, info: say}};
});
// A list kept from one scene must not appear in the next one.
vi.mock('./browse-cache', async original => ({...await original<object>(), browseCache: {get: () => undefined, set() {}}}));
import {loadPluginApp} from '@get-bb/plugin-sdk/testing/app';
import {projectBoardSettingsSchema} from './board-settings';
import {copy} from './copy';
import {boards, openBoard, type Board, type Step} from './preview/board-scenes';
import {settle, walk} from './preview/open-board';
import {serverText} from './server-text';
import {saveUiLanguage, type UiLanguage} from './ui-language';

vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}));
Object.assign(Element.prototype, {hasPointerCapture: () => false, scrollIntoView() {}, setPointerCapture() {}, releasePointerCapture() {}});
const app = await loadPluginApp(() => import('./app'));
const russian = /[А-Яа-яЁё]/;
const browser = (language: string) => Object.defineProperty(navigator, 'language', {configurable: true, value: language});
async function open(board: Board) {
  const slot = openBoard(app, board);
  await settle();
  await walk(board.steps);
  return slot;
}
/** What a person reads or hears, also from the messages of the host and the browser. */
const words = () => [...said, ...[...document.body.querySelectorAll('*')].flatMap(element => [
  element.getAttribute('aria-label'), element.getAttribute('title'), element.getAttribute('placeholder'),
  element.tagName === 'TEXTAREA' ? '' : [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join(''),
])].filter((text): text is string => !!text);
const change = (language: UiLanguage) => act(() => saveUiLanguage(language));

beforeEach(() => { said.length = 0; vi.spyOn(window, 'confirm').mockImplementation(text => { said.push(text!); return true; }); });
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); browser('ru-RU'); localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', {key: null, storageArea: localStorage}));
});

// Names, keys, addresses and the words of the tracker stay as they come.
const kept = /^(DEMO-\d+(: Example task DEMO-\d+)?|DEMO|Example\b.*|example|constructor|second|GitHub|Linear|Jira|Todo|In Progress|Backlog|Done|Canceled|High|Low|Urgent|TaskNotes|EP|PR|GitHub Issues|RU|EN|ONE|TWO|ENG|OTHER|proj_example|org\/site|you@example\.com|project = .*|https?:.*|panel:example|x{81}|(★ )?Star on GitHub)$/;
describe('every state of the board', () => {
  it.each(Object.entries(boards))('%s', async (_, board) => {
    const calls: unknown[] = [];
    for (const language of ['de-DE', 'ru-RU']) {
      browser(language); said.length = 0;
      const slot = await open(board);
      const texts = words();
      expect(texts.length).toBeGreaterThan(0);
      if (language === 'de-DE') expect(texts.filter(text => russian.test(text))).toEqual([]);
      else expect(texts.filter(text => /[a-z]{2}/i.test(text) && !russian.test(text) && !kept.test(text.trim()))).toEqual([]);
      // The language changes neither the questions to the server nor what the page stores.
      calls.push({rpc: slot.inspection.rpcCalls, storage: {...localStorage}});
      cleanup(); localStorage.clear();
      window.dispatchEvent(new StorageEvent('storage', {key: null, storageArea: localStorage}));
    }
    expect(calls[1]).toEqual(calls[0]);
  });
});

describe('a change of the language', () => {
  const text = () => document.body.textContent;
  it.each([
    ['list-failed', 'Не удалось связаться с Linear', 'Could not reach Linear'],
    ['preset-moved', 'Набор «Example one» опущен ниже.', 'Moved preset "Example one" down.'],
    ['preset-not-moved', 'Не удалось переставить «Example one»: Проект BB не найден', 'Could not move "Example one": BB project was not found'],
    ['connection-no-team', 'Добавь ключ команды Linear для этого проекта.', 'Add a Linear team key for this project.'],
    ['connection-refused', 'Команда Linear NEXT не найдена', 'Linear team NEXT was not found'],
    ['preferences-long', 'Название статуса должно быть не длиннее 80 знаков', 'expected string to have <=80 characters'],
    ['create-options-failed', 'Linear: не удалось загрузить поля для создания задачи.', 'Linear could not load issue creation options.'],
    ['create-refused', 'Linear отклонил новую задачу', 'Linear rejected the new issue'],
    ['credentials-invalid', 'Этот запрос ключей проекта некорректен.', 'This project credential request is invalid.'],
  ])('translates what is already on the screen: %s', async (scene, before, after) => {
    await open(boards[scene]!);
    expect(text()).toContain(before);
    change('en');
    expect(text()).toContain(after);
    expect(text()).not.toContain(before);
    expect(words().filter(word => russian.test(word) && !said.includes(word))).toEqual([]);
  });
  it('is offered on the pages of the board, once', async () => {
    for (const scene of ['list', 'all', 'no-projects', 'manage', 'manage-no-projects', 'item']) {
      await open(boards[scene]!);
      expect([scene, screen.getAllByRole('button', {name: 'EN'}).length]).toEqual([scene, 1]);
      cleanup();
    }
  });
  const api: Step = [/^Ключ API Linear/, 'Example draft'], priority = [/^Приоритет: /, /^High$/];
  it.each<[string, Board, [ru: RegExp, en: RegExp, value: string][]]>([
    ['a new task', {...boards.create!, steps: [boards.create!.steps[0]!, [/^Заголовок$/, 'Моя задача'], [/^Описание$/, 'Мой текст'], ...priority]},
      [[/^Заголовок$/, /^Title$/, 'Моя задача'], [/^Описание$/, /^Description$/, 'Мой текст']]],
    ['the name of a preset', {...boards.manage!, steps: [[/^Название набора Example one$/, 'Мой набор']]},
      [[/^Название набора Example one$/, /^Preset name for Example one$/, 'Мой набор']]],
    ['the board preferences', {...boards.manage!, steps: [[/^Порядок статусов$/, 'Готово']]},
      [[/^Порядок статусов$/, /^Workflow status order$/, 'Готово']]],
    ['the connection', {...boards.manage!, steps: [api, [/^Ключ команды Linear/, 'НОВЫЙ']]},
      [[/^Ключ API Linear/, /^Linear API key/, 'Example draft'], [/^Ключ команды Linear/, /^Linear team key/, 'НОВЫЙ']]],
    ['a new preset', {...boards['preset-save']!, steps: [...boards['preset-save']!.steps, [/^Название набора$/, 'Мой набор']]},
      [[/^Название набора$/, /^Preset name$/, 'Мой набор']]],
    ['the credentials', {...boards.credentials!, steps: [api]}, [[/^Ключ API Linear/, /^Linear API key/, 'Example draft']]],
  ])('keeps what a person typed and asks the server nothing: %s', async (name, board, fields) => {
    const slot = await open(board);
    const value = (label: RegExp) => (screen.getByLabelText(label) as HTMLInputElement).value;
    const asked = slot.inspection.rpcCalls.length;
    for (const language of ['en', 'ru', 'en'] as const) {
      change(language);
      await settle(80);
      expect(fields.map(([ru, en]) => value(language === 'ru' ? ru : en))).toEqual(fields.map(([,, typed]) => typed));
    }
    if (name === 'a new task') expect(screen.getByRole('button', {name: 'Priority: High'})).toBeTruthy();
    expect(slot.inspection.rpcCalls).toHaveLength(asked);
    expect(words().filter(word => russian.test(word))).toEqual([]);
  });
  it('keeps the filter for tasks without an assignee, and the saved preset does not depend on it', async () => {
    const saved: unknown[] = [];
    for (const language of ['ru', 'en'] as const) {
      change(language);
      const slot = await open({...boards.list!, steps: [
        /^(Исполнитель|Assignee)$/, /^(Без исполнителя|Unassigned)$/, /^(Наборы|Presets)$/,
        /^(Сохранить текущий вид как…|Save current view as…)$/, [/^(Название набора|Preset name)$/, 'Example'], /^(Сохранить|Save)$/,
      ]});
      const tasks = () => screen.getAllByRole('button').map(button => /^(?:Открыть|Open) (DEMO-\d)/.exec(button.getAttribute('aria-label') ?? '')?.[1]).filter(Boolean);
      expect(tasks()).toEqual(['DEMO-2']);
      change(language === 'ru' ? 'en' : 'ru');
      expect(tasks()).toEqual(['DEMO-2']);
      saved.push(slot.inspection.rpcCalls.find(call => call.method === 'saveFilterPreset'));
      cleanup(); localStorage.clear();
      window.dispatchEvent(new StorageEvent('storage', {key: null, storageArea: localStorage}));
    }
    expect(saved[0]).toBeTruthy();
    expect(saved[1]).toEqual(saved[0]);
  });
});

it('shows and finds a label of the tracker named like a built-in property', async () => {
  await open({...boards.thread!, steps: [/^Фильтры, /, [/^Поиск по значениям фильтров$/, 'constr']]});
  expect(screen.getAllByRole('menuitemcheckbox').map(item => item.textContent)).toEqual(['constructor']);
});

it('gives the settings English names, because BB shows one name to everyone', () => {
  const definitions = readdirSync('.').filter(file => /-server\.ts$|^server\.ts$/.test(file)).map(file => readFileSync(file, 'utf8'))
    .flatMap(source => source.split('settings.define(').slice(1).map(rest => rest.slice(0, rest.indexOf('});'))));
  const labels = definitions.flatMap(text => [...text.matchAll(/label: ?'([^']+)'/g)].map(found => found[1]!));
  expect(labels).toContain('Project memory (oxi-memory)');
  expect(labels.length).toBeGreaterThan(8);
  expect(labels.filter(label => russian.test(label))).toEqual([]);
});

describe('English answers', () => {
  const answers = Object.entries(copy.en.answers) as [keyof typeof copy.en.answers, unknown][];
  const filled = (text: unknown, value: (index: number) => string): string =>
    typeof text === 'function' ? text(...Array.from({length: text.length}, (_, index) => value(index))) : text as string;
  it.each(answers)('has its own Russian text: %s', (key, text) => {
    const own = filled(copy.ru.answers[key], index => `value-${index}`), source = filled(text, index => `value-${index}`);
    expect(own).toMatch(russian);
    // No value of the message is lost.
    if (typeof text === 'function') for (let index = 0; index < text.length; index++) expect(own).toContain(`value-${index}`);
    expect(serverText(copy.ru, source)).toBe(own);
    expect(serverText(copy.en, source)).toBe(source);
  });
  // The page takes its own messages from the dictionary; the check below covers the three of the schema library.
  it('are written exactly like that where they come from', () => {
    const folder = (name: string) => readdirSync(name).filter(file => /\.tsx?$/.test(file) && !/\.test\.|^copy\.ts$/.test(file)).map(file => readFileSync(`${name}/${file}`, 'utf8'));
    const sources = [...folder('.'), ...folder('sources'), ...folder('github')].join('\n').replace(/\\(['"`])/g, '$1');
    const checks = ['fewStatuses', 'manyStatuses', 'longStatus'];
    const missing = answers.filter(([key, text]) => !checks.includes(key) && !sources.includes(`copy.en.answers.${key}`) && !new RegExp(
      filled(text, index => `\u0001${index}`).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\u0001\d/g, '(?:\\$\\{.*?\\}|\\S+)')).test(sources));
    expect(missing.map(([key]) => key)).toEqual([]);
  });
  it.each([
    [[], 'Нужен хотя бы один статус'], [Array.from({length: 51}, (_, index) => `Status ${index}`), 'Статусов должно быть не больше 50'],
    [['x'.repeat(81)], 'Название статуса должно быть не длиннее 80 знаков'], [['Todo', 'todo'], 'Статусы не должны повторяться'],
  ])('covers the check of the workflow statuses (%#)', (statusOrder, message) => {
    const result = projectBoardSettingsSchema.safeParse({projectId: 'proj_example', defaultView: 'list', enabledFilters: [], statusOrder});
    expect(serverText(copy.ru, result.error!.issues[0]!.message)).toBe(message);
  });
});
