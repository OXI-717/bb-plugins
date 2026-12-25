// A person allows access by reading a card, so both languages must say the same about the same things.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {CredentialForm} from './dist/test/app.js';
import {cardCopy, cardHeading, cardPayload} from './dist/test/card-copy.js';
import plugin from './dist/test/server.js';
import {context, open, scenarios, serve} from './test/cards.mjs';

const before = JSON.parse(readFileSync(new URL('./test/consent-ru.json', import.meta.url), 'utf8'));
const cyrillic = /\p{Script=Cyrillic}/u;
const {ru, en} = cardCopy;
const close = async ({h, work}) => { for (const card of h.inspection.pendingInteractions) h.behavior.cancelInteraction(card.id); await work; await h.lifecycle.dispose(); };
const languages = new Map();
const card = async name => {
  if (!languages.has(name)) {
    const opened = await open(plugin, scenarios[name]);
    const {formRequestId: _, en: english, ...russian} = opened.card.payload;
    languages.set(name, {title: opened.card.title, russian, english});
    await close(opened);
  }
  return languages.get(name);
};
const show = (payload, language) => {
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {language}});
  return renderToStaticMarkup(React.createElement(CredentialForm, {interaction: {payload}})).replace(/<style>.*?<\/style>/s, '');
};
const unescape = html => html.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&#x27;', "'").replaceAll('&amp;', '&');
// Names, commands and paths a person entered: the only Russian allowed on the English card.
const entered = ['Проект Ёж', 'Проект Два', 'Ноутбук Макс', 'Настройка demo-7', 'Доступ владельца', 'Сейф Ёж', 'Общий сейф', 'Сервер demo-7', 'Ключ demo-7', 'Ключ API', 'Проверить сервер demo-7', 'Настроить сервер demo-7',
  'Запись demo-7', 'Пароль root', 'Корень 2', 'Реестр 7', 'Реестр', 'готово 7', '/srv/б.env'].sort((a, b) => b.length - a.length);
const withoutEntered = text => entered.reduce((rest, value) => rest.replaceAll(value, ''), text);
// The same values, found in the order they stand in the text.
const inOrder = (text, values) => {
  let from = 0;
  return values.filter(value => { const at = text.indexOf(value, from); if (at < 0) return false; from = at + value.length; return true; });
};

test('the cards cover every text of the dictionary', async () => {
  assert.deepEqual(Object.keys(before), Object.keys(scenarios));
  assert.deepEqual(Object.keys(en), Object.keys(ru));
});

for (const [name, scenario] of Object.entries(scenarios)) {
  test('card: ' + name, async () => {
    const {title, russian, english} = await card(name);
    // Word for word what the person was asked before the second language existed.
    assert.deepEqual(russian, before[name].payload);
    assert(english, 'the English version is there');
    assert.deepEqual(Object.keys(english).sort(), ['hostLabel', 'label', 'projectName', 'purpose', 'secrets', 'threadName', 'title', 'vaultLabel']);

    // Nothing but what a person entered is Russian on the English card.
    assert.doesNotMatch(withoutEntered(JSON.stringify(english)), cyrillic);
    // The same number of lines, and in each the same values in the same order.
    const lines = {russian: russian.purpose.split('\n'), english: english.purpose.split('\n')};
    assert.equal(lines.english.length, lines.russian.length);
    const values = scenario.values ?? [];
    for (const purpose of [russian.purpose, english.purpose]) assert.deepEqual(inOrder(purpose, values), values, purpose);
    lines.russian.forEach((line, i) => {
      const used = [...new Set([...values, ...entered])].filter(value => line.includes(value));
      for (const value of used) assert.equal(lines.english[i].split(value).length, line.split(value).length, value + ' in: ' + lines.english[i]);
      // Numbers, IDs, permissions, commands and paths: every Latin word or number of the Russian line.
      for (const word of line.match(/[A-Za-z0-9_./:@~\\-]*[A-Za-z0-9_/]/g) ?? []) assert(lines.english[i].includes(word), word + ' in: ' + lines.english[i]);
    });
    // Machine-readable parts of the secrets are identical; places a person named are too.
    assert.deepEqual(english.secrets.map(x => [x.variable, x.reference]), russian.secrets.map(x => [x.variable, x.reference]));
    for (const key of ['title', 'label', 'vaultLabel', 'projectName', 'threadName', 'hostLabel'])
      for (const value of entered) assert.equal(english[key].includes(value), russian[key].includes(value), key + ': ' + value);
    russian.secrets.forEach((secret, i) => { for (const key of ['item', 'field']) if (entered.includes(secret[key]) || !cyrillic.test(secret[key])) assert.equal(english.secrets[i][key], secret[key]); });

    // The line BB draws above the window: the Russian words as before, then the English ones.
    const [action, ...rest] = before[name].title.split(/: (?=.*demo-7|example-operation|Проект Два$|Project One$|Example root)/u);
    assert(title.startsWith(action + ' / '), title);
    assert(title.endsWith(rest.length ? ': ' + rest.join(': ') : title.slice(-1)), title);
    assert(title.length <= 160);
    assert.doesNotMatch(withoutEntered(title.slice(action.length)), cyrillic);

    // What each reader sees in the window.
    const payload = {...russian, en: english};
    const seen = {russian: unescape(show(payload, 'ru-RU')), english: unescape(show(payload, 'en-US'))};
    assert(seen.russian.includes(russian.purpose) && seen.russian.includes(russian.title));
    assert(seen.english.includes(english.purpose) && seen.english.includes(english.title));
    assert.doesNotMatch(withoutEntered(seen.english), cyrillic);
    // A card opened by the older server: the Russian text in either language, and it still works.
    for (const language of ['ru-RU', 'en-US']) assert(unescape(show(russian, language)).includes(russian.purpose));
  });
}

test('the English version changes texts only, never the mode, the fields or an ID', () => {
  const data = {mode: 'store', category: 'LOGIN', fields: [{id: 'password'}], profile: 'default', projectId: 'p', threadId: 't', hostId: 'h', vaultId: 'v'};
  const texts = {title: 'T', purpose: 'P', label: 'L', vaultLabel: 'V', projectName: 'PN', threadName: 'TN', hostLabel: 'H', secrets: []};
  const forged = {...data, ...texts, en: {...texts, mode: 'approve', fields: [], category: 'PASSWORD', projectId: 'forged', hostId: 'forged', vaultId: 'forged', profile: 'forged', threadId: 'forged'}};
  assert.equal(show(forged, 'en-US'), show({...data, ...texts}, 'en-US'));
});

test('an answer to a two-language card does the same work as before', async () => {
  for (const [name, expected] of [['store password', 'store'], ['configured operation', 'execute'], ['one-time command', 'resolveKeys'], ['tidy', 'tidy']]) {
    const calls = [];
    const opened = await open(plugin, {...scenarios[name], callHost: ({method, input}) => {
      calls.push({method, input});
      return method === 'programAvailable' ? {available: true} : method === 'store' ? {itemId: 'example-item', verified: true} : method === 'resolveKeys' || method === 'resolve' ? {bindings: {}} : method === 'tidy' ? {results: []} : {completed: true};
    }});
    assert(calls.every(call => call.method === 'programAvailable'), 'nothing runs before the answer');
    opened.h.behavior.submitInteraction(opened.card.id, name === 'store password' ? {password: 'synthetic'} : {approved: true});
    await opened.work;
    assert(calls.some(call => call.method === expected), name);
    assert.doesNotMatch(JSON.stringify(calls), /"en":/, 'the texts never reach the machine');
    await opened.h.lifecycle.dispose();
  }
});

test('a card that fits only once still opens, in Russian', async () => {
  const step = {kind: 'note', vaultId: 'critical'.padEnd(26, 'a'), item: 'Реестр', text: 'ё'.repeat(18000)};
  const {card: large, ...rest} = await open(plugin, {...scenarios.tidy, open: h => h.behavior.runCli(['tidy', '--profile', 'default', '--plan', JSON.stringify([step])], context)});
  assert.equal(large.payload.en, undefined);
  assert(large.payload.purpose.includes('ё'.repeat(18000)));
  assert(unescape(show(large.payload, 'en-US')).includes(large.payload.purpose));
  await close(rest);
  const texts = size => copy => ({title: '', purpose: 'x'.repeat(size), label: '', vaultLabel: '', projectName: '', threadName: '', hostLabel: '', secrets: []});
  assert(cardPayload({}, texts(30_000)).en);
  assert.equal(cardPayload({}, texts(33_000)).en, undefined);
});

test('the line above the window keeps the whole action and shortens only the name', async () => {
  const long = 'Очень длинное название записи '.repeat(5) + 'конец';
  const heading = cardHeading(copy => copy.storePasswordHeading, long);
  assert(heading.length <= 160 && heading.length > 150, String(heading.length));
  assert(heading.startsWith('Сохранить пароль / Save password: Очень длинное'));
  assert(heading.endsWith('…'));
  assert(long.startsWith(heading.slice('Сохранить пароль / Save password: '.length, -1)));
  assert.equal(cardHeading(copy => copy.storePasswordHeading, 'Example'), 'Сохранить пароль / Save password: Example');
  // The exact limit fits whole; an emoji is never cut in half.
  const room = 160 - 'Сохранить пароль / Save password: '.length;
  assert.equal(cardHeading(copy => copy.storePasswordHeading, 'x'.repeat(room)).at(-1), 'x');
  assert.equal(cardHeading(copy => copy.storePasswordHeading, 'x'.repeat(room + 1)).length, 160);
  assert.match(cardHeading(copy => copy.storePasswordHeading, 'x'.repeat(room - 2) + '😀😀'), /x…$/);

  // The longest name the tool accepts opens a card, and the window shows it in full.
  const title = 'Я'.repeat(160);
  const opened = await open(plugin, {routes: scenarios['store password'].routes, open: h => h.behavior.callAgentTool('oxi_op_store', {title}, context)});
  assert.equal(opened.card.title.length, 160);
  for (const language of ['ru-RU', 'en-US']) assert(show(opened.card.payload, language).includes(title));
  await close(opened);
});

test('status still names the project, the session and the machine, in Russian as before', async () => {
  const [route] = scenarios['store password'].routes;
  const places = async (setup, ctx) => {
    const h = serve(plugin, setup);
    const {exitCode, stdout} = await h.behavior.runCli(['status'], ctx);
    await h.lifecycle.dispose();
    assert.equal(exitCode, 0);
    // The three names stand between these two fields; the whole answer is compared, not only the names.
    const answer = JSON.parse(stdout), order = Object.keys(answer);
    assert.deepEqual([order[0], answer.profile, answer.vaultId], ['configured', 'default', route.vaultId]);
    return Object.fromEntries(order.slice(1, order.indexOf('profile')).map(name => [name, answer[name]]));
  };
  const nameless = {...route, label: undefined, vaultLabel: undefined};
  assert.deepEqual(await places({routes: [route]}, context), {projectName: 'Проект Ёж', threadName: 'Настройка demo-7', hostLabel: 'Ноутбук Макс'});
  assert.deepEqual(await places({routes: [nameless], unnamed: true}, context), {projectName: 'Название проекта недоступно', threadName: 'Сессия без названия', hostLabel: 'Название машины недоступно'});
  assert.deepEqual(await places({routes: [nameless], unavailable: true}, context), {projectName: 'Название проекта недоступно', threadName: 'Название сессии недоступно', hostLabel: 'Название машины недоступно'});
  assert.deepEqual(await places({routes: [route]}, {projectId: context.projectId}), {});
});
