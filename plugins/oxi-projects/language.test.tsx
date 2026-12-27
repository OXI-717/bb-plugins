// @vitest-environment jsdom
import React from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
const {host, rpc} = vi.hoisted(() => {
  const host = {scene: {}, answer: null, composed: [], opened: false} as {scene: any; answer: any; composed: [string, string][]; opened: boolean};
  return {host, rpc: {call: vi.fn(async (method: string, input: unknown) => host.answer(host.scene, method, input))}};
});
vi.mock('@get-bb/plugin-sdk/app', () => ({
  useRpc: () => rpc, useRealtime: () => {}, useSettings: () => ({values: {threadMachineMarks: JSON.stringify({enabled: true, hosts: {host_a: {kind: 'local'}}})}}),
  useBbContext: () => ({threadId: 'thr_example', projectId: 'proj_example'}), useBbNavigate: () => ({toThread() {}, toPluginPanel() {}}), experimental_useAppPanel: () => ({}),
  experimental_useSidebarThreads: () => ({threads: [{id: 'thr_known', host: {id: 'host_a', name: 'Example laptop'}}]}),
  UrlLink: (props: any) => <a href={props.href}>{props.children}</a>, Markdown: (props: any) => <div>{props.content}</div>, experimental_Diff: () => null,
  experimental_NewThreadComposer: (props: any) => { host.composed.push([props.draftKey, props.initialPrompt]); return <div>Composer</div>; },
}));
vi.mock('sonner', () => ({toast: {error() {}}}));
import {copy} from './copy';
import {answer, draft, foreignTexts, now} from './preview/language-fixture';
import {scenes, type Shown} from './preview/language-scenes';
import {findingText, serverText} from './server-text';
import {UI_LANGUAGE_KEY, saveUiLanguage} from './ui-language';

const russian = /[А-Яа-яЁё]/;
const browser = (language: string) => Object.defineProperty(navigator, 'language', {configurable: true, value: language});
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(done => setTimeout(done, 0)); }); };
async function draw({scene, element, press}: Shown) {
  host.scene = scene;
  const page = render(element);
  await settle();
  for (const label of press) {
    fireEvent.click(screen.getAllByRole('button').find(button => label.test(button.textContent ?? ''))!);
    await settle();
  }
  return page;
}
/** What a person reads or hears, without the words the autopilot source wrote itself. */
const words = (root: Element) => [...root.querySelectorAll('*')].flatMap(element => [
  element.getAttribute('aria-label'), element.getAttribute('title'), element.getAttribute('placeholder'),
  ...[...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent),
]).filter((text): text is string => !!text).map(text => foreignTexts.reduce((rest, foreign) => rest.replace(foreign, '').replace(foreign.replace(/^неизвестно: /, ''), ''), text));

beforeEach(() => { vi.useFakeTimers({toFake: ['Date'], now}); host.answer = answer; host.composed = []; });
afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); delete (globalThis as {oxiUnsavedUiLanguage?: string}).oxiUnsavedUiLanguage; browser('ru-RU'); vi.restoreAllMocks(); });

describe('an English page', () => {
  it.each(Object.entries(scenes))('has no Russian texts: %s', async (_, shown) => {
    browser('de-DE');
    const {container} = await draw(shown);
    expect(container.textContent).not.toBe('');
    expect(words(container).filter(text => russian.test(text))).toEqual([]);
  });
});

describe('the choice of the language', () => {
  const tab = (name: string) => screen.getByRole('button', {name, exact: true} as never);
  it('applies at once from the page, from another plugin and from another tab, and is remembered', async () => {
    const {unmount} = await draw({...scenes.prs!, press: []});
    fireEvent.click(tab('EN'));
    expect(tab('Tasks')).toBeTruthy();
    expect(tab('EN').getAttribute('aria-pressed')).toBe('true');
    act(() => saveUiLanguage('ru'));
    expect(tab('Задачи')).toBeTruthy();
    localStorage.setItem(UI_LANGUAGE_KEY, 'en');
    act(() => { window.dispatchEvent(new StorageEvent('storage', {key: UI_LANGUAGE_KEY})); });
    expect(tab('Tasks')).toBeTruthy();
    unmount();
    await draw({...scenes.prs!, press: []});
    expect(tab('Tasks')).toBeTruthy();
  });
  it('works until the page is closed when the browser refuses to store the choice', async () => {
    await draw({...scenes.prs!, press: []});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    fireEvent.click(tab('EN'));
    expect(tab('Tasks')).toBeTruthy();
  });
  it.each([
    ['memory-conflict', 'Настройки или каталог изменились. Обнови список и повтори выбор.', 'The settings or the catalog changed. Refresh the list and choose again.'],
    ['machines-saved', 'Значки сохранены.', 'The icons are saved.'],
    ['refresh-failed', 'GitHub CLI: запрос не выполнен (код 4). Обновите данные; если ошибка повторится, нужна диагностика GitHub CLI. Этап: запрос API.',
      'GitHub CLI: the request failed (code 4). Refresh the data; if the error repeats, the GitHub CLI needs diagnostics. Stage: API request.'],
    ['autopilot-plan-saved', 'Сохранено; статус обновляется', 'Saved; the status is being refreshed'],
    ['autopilot-failures', 'Есть ошибки', 'There are errors'],
  ])('translates what is already on the screen: %s', async (scene, before, after) => {
    const {container} = await draw(scenes[scene]!);
    expect(container.textContent).toContain(before);
    act(() => saveUiLanguage('en'));
    expect(container.textContent).toContain(after);
    expect(container.textContent).not.toContain(before);
  });
  it('keeps the request to an agent, its draft and the names a person typed', async () => {
    const {container} = await draw(scenes['work-draft']!);
    const before = host.composed.at(-1);
    act(() => saveUiLanguage('en'));
    expect(container.textContent).toContain('Start the task');
    expect(host.composed.at(-1)).toEqual(before);
    expect(before).toEqual(['work/draft-1', draft.prompt]);
    cleanup();
    act(() => saveUiLanguage('ru'));
    await draw({...scenes['connections-edit']!});
    fireEvent.change(screen.getByLabelText('Название проекта'), {target: {value: 'Мой проект'}});
    act(() => saveUiLanguage('en'));
    expect((screen.getByLabelText('Project name') as HTMLInputElement).value).toBe('Мой проект');
  });
  it('copies the same Russian context of a problem in both languages', async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async (text: string) => { copied.push(text); }}});
    await draw(scenes['autopilot-signals']!);
    fireEvent.click(screen.getAllByRole('button', {name: 'Скопировать'})[0]!);
    await settle();
    act(() => saveUiLanguage('en'));
    expect(screen.getByText('The context is copied')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', {name: 'Copy'})[0]!);
    await settle();
    expect(copied[0]).toContain('> Наблюдение:\n> Паузы движков на example-laptop: timeout');
    expect(copied[1]).toBe(copied[0]);
  });
});

describe('answers of the server', () => {
  const filled = (text: unknown): string => typeof text === 'function' ? text(...Array.from({length: text.length}, (_, i) => `value-${i}`)) : text as string;
  const keys = (section: 'server' | 'messages' | 'findings') => Object.keys(copy.ru[section]).map(key => [section, key] as const);
  it.each([...keys('server'), ...keys('messages'), ...keys('findings')])('has its own English text: %s.%s', (section, key) => {
    const text = (language: 'ru' | 'en') => filled((copy[language][section] as Record<string, unknown>)[key]);
    const translate = section === 'findings' ? findingText : serverText;
    expect(text('en')).not.toMatch(russian);
    expect(translate(copy.en, `Error: ${text('ru')}`)).toBe(`Error: ${text('en')}`);
    expect(translate(copy.ru, text('ru'))).toBe(text('ru'));
  });
  it('translates several sentences and keeps foreign details', () => {
    expect(serverText(copy.en, 'org/site: Аккаунт example: нет сохранённого токена · Привет, это чужой текст · HTTP 500'))
      .toBe('org/site: Account example: no saved token · Привет, это чужой текст · HTTP 500');
  });
});
