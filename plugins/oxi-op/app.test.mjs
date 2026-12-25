import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {afterEach, test} from 'node:test';
import {JSDOM} from 'jsdom';
import React from 'react';

const dom = new JSDOM('<!doctype html><body></body>', {url: 'http://localhost/', pretendToBeVisual: true});
let browserLanguage = 'en-US';
Object.defineProperty(dom.window.navigator, 'language', {get: () => browserLanguage});
for (const name of ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'Node', 'MutationObserver'])
  Object.defineProperty(globalThis, name, {configurable: true, writable: true, value: name === 'window' ? dom.window : dom.window[name]});
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const {act, cleanup, fireEvent, render, waitFor} = await import('@testing-library/react');
const {CredentialForm} = await import('./dist/test/app.js');
const {copy} = await import('./dist/test/copy.js');

const cyrillic = /\p{Script=Cyrillic}/u;
const base = {
  title: 'Example server', projectId: 'example-project', projectName: 'Example workspace', threadId: 'example-thread', threadName: 'Example session',
  label: 'Example access', profile: 'routine', hostId: 'example-host', hostLabel: 'Example machine', vaultId: 'example-vault', vaultLabel: 'Example vault',
  purpose: 'Configure the example server', secrets: [{variable: 'EXAMPLE_PASSWORD', item: 'Example item', field: 'password', reference: 'op://example/example/password'}],
};
const payloads = {
  approve: {...base, mode: 'approve'},
  store: {...base, mode: 'store'},
  fields: {...base, mode: 'store', category: 'API_CREDENTIAL', fields: [{id: 'credential'}, {id: 'notesPlain', section: 'Recovery'}]},
};
const open = (payload, submit = async () => {}, cancel = () => {}) => render(React.createElement(CredentialForm, {interaction: {id: 'example', threadId: 'example-thread', payload}, submit, cancel}));
const shown = view => ({lang: view.container.querySelector('form').lang,
  pressed: ['RU', 'EN'].filter(name => view.getByRole('button', {name}).getAttribute('aria-pressed') === 'true')});
const russian = {lang: 'ru', pressed: ['RU']}, english = {lang: 'en', pressed: ['EN']};
afterEach(() => { cleanup(); localStorage.clear(); browserLanguage = 'en-US'; globalThis.localStorage = dom.window.localStorage; delete globalThis.oxiUnsavedUiLanguage; });

test('the window follows the browser language and saves nothing by itself', () => {
  for (const [language, expected] of [['ru-RU', russian], ['en-US', english], ['de-DE', english]]) {
    browserLanguage = language;
    assert.deepEqual(shown(open(payloads.approve)), expected, language);
    assert.equal(localStorage.length, 0);
    cleanup();
  }
});

test('a choice made here or in another OXI plugin wins over the browser', () => {
  const view = open(payloads.approve);
  fireEvent.click(view.getByRole('button', {name: 'RU'}));
  assert.deepEqual(shown(view), russian);
  assert.equal(localStorage.getItem('oxi-ui-language'), 'ru');
  cleanup();
  assert.deepEqual(shown(open(payloads.approve)), russian);
  cleanup();
  browserLanguage = 'ru-RU';
  localStorage.clear();
  localStorage.setItem('vpn-guard-language', 'en');
  assert.deepEqual(shown(open(payloads.approve)), english);
});

test('an open window follows a choice made in another plugin and keeps typed values', () => {
  const view = open(payloads.store);
  fireEvent.change(view.container.querySelector('input'), {target: {value: 'synthetic'}});
  localStorage.setItem('oxi-ui-language', 'ru');
  act(() => { dom.window.dispatchEvent(new dom.window.Event('oxi-ui-language')); });
  assert.deepEqual(shown(view), russian);
  assert.equal(view.container.querySelector('input').value, 'synthetic');
});

test('the window opens and switches without browser storage', () => {
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, get() { throw new Error('denied'); }});
  try {
    const view = open(payloads.approve);
    assert.deepEqual(shown(view), english);
    fireEvent.click(view.getByRole('button', {name: 'RU'}));
    assert.deepEqual(shown(view), russian);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {configurable: true, writable: true, value: dom.window.localStorage});
  }
});

test('switching the language neither answers the request nor loses typed values', async () => {
  const sent = [];
  let cancelled = 0;
  const view = open(payloads.fields, async value => { sent.push(value); }, () => { cancelled++; });
  const inputs = view.container.querySelectorAll('input, textarea');
  fireEvent.change(inputs[0], {target: {value: 'synthetic-one'}});
  fireEvent.change(inputs[1], {target: {value: 'synthetic-two'}});
  fireEvent.click(view.getByRole('button', {name: 'RU'}));
  assert.deepEqual([sent.length, cancelled], [0, 0]);
  fireEvent.click(view.getByRole('button', {name: 'Сохранить и проверить'}));
  await waitFor(() => assert.equal(sent.length, 1));
  assert.deepEqual(sent[0].values, ['synthetic-one', 'synthetic-two']);
  await waitFor(() => assert.equal(view.getByRole('button', {name: 'Отмена'}).disabled, false));
});

test('an English window has no Cyrillic except what a person entered', async () => {
  const check = (view, state) => assert.doesNotMatch(view.container.innerHTML, cyrillic, state);
  for (const [mode, payload] of Object.entries(payloads)) {
    let fail;
    const view = open(payload, () => new Promise((_, reject) => { fail = reject; }));
    check(view, mode);
    for (const input of view.container.querySelectorAll('input, textarea')) fireEvent.change(input, {target: {value: 'synthetic'}});
    fireEvent.submit(view.container.querySelector('form'));
    await view.findByRole('button', {name: copy.en.sending});
    check(view, mode + ' while sending');
    fail(new Error('synthetic'));
    await view.findByRole('alert');
    check(view, mode + ' after a failure');
    cleanup();
  }
  const named = open({...payloads.approve, threadName: 'Настройка сервера'});
  assert.deepEqual(named.container.innerHTML.match(/\p{Script=Cyrillic}[\p{Script=Cyrillic} ]*/gu), ['Настройка сервера']);
});

test('every window text lives in the dictionary, which has both languages', () => {
  assert.doesNotMatch(readFileSync(new URL('./app.tsx', import.meta.url), 'utf8'), cyrillic);
  for (const [key, text] of Object.entries(copy.en)) assert.doesNotMatch(text, cyrillic, key);
  for (const [key, text] of Object.entries(copy.ru)) assert.match(text, cyrillic, key);
});
