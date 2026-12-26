// An older remote BB omits fields that the BB 0.52 web app reads without checking for absence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createFederation} from '../federation-core.mjs';
import {createEnv, CONFIG, ORIGIN, BRIDGE, R} from './fake-env.mjs';

const THREAD = '/api/v1/threads/thr_remote01', TIMELINE = `${THREAD}/timeline`, DETAILS = `${TIMELINE}/turn-summary-details`;
const ids = {id: 'thr_remote01', projectId: 'proj_remote01', environmentId: null};
const clone = value => structuredClone(value);

// Rows as an older server sends them, and the same rows with the added fields.
const workflow = {id: 'w1', kind: 'work', workKind: 'workflow', status: 'pending', description: 'Example'};
const plain = [{id: 'c1', kind: 'conversation', role: 'user', text: 'Hello'}, {id: 'x1', kind: 'work', workKind: 'command', output: 'ok'}];
const delegation = (childRows, extra = {}) => ({id: 'd1', kind: 'work', workKind: 'delegation', output: '', childRows, ...extra});
const turn = children => ({id: 't1', kind: 'turn', children});
const oldRows = [...plain, delegation([workflow, delegation(null)]), turn([delegation(null)]), turn(null)];
const newWorkflow = {...workflow, script: null}, none = {backgroundScript: null};
const newRows = [...plain, delegation([newWorkflow, delegation(null, none)], none), turn([delegation(null, none)]), turn(null)];

const oldTimeline = {rows: oldRows, activeWorkflows: [workflow], activeBackgroundCommands: [workflow], timelinePage: {olderRowUpdates: oldRows}, maxSeq: 7, tag: 'a', later: {x: 1}};
const newTimeline = {rows: newRows, activeWorkflows: [newWorkflow], activeBackgroundCommands: [newWorkflow], timelinePage: {olderRowUpdates: newRows}, maxSeq: 7, tag: 'a', later: {x: 1}, pendingSteers: []};
const update = (rows, one, script) => ({maxSeq: 8, tag: 'b', delta: {
  afterTag: 'a', upsertRows: rows,
  patchRows: [{id: 'd1', ops: [['set', ['childRows', 0], script], ['set', ['childRows'], [one]], ['append', ['output'], 'x'], ['set', ['toolArgs'], delegation(null)], ['delete', ['error']]]}],
  fields: {activeBackgroundCommands: [script], timelinePage: {olderRowUpdates: [one]}},
}});
const oldUpdate = update(oldRows, delegation(null), workflow), newUpdate = update(newRows, delegation(null, none), newWorkflow);

const listed = {...ids, title: 'Example'}, filledListed = {...listed, workEnvironmentIds: []};
const boot = thread => ({sections: [], projects: [{id: 'proj_remote01', name: 'Remote', threads: [thread]}], personalProject: null});
const failedTurn = {turnRequestId: 'req_1', inputAccepted: true, retryQueued: false};
const newThread = {...ids, failedTurn, workEnvironmentIds: ['env_remote02'], unknown: null};

async function setup(remote, primary = {}) {
  const env = createEnv({remote, primary: {
    'GET /api/v1/sidebar-bootstrap': {sections: [], projects: [], personalProject: null},
    'GET /api/v1/threads': [], 'GET /api/v1/projects': [], ...primary,
  }});
  const federation = createFederation({win: env.win, config: CONFIG, pluginId: 'federation-pilot'});
  env.win.location.href = `${ORIGIN}/projects/proj_remote01/threads/thr_remote01`;
  const get = async path => (await env.win.fetch(path)).json();
  return {env, federation, get};
}
/** Replaces the bridge answer, to see exactly what reaches the page. */
async function answer(path, response) {
  const env = createEnv(), native = env.win.fetch;
  env.win.fetch = (input, init) => String(input) === `${BRIDGE}/proxy` ? Promise.resolve(response) : native(input, init);
  const federation = createFederation({win: env.win, config: CONFIG, pluginId: 'federation-pilot'});
  env.win.location.href = `${ORIGIN}/projects/proj_remote01/threads/thr_remote01`;
  try { return await env.win.fetch(path); } finally { federation.dispose(); }
}

test('a thread of an older server gets the fields the page reads', async () => {
  const {federation, get} = await setup({[`GET ${THREAD}`]: {...ids, later: 1}});
  try {
    assert.deepEqual(await get(THREAD), {...ids, later: 1, failedTurn: null, workEnvironmentIds: []});
  } finally { federation.dispose(); }
});

test('a machine included in a thread gets its absent fields and keeps the reported ones', async () => {
  const host = {id: 'host_remote01', name: 'Example', status: 'connected', os: null, lifecycle: {phase: 'suspended'}};
  const {federation, get} = await setup({[`GET ${THREAD}`]: {...newThread, host}});
  try {
    const shown = await get(`${THREAD}?include=environment,host`);
    assert.deepEqual({...shown.host, lifecycle: null}, {...shown.host, ...host, route: null, maxPermissionMode: 'accept-edits', lifecycle: null});
    assert.deepEqual(shown.host.lifecycle, {phase: 'suspended', suspendedAt: null, message: null, pendingLog: '', teardown: null});
    assert.deepEqual({...shown, host}, {...newThread, host});
  } finally { federation.dispose(); }
});

test('threads of an older server in every list get the fields the page reads', async () => {
  const {federation, get} = await setup({
    'GET /api/v1/sidebar-bootstrap': boot(listed), 'GET /api/v1/threads': [listed], 'GET /api/v1/projects': boot(listed).projects,
  });
  try {
    assert.deepEqual((await get('/api/v1/sidebar-bootstrap')).projects[0].threads, [filledListed]);
    assert.deepEqual((await get('/api/v1/projects?include=threads'))[0].threads, [filledListed]);
    assert.deepEqual(await get('/api/v1/threads'), [filledListed]);
    assert.deepEqual(await get('/api/v1/threads?projectId=proj_remote01'), [filledListed]);
  } finally { federation.dispose(); }
});

test('a timeline of an older server gets the absent fields, nested rows included', async () => {
  const {federation, get} = await setup({[`GET ${TIMELINE}`]: oldTimeline, [`GET ${DETAILS}`]: {rows: oldRows}});
  try {
    assert.deepEqual(await get(TIMELINE), newTimeline);
    assert.deepEqual(await get(`${DETAILS}?turnId=t1`), {rows: newRows});
  } finally { federation.dispose(); }
});

test('an update of a timeline gets absent row fields only, its unchanged window fields stay out', async () => {
  const {federation, get} = await setup({[`GET ${TIMELINE}`]: oldUpdate});
  try {
    const shown = await get(`${TIMELINE}?afterTag=a`);
    assert.deepEqual(shown, newUpdate);
    assert.equal('pendingSteers' in shown.delta.fields, false);
  } finally { federation.dispose(); }
});

test('live timeline frames are filled the same way, complete ones and others pass untouched', async () => {
  const {env, federation, get} = await setup({[`GET ${THREAD}`]: newThread});
  try {
    await get(THREAD);
    const socket = new env.win.WebSocket('ws://primary.invalid/ws'), seen = [];
    socket.addEventListener('message', event => seen.push(event.data));
    const [primary, remote] = env.FakeWS.all;
    primary.serverOpen(); remote.serverOpen();
    const frame = timeline => ({type: 'thread-timeline', target: {kind: 'thread-timeline', threadId: 'thr_remote01', segmentLimit: null, deferContent: true}, timeline});
    for (const [sent, shown] of [[oldTimeline, newTimeline], [oldUpdate, newUpdate]]) {
      remote.serverSend(frame(sent));
      assert.deepEqual(JSON.parse(seen.pop()), frame(shown));
    }
    for (const message of [frame(newTimeline), frame(newUpdate), frame(null), {type: 'changed', entity: 'thread', id: 'thr_remote01', changes: ['status-changed']}]) {
      const data = JSON.stringify(message, null, 1);
      remote.dispatchEvent(new MessageEvent('message', {data}));
      assert.equal(seen.pop(), data);
    }
    const own = JSON.stringify(frame(oldTimeline));
    primary.dispatchEvent(new MessageEvent('message', {data: own}));
    assert.equal(seen.pop(), own);
  } finally { federation.dispose(); }
});

test('an answer without absent fields reaches the page unchanged', async () => {
  for (const [path, body] of [[THREAD, newThread], [THREAD, {...newThread, failedTurn: null}], [TIMELINE, newTimeline], [TIMELINE, {...newTimeline, pendingSteers: [{id: 's1'}]}],
    [TIMELINE, newUpdate], [DETAILS, {rows: newRows}], [`${THREAD}/queued-messages`, []], [`${THREAD}/context`, {rows: oldRows}]]) {
    // The spacing shows that the text itself was not rewritten.
    const text = JSON.stringify(body, null, 2), response = new Response(text, {status: 200, headers: {'content-type': 'application/json', 'x-example': '1'}});
    const shown = await answer(path, response);
    assert.equal(shown, response, path);
    assert.equal(await shown.text(), text);
  }
});

test('a filled answer keeps its status and headers', async () => {
  const text = JSON.stringify(ids);
  const shown = await answer(THREAD, new Response(text, {status: 203, statusText: 'Example', headers: {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(text.length)}}));
  assert.deepEqual([shown.status, shown.statusText, shown.headers.get('content-type'), shown.headers.get('cache-control'), shown.headers.get('content-length')],
    [203, 'Example', 'application/json; charset=utf-8', 'no-store', null]);
  assert.equal((await shown.json()).failedTurn, null);
});

test('error, empty, text and unexpected answers reach the page unchanged', async () => {
  const json = {'content-type': 'application/json'};
  for (const [body, init] of [
    [JSON.stringify(ids), {status: 404, headers: json}], [JSON.stringify(ids), {status: 500, headers: json}], [null, {status: 204}], ['', {status: 200, headers: json}],
    [JSON.stringify(ids), {status: 200, headers: {'content-type': 'text/plain'}}], ['{"id":', {status: 200, headers: json}],
    ...['null', '[]', '"text"', '7'].map(text => [text, {status: 200, headers: json}]),
  ]) for (const path of [THREAD, TIMELINE]) {
    const response = new Response(body, init), shown = await answer(path, response);
    assert.equal(shown, response, `${path} ${init.status} ${body}`);
    assert.equal(await shown.text(), body ?? '');
  }
});

test('answers of the own server stay as they are', async () => {
  const own = {id: 'thr_local01', projectId: 'proj_local01'};
  const {env, federation, get} = await setup({'GET /api/v1/sidebar-bootstrap': boot(listed), 'GET /api/v1/threads': []}, {
    'GET /api/v1/sidebar-bootstrap': {sections: [], projects: [{id: 'proj_local01', name: 'Local', threads: [own]}], personalProject: null},
    'GET /api/v1/threads': [own], 'GET /api/v1/threads/thr_local01': own, 'GET /api/v1/threads/thr_local01/timeline': clone(oldTimeline),
  });
  env.win.location.href = `${ORIGIN}/`;
  try {
    assert.deepEqual((await get('/api/v1/sidebar-bootstrap')).projects[0].threads, [own]);
    assert.deepEqual(await get('/api/v1/threads'), [own]);
    assert.deepEqual(await get('/api/v1/threads/thr_local01'), own);
    assert.deepEqual(await get('/api/v1/threads/thr_local01/timeline'), oldTimeline);
  } finally { federation.dispose(); }
});
