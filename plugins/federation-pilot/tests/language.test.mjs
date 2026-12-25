import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createElement as h, act} from 'react';
import {createRoot} from 'react-dom/client';
import {renderSlot} from '@get-bb/plugin-sdk/testing/app';
import {copy, translateServerText} from '../copy.ts';
import {UI_LANGUAGE_KEY, readUiLanguage, saveUiLanguage} from '../ui-language.ts';
import {SendApprovalCard, StopApprovalCard} from '../approval-card.mjs';
import {FederationCardRows, FederationInfoRows} from '../attachment-card.mjs';
import {mountRemoteMachines, remoteMachineName, remotePermission} from '../machine-presentation.mjs';
import {createFederation} from '../federation-core.mjs';
import {createEnv, CONFIG, PRIMARY_BOOTSTRAP, REMOTE_BOOTSTRAP, R} from './fake-env.mjs';

const CYRILLIC = /[\u0400-\u04FF]/;
const ENGLISH_WORD = /[A-Za-z]{2,}/g;
const ALLOWED_LATIN = new Set(['BB', 'JSON', 'SSH', 'HTTP', 'PNG', 'JPEG', 'GIF', 'WebP', 'MIME']);
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function unexpectedEnglish(text, allowed = []) {
  const skip = new Set([...ALLOWED_LATIN, ...allowed]);
  let cleaned = text
    .replace(/\b(?:thr|proj|host|env)_[a-z0-9]+\b/g, ' ')
    .replace(/\bfederation_[a-z_]+\b/g, ' ')
    .replace(/\/api\/v1\/[a-z0-9/_-]+/gi, ' ');
  for (const token of allowed) cleaned = cleaned.replaceAll(token, ' ');
  return (cleaned.match(ENGLISH_WORD) ?? []).filter(word => !skip.has(word));
}

function visibleText(root) {
  // Join text nodes with spaces: neighbouring paragraphs must not read as one word.
  const texts = [], walker = root.ownerDocument.createTreeWalker(root, 4 /* text nodes */);
  while (walker.nextNode()) texts.push(walker.currentNode.nodeValue);
  return [
    ...texts,
    ...[...root.querySelectorAll('[aria-label],[title],[placeholder]')].flatMap(node =>
      ['aria-label', 'title', 'placeholder'].map(attr => node.getAttribute(attr) ?? '')
    ),
  ].join(' ');
}

function setupDom(browserLanguage = 'en-US', html = '<div id="root"></div>', url = 'http://localhost/') {
  const dom = new JSDOM(html, {url});
  let lang = browserLanguage;
  Object.defineProperty(dom.window.navigator, 'language', {configurable: true, get: () => lang});
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    fetch: Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
  };
  const setGlobal = (name, value) => Object.defineProperty(globalThis, name, {configurable: true, writable: true, value});
  setGlobal('window', dom.window);
  setGlobal('document', dom.window.document);
  setGlobal('localStorage', dom.window.localStorage);
  setGlobal('navigator', dom.window.navigator);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  delete globalThis.oxiUnsavedUiLanguage;
  return {
    dom,
    win: dom.window,
    setBrowserLanguage(next) { lang = next; },
    cleanup() {
      dom.window.localStorage.clear();
      delete globalThis.oxiUnsavedUiLanguage;
      for (const [name, desc] of Object.entries(saved)) {
        if (desc) Object.defineProperty(globalThis, name, desc);
        else delete globalThis[name];
      }
      dom.window.close();
    },
  };
}

function flattenDictionary(node, prefix = '') {
  const entries = [];
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object') entries.push(...flattenDictionary(value, path));
    else entries.push([path, value]);
  }
  return entries;
}

function sample(value) {
  if (typeof value === 'string') return value;
  const args = Array.from({length: value.length}, (_, index) => `sample-${index}`);
  return value(...args);
}

test('dictionary keys match in RU and EN, EN has no Cyrillic, RU has no forgotten English phrases', () => {
  const enEntries = flattenDictionary(copy.en);
  const ruEntries = flattenDictionary(copy.ru);
  assert.deepEqual(ruEntries.map(([k]) => k), enEntries.map(([k]) => k));
  const placeholders = ['sample-0', 'sample-1', 'sample-2'];
  for (let i = 0; i < enEntries.length; i++) {
    const [path, enVal] = enEntries[i];
    const [, ruVal] = ruEntries[i];
    assert.equal(typeof ruVal, typeof enVal, path);
    if (typeof enVal === 'function') assert.equal(ruVal.length, enVal.length, path);
    const enText = sample(enVal);
    const ruText = sample(ruVal);
    assert.doesNotMatch(enText, CYRILLIC, `EN must not contain Cyrillic: ${path}`);
    assert.match(ruText, CYRILLIC, `RU must contain Cyrillic: ${path}`);
    assert.deepEqual(unexpectedEnglish(ruText, placeholders), [], `RU has forgotten English in ${path}: ${ruText}`);
  }
  for (const [key, enVal] of Object.entries(copy.en.serverErrors)) {
    const enText = key === 'remoteImageHttp' ? enVal('502') : sample(enVal);
    const ruText = key === 'remoteImageHttp' ? copy.ru.serverErrors[key]('502') : sample(copy.ru.serverErrors[key]);
    assert.equal(translateServerText(copy.en, enText), enText, key);
    assert.equal(translateServerText(copy.ru, enText), ruText, key);
  }
  assert.equal(translateServerText(copy.ru, copy.en.attachments.cannotOpen), copy.ru.attachments.cannotOpen);
  assert.equal(translateServerText(copy.ru, 'Custom upstream detail'), 'Custom upstream detail');
});

test('language follows saved choice first, then browser language, and persists', () => {
  const env = setupDom('ru-RU');
  try {
    assert.equal(readUiLanguage(), 'ru');
    assert.equal(env.win.localStorage.length, 0);
    env.setBrowserLanguage('de-DE');
    assert.equal(readUiLanguage(), 'en');
    env.setBrowserLanguage('en-US');
    assert.equal(readUiLanguage(), 'en');

    saveUiLanguage('ru');
    assert.equal(env.win.localStorage.getItem(UI_LANGUAGE_KEY), 'ru');
    assert.equal(readUiLanguage(), 'ru');

    // Legacy VPN Guard key is respected when the shared key is absent.
    env.win.localStorage.clear();
    env.win.localStorage.setItem('vpn-guard-language', 'ru');
    assert.equal(readUiLanguage(), 'ru');

    // Fallback when storage refuses writes.
    env.win.localStorage.clear();
    const originalSetItem = env.win.Storage.prototype.setItem;
    env.win.Storage.prototype.setItem = () => { throw new Error('denied'); };
    try {
      saveUiLanguage('ru');
      assert.equal(readUiLanguage(), 'ru');
    } finally {
      env.win.Storage.prototype.setItem = originalSetItem;
    }
  } finally {
    env.cleanup();
  }
});

test('approval cards render clean EN and RU and update immediately on language switch', async () => {
  const env = setupDom('en-US');
  const root = createRoot(document.querySelector('#root'));
  const target = {serverId: 'example-peer', projectId: 'proj_example', threadId: 'thr_example'};
  const fixtures = ['example-peer'];
  try {
    for (const [Component, mode] of [[StopApprovalCard, 'stop'], [SendApprovalCard, 'send']]) {
      let failSubmit = true;
      const props = {
        interaction: {payload: target},
        submit: async () => { if (failSubmit) throw new Error('boom'); },
        cancel: async () => {},
      };
      await act(async () => { root.render(h(Component, props)); });
      const enText = visibleText(document.body);
      assert.doesNotMatch(enText, CYRILLIC, `${mode} EN`);
      assert.match(enText, mode === 'stop' ? /Approve stop/ : /Approve send/);
      // Trigger failure alert so we verify live translation of an error already on screen.
      await act(async () => {
        [...document.querySelectorAll('button')].find(b => b.textContent.includes('Approve')).click();
        await flush();
      });
      assert.match(document.querySelector('[role=alert]').textContent, /BB could not submit/);

      await act(async () => { saveUiLanguage('ru'); await flush(); });
      const ruText = visibleText(document.body);
      assert.match(ruText, CYRILLIC, `${mode} RU`);
      assert.deepEqual(unexpectedEnglish(ruText, fixtures), [], `${mode} RU: ${ruText}`);
      assert.match(document.querySelector('[role=alert]').textContent, /BB не смог отправить/);

      // Unverified payload branch in both languages.
      await act(async () => { root.render(h(Component, {...props, interaction: {payload: {}}})); });
      assert.deepEqual(unexpectedEnglish(visibleText(document.body), fixtures), [], `${mode} unverified RU`);
      await act(async () => { saveUiLanguage('en'); await flush(); });
      assert.doesNotMatch(visibleText(document.body), CYRILLIC, `${mode} unverified EN`);
    }
  } finally {
    await act(async () => { root.unmount(); });
    env.cleanup();
  }
});

test('attachment card, info rows, picker and server errors work in RU and EN and keep saved choice', async () => {
  const env = setupDom('en-US');
  const row = {serverId: 'demo', projectId: 'proj_remote', threadId: 'thr_remote', title: 'Synthetic', status: 'idle'};
  let candidateError = null;
  let detachError = null;
  globalThis.fetch = async url => {
    if (url.includes('/candidates')) {
      if (candidateError) return {ok: false, status: 503, json: async () => ({error: candidateError})};
      return {
        ok: true,
        json: async () => url.includes('serverId=')
          ? {servers: [], threads: [row, {...row, threadId: 'thr_active', title: 'Synthetic', status: 'active'}], nextOffset: 25, limitReached: true}
          : {servers: [{serverId: 'demo', projectId: 'proj_remote', label: 'Demo'}], threads: [], nextOffset: null},
      };
    }
    if (url.includes('/detach')) {
      if (detachError) return {ok: false, status: 403, json: async () => ({error: detachError})};
      return {ok: true, json: async () => ({detached: false})};
    }
    return {
      ok: true,
      json: async () => ({
        bindings: [
          {...row, threadId: 'thr_attached', capability: 'supported', status: 'completed'},
          {...row, threadId: 'thr_degraded', capability: 'watch-unsupported', status: 'unavailable', error: 'federation_read_unavailable'},
        ],
        eligible: true,
      }),
    };
  };
  const fixtures = ['demo', 'Demo', 'Synthetic'];
  let slot;
  try {
    for (const component of [FederationCardRows, FederationInfoRows]) {
      slot = renderSlot({component}, {threadId: 'thr_owner', projectId: 'proj_owner'});
      await act(async () => { await new Promise(r => setTimeout(r, 30)); await flush(); });
      await act(async () => { document.querySelector('.federation-toggle').click(); });
      await act(async () => { await new Promise(r => setTimeout(r, 220)); await flush(); });

      // English check: no Cyrillic.
      const enWords = visibleText(document.body);
      assert.doesNotMatch(enWords, CYRILLIC);
      assert.match(enWords, /Remote threads/);
      assert.match(enWords, /demo · Synthetic · completed · watching/);
      assert.match(enWords, /demo · Synthetic · unavailable · not watching · federation_read_unavailable/);

      // Trigger detach failure ("Binding was already removed") while EN is active.
      await act(async () => { document.querySelector('.federation-detach').click(); await flush(); });
      assert.match(document.querySelector('[role=alert]').textContent, /Binding was already removed/);

      // Switch to Russian live: everything including the visible error updates immediately.
      await act(async () => { saveUiLanguage('ru'); await flush(); });
      const ruWords = visibleText(document.body);
      assert.match(ruWords, /Удалённые треды/);
      assert.match(ruWords, /Закрыть/);
      assert.match(ruWords, /demo · Synthetic · завершён · отслеживается/);
      assert.match(ruWords, /demo · Synthetic · недоступен · не отслеживается · federation_read_unavailable/);
      assert.match(document.querySelector('[role=alert]').textContent, /Привязка уже удалена/);
      assert.deepEqual(unexpectedEnglish(ruWords, fixtures), [], `RU has forgotten English: ${ruWords}`);

      // Unmount and remount: saved Russian choice persists.
      slot.unmount();
      slot = renderSlot({component}, {threadId: 'thr_owner', projectId: 'proj_owner'});
      await act(async () => { await new Promise(r => setTimeout(r, 30)); await flush(); });
      assert.match(document.body.textContent, /Удалённые треды.*\+ Привязать/);

      // Cross-tab storage event switches back to English immediately.
      env.win.localStorage.setItem(UI_LANGUAGE_KEY, 'en');
      await act(async () => {
        env.win.dispatchEvent(new env.win.StorageEvent('storage', {key: UI_LANGUAGE_KEY}));
        await flush();
      });
      assert.match(document.body.textContent, /Remote threads.*\+ Attach/);
      assert.doesNotMatch(visibleText(document.body), CYRILLIC);

      slot.unmount();
      slot = null;
    }

    // Server error translation on unavailable attachment row.
    saveUiLanguage('ru');
    globalThis.fetch = async () => ({ok: false, status: 503, json: async () => ({error: 'Candidates unavailable'})});
    slot = renderSlot({component: FederationInfoRows}, {threadId: 'thr_owner', projectId: 'proj_owner'});
    await act(async () => { await new Promise(r => setTimeout(r, 30)); await flush(); });
    const unavailableRu = visibleText(document.body);
    assert.match(unavailableRu, /Удалённые треды.*Недоступно: Не удалось загрузить список тредов/);
    assert.deepEqual(unexpectedEnglish(unavailableRu), []);
    slot.unmount();
    slot = null;
  } finally {
    slot?.unmount();
    env.cleanup();
  }
});

test('remote machines panel and host naming render clean EN and RU and react to language switch', async () => {
  const html = '<head></head><body><section><h2>Machines</h2><div data-machine-row><a href="/settings/machines/host_local">Local</a></div><div data-machine-row><a href="/settings/machines/host_alpha">Worker</a></div></section></body>';
  const env = setupDom('en-US', html, 'http://primary.invalid/settings/machines');
  const machines = [
    {serverId: 'alpha', label: 'Alpha', state: 'open', host: {id: 'host_alpha', name: 'Worker', maxPermissionMode: 'full'}},
  ];
  const fixtures = ['alpha', 'Alpha', 'Worker'];
  const view = mountRemoteMachines(env.win, () => machines);
  try {
    await flush();
    const panel = env.win.document.querySelector('section[data-federation-machines]');
    assert.ok(panel);
    assert.doesNotMatch(visibleText(panel), CYRILLIC);
    assert.match(panel.textContent, /Machines on remote BB servers/);
    assert.match(panel.textContent, /Remote bridge: open · Permissions on remote server: Full Access/);
    assert.equal(remoteMachineName({name: 'Worker'}, {label: 'Alpha', serverId: 'alpha'}, 'en'), '🌐 Worker · Remote BB: Alpha (alpha)');
    assert.equal(remoteMachineName({name: 'Worker'}, {label: 'Alpha', serverId: 'alpha'}, 'ru'), '🌐 Worker · Удалённый BB: Alpha (alpha)');
    assert.equal(remotePermission('auto', 'ru'), 'Подтверждать за меня');
    assert.equal(remotePermission('accept-edits', 'ru'), 'Принимать правки');
    assert.equal(remotePermission('other', 'ru'), 'Неизвестно');

    saveUiLanguage('ru');
    await flush();
    const ruText = visibleText(panel);
    assert.match(ruText, /Машины на удалённых серверах BB/);
    assert.match(ruText, /Удалённый BB: Alpha \(alpha\)/);
    assert.match(ruText, /Удалённый мост: подключён · Права на удалённом сервере: Полный доступ/);
    assert.equal(panel.getAttribute('aria-label'), 'Машины на удалённых серверах BB');
    assert.deepEqual(unexpectedEnglish(ruText, fixtures), [], `Machines panel RU: ${ruText}`);

    env.win.localStorage.setItem(UI_LANGUAGE_KEY, 'en');
    env.win.dispatchEvent(new env.win.StorageEvent('storage', {key: UI_LANGUAGE_KEY}));
    await flush();
    assert.doesNotMatch(visibleText(panel), CYRILLIC);
    assert.match(panel.textContent, /Machines on remote BB servers/);
  } finally {
    view.dispose();
    env.cleanup();
  }
});

test('federation-core translates UI-facing errors, row status and host names while keeping codes and logs untranslated', async () => {
  const e = createEnv({
    primary: {'GET /api/v1/sidebar-bootstrap': PRIMARY_BOOTSTRAP, 'GET /api/v1/hosts': []},
    remote: {
      'GET /api/v1/sidebar-bootstrap': REMOTE_BOOTSTRAP,
      'GET /api/v1/hosts': [{id: 'host_remote01', name: 'Worker'}],
      'GET /api/v1/threads/thr_remote01': R({error: {code: 'federation_unavailable', message: 'Bridge machine offline'}}, 503),
    },
  });
  const storage = new Map();
  e.win.localStorage = {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: k => storage.delete(k),
  };
  e.win.navigator = {language: 'en-US'};

  const rows = new Map();
  const logs = [];
  const fed = createFederation({
    win: e.win,
    config: CONFIG,
    pluginId: 'federation-pilot',
    setRowStatus: (id, status) => (status === null ? rows.delete(id) : rows.set(id, status)),
    log: (kind, data) => logs.push({kind, ...data}),
  });
  try {
    await e.win.fetch('/api/v1/sidebar-bootstrap');
    const [enHost] = await (await e.win.fetch('/api/v1/hosts')).json();
    assert.equal(enHost.name, '🌐 Worker · Remote BB: Remote Alpha (default)');
    assert.equal(rows.get('thr_remote01').label, 'Remote Alpha: connecting');

    const ws = new e.win.WebSocket('ws://primary.invalid/ws');
    const frames = [];
    ws.addEventListener('message', event => frames.push(JSON.parse(event.data)));

    // Switch to Russian: row status updates immediately and host refresh event fires.
    storage.set(UI_LANGUAGE_KEY, 'ru');
    e.win.dispatchEvent(new e.win.Event(UI_LANGUAGE_KEY));
    assert.equal(rows.get('thr_remote01').label, 'Remote Alpha: подключается');
    assert.ok(frames.some(m => m.entity === 'host' && m.id === 'host_remote01'));

    // Other tabs write to storage all the time. Only a new language may refetch remote machines.
    const settled = frames.length;
    e.win.dispatchEvent(new e.win.Event('storage'));
    e.win.dispatchEvent(new e.win.Event(UI_LANGUAGE_KEY));
    assert.equal(frames.length, settled, 'the same language asks BB for nothing');

    const [ruHost] = await (await e.win.fetch('/api/v1/hosts')).json();
    assert.equal(ruHost.name, '🌐 Worker · Удалённый BB: Remote Alpha (default)');

    // Client-side transport error: localized for UI, English in log, code unchanged.
    const refused = await (await e.win.fetch('/api/v1/threads/thr_remote01/send', {method: 'POST', body: '{}'})).json();
    assert.equal(refused.error.code, 'federation_read_only');
    assert.equal(refused.error.message, copy.ru.transportErrors.readOnly);
    assert.deepEqual(unexpectedEnglish(refused.error.message), []);
    const logEntry = logs.findLast(entry => entry.kind === 'fetch-refused');
    assert.equal(logEntry.message, copy.en.transportErrors.readOnly);

    // Server error JSON response translated on RU while preserving error code.
    const upstreamErr = await (await e.win.fetch('/api/v1/threads/thr_remote01')).json();
    assert.equal(upstreamErr.error.code, 'federation_unavailable');
    assert.equal(upstreamErr.error.message, 'Машина-мост не в сети');
    assert.deepEqual(unexpectedEnglish(upstreamErr.error.message), []);

    // Switch back to EN: server error returns original English text.
    storage.set(UI_LANGUAGE_KEY, 'en');
    e.win.dispatchEvent(new e.win.Event(UI_LANGUAGE_KEY));
    assert.equal(rows.get('thr_remote01').label, 'Remote Alpha: connecting');
    const upstreamEn = await (await e.win.fetch('/api/v1/threads/thr_remote01')).json();
    assert.equal(upstreamEn.error.message, 'Bridge machine offline');
    assert.doesNotMatch(upstreamEn.error.message, CYRILLIC);

    fed.dispose();
    const afterDispose = frames.length;
    storage.set(UI_LANGUAGE_KEY, 'ru');
    e.win.dispatchEvent(new e.win.Event(UI_LANGUAGE_KEY));
    assert.equal(frames.length, afterDispose, 'no reaction after dispose');
    assert.equal(rows.size, 0);
  } finally {
    fed.dispose();
  }
});
