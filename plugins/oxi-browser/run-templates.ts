// Constant scripts for BrowserOS servers that offer only `run`.
// Every script receives its arguments as one JSON value (`A`). Nothing from an agent is ever
// spliced into the source, so an argument cannot become code next to `neo`.

/** Runs first in every script: outside the confirmed profile nothing else is evaluated. */
const guard = `
const P = await neo.getProfile();
if (P?.bound !== true || P.binding?.browserProfileId !== A.profileId || P.binding?.name !== A.profile ||
    (P.status?.profile && (P.status.profile.browserProfileId !== A.profileId || P.status.profile.name !== A.profile))) return { refused: 'profile' };
`;

/**
 * Tabs of this thread are the open tabs of its own BrowserOS tasks, and nothing else.
 * After about five minutes without calls BrowserOS starts a new work session. Page operations go
 * on, but its own methods (`neo.pursue`, `neo.readMarkdown`, tab groups) then refuse the tabs of
 * earlier tasks for good. So new tabs always go into a task of the current session.
 *
 * A new task joins the session of the task that the run started in, and a run starts in the last
 * task its predecessor named. Naming the earlier tasks keeps their tabs from being closed by
 * BrowserOS, but would also draw new tasks into the earlier session. `ownTask` therefore asks for
 * a restart: `reset` closes an empty task in a run of its own, and the next run starts afresh.
 */
const own = `
const fault = e => ({ code: String(e?.code ?? e?.name ?? 'error').slice(0, 80), message: String(e?.message ?? e).slice(0, 4000), delivery: e?.delivery ?? null });
const pause = ms => new Promise(done => setTimeout(done, ms));
const isEarlier = e => e?.code === 'page_not_in_task';
const tasks = [];
const freshTask = async () => {
  const task = await neo.createTask(A.taskName);
  return { task, taskIds: [...tasks.filter(item => pagesOf(item).length > 0).map(item => item.id), task.id] };
};
for (const id of A.taskIds) { try { tasks.push(await neo.task(id)); } catch (e) { if (e?.code !== 'task_not_found') throw e; } }
const pagesOf = task => task.pages().filter(p => p.tabId !== null && !p.isClosed());
const mine = () => tasks.flatMap(pagesOf);
const ownTask = async () => {
  if (A.fresh || tasks.length === 0) return await freshTask();
  const used = tasks.filter(task => pagesOf(task).length > 0), last = used.at(-1);
  // BrowserOS does not tell which session a task belongs to, but it refuses an earlier one at once.
  const current = last && await Promise.race([pause(3000).then(() => true),
    neo.readMarkdown({ page: pagesOf(last)[0], selector: 'title', limit: 1 }).then(() => true, e => !isEarlier(e))]);
  if (!current) return { restart: (await neo.createTask(A.taskName)).id };
  return { task: await neo.task(last.id), taskIds: used.map(item => item.id) };
};
const look = async (p, options) => {
  try { return { text: await p.ariaSnapshot(options), origin: p.url() }; }
  catch (e) { return { failed: fault(e), origin: p.url() }; }
};
`;

const tab = `
const tab = mine().find(p => p.tabId === A.page);
if (!tab) return { refused: 'page' };
`;

/** Lets a page react before it is read; a page that never goes quiet does not block the reply. */
const settle = `
const settled = async p => {
  await pause(300);
  await p.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
};
`;

const load = `
const isDownload = e => /Download is starting/i.test(String(e?.message ?? e));
const open = async (p, url) => {
  try {
    const response = await p.goto(url, { waitUntil: 'load', timeout: 45000 });
    return response ? { status: response.status() } : {};
  } catch (e) { return isDownload(e) ? { download: true } : { loadError: fault(e) }; }
};
`;

const groups = `
const listGroups = async () => (await neo.listTabGroups()).groups ?? [];
const allMine = ids => { const own = new Set(mine().map(p => p.tabId)); return ids.length > 0 && ids.every(id => own.has(id)); };
`;

const chosen = `
const chosen = A.pages.map(id => mine().find(p => p.tabId === id));
if (chosen.some(p => !p)) return { refused: 'pages', pages: A.pages.filter((id, i) => !chosen[i]) };
`;

const act = `
const dialogs = [];
tab.on('dialog', async dialog => {
  const type = dialog.type();
  const accept = A.dialog ? A.dialog.accept : type === 'alert' || type === 'beforeunload';
  dialogs.push({ type, message: String(dialog.message()).slice(0, 2000), accepted: accept });
  try { if (accept) await dialog.accept(A.dialog?.text ?? undefined); else await dialog.dismiss(); } catch {}
});
const at = ref => tab.getByRef(ref);
const wait = { timeout: 15000 };
// The tab list of a run is fixed when it starts, so new tabs are known only from this event.
const popups = [];
tab.on('popup', popup => { popups.push(popup); });
let done = 0;
const append = async (field, value) => {
  let old;
  try { old = await field.inputValue(wait); } catch { old = await field.innerText(wait); }
  await field.fill(old + value, wait);
};
const kinds = {
  click: () => at(A.ref).click({ ...wait, button: A.button, clickCount: A.clickCount }),
  click_at: () => tab.mouse.click(A.x, A.y, { button: A.button, clickCount: A.clickCount }),
  type: () => tab.keyboard.type(A.text),
  type_at: async () => {
    await tab.mouse.click(A.x, A.y);
    if (A.clear) { await tab.keyboard.press('ControlOrMeta+a'); await tab.keyboard.press('Backspace'); }
    await tab.keyboard.type(A.text);
  },
  fill: async () => {
    for (const field of A.fields) {
      if (A.clear) await at(field.ref).fill(field.value, wait); else await append(at(field.ref), field.value);
      done += 1;
    }
  },
  press: () => tab.keyboard.press(A.key),
  hover: () => at(A.ref).hover(wait),
  hover_at: () => tab.mouse.move(A.x, A.y),
  focus: () => at(A.ref).focus(wait),
  check: () => at(A.ref).check(wait),
  uncheck: () => at(A.ref).uncheck(wait),
  select: () => at(A.ref).selectOption(A.value, wait),
  scroll: async () => { if (A.ref) await at(A.ref).hover(wait); await tab.mouse.wheel(A.dx, A.dy); },
  drag: () => at(A.ref).dragTo(at(A.targetRef), wait),
  drag_at: async () => {
    await tab.mouse.move(A.startX, A.startY);
    await tab.mouse.down();
    try { await tab.mouse.move(A.endX, A.endY, { steps: 12 }); } finally { await tab.mouse.up(); }
  },
};
const out = { kind: A.kind, dialogs, origin: tab.url() };
try { await kinds[A.kind](); } catch (e) { return { ...out, failed: fault(e), done }; }
try {
  await settled(tab);
  out.closed = tab.isClosed();
  out.opened = popups.map(p => p.tabId).filter(id => id !== null);
  if (!out.closed) {
    out.origin = tab.url();
    if (A.diff) out.view = await look(tab, { delta: true });
  }
} catch (e) { out.view = { failed: fault(e) }; }
return out;
`;

export const templates = {
  reset: guard + `await (await neo.task(A.task)).close();\nreturn {};`,
  // The only script without the guard: it chooses the profile for later runs and touches no page.
  select: `return await neo.selectProfile({ name: A.profile });`,

  tabsList: guard + own + groups + `
const groupOf = new Map();
for (const group of await listGroups()) for (const id of group.tabIds ?? []) groupOf.set(id, group.groupId);
const owned = new Set(mine().map(p => p.tabId));
const pages = await Promise.all(context.pages().filter(p => p.tabId !== null).map(async p => {
  const isOwn = owned.has(p.tabId);
  // Other tabs are listed from metadata only; nothing runs on them.
  const title = isOwn ? await Promise.race([p.title(), pause(3000).then(() => '')]).catch(() => '') : '';
  return { page: p.tabId, url: p.url().slice(0, 2000), title: title.slice(0, 300), groupId: groupOf.get(p.tabId) ?? null,
    browserProfileId: A.profileId, ownership: isOwn ? 'mine' : p.taskId ? 'other-agent' : 'user' };
}));
return { pages };
`,
  tabsActive: guard + own + `
const active = (await neo.activeTab())?.tab ?? null;
const known = active && context.pages().find(p => p.tabId === active.tabId);
// The context holds only tabs of the bound profile. An active tab outside it is not reported at all.
if (!known) return { page: null };
const isOwn = mine().some(p => p.tabId === active.tabId);
return { page: { page: active.tabId, url: String(active.url ?? known.url() ?? '').slice(0, 2000), title: String(active.title ?? '').slice(0, 300),
  browserProfileId: A.profileId, ownership: isOwn ? 'mine' : known.taskId ? 'other-agent' : 'user' } };
`,
  tabsNew: guard + own + load + groups + `
const { task, taskIds, restart } = await ownTask();
if (restart) return { restart };
const tab = await task.newPage();
const out = { taskIds, page: tab.tabId };
if (A.url !== 'about:blank') Object.assign(out, await open(tab, A.url));
if (A.groupId) {
  try {
    const group = (await listGroups()).find(g => g.groupId === A.groupId);
    if (!group) out.group = 'closed';
    else if (!allMine(group.tabIds ?? [])) out.group = 'foreign';
    else { await neo.addToTabGroup(A.groupId, [tab]); out.group = 'joined'; }
  } catch (e) { out.group = 'failed'; }
}
out.view = await look(tab);
return out;
`,
  tabsClose: guard + own + tab + `await tab.close();\nreturn { page: A.page };`,

  navigate: guard + own + load + tab + `
const from = tab.url();
let out = {};
if (A.action === 'url') out = await open(tab, A.url);
else {
  const move = { back: 'goBack', forward: 'goForward', reload: 'reload' }[A.action];
  const response = await tab[move]({ waitUntil: 'load', timeout: 45000 });
  if (response) out.status = response.status();
  else if (A.action !== 'reload' && tab.url() === from) return { navigated: false, url: from };
}
out.url = tab.url();
if (!out.download) out.view = await look(tab);
return out;
`,
  snapshot: guard + own + tab + `return { view: await look(tab, A.options) };`,
  diff: guard + own + tab + `return { view: await look(tab, { delta: true }) };`,
  act: guard + own + tab + settle + act,

  read: guard + own + tab + `
const origin = tab.url();
if (A.format === 'console') return { origin, lines: await neo.consoleHistory({ page: tab }) };
const plain = async () => {
  const text = await tab.locator(A.selector ? 'css=' + A.selector : 'body').first().innerText({ timeout: 5000 });
  return { origin, text: text.slice(0, A.limit), length: text.length };
};
if (A.format === 'text' && !A.markdown.viewportOnly) return await plain();
try {
  const read = await neo.readMarkdown({ page: tab, ...A.markdown });
  return { origin, text: read.markdown, truncated: read.truncated === true };
} catch (e) {
  if (A.format !== 'markdown' || A.markdown.viewportOnly || !isEarlier(e)) throw e;
  return { ...await plain(), plain: true };
}
`,
  grep: guard + own + tab + `
let regex;
try { regex = new RegExp(A.pattern, 'i'); } catch (e) { return { invalid: String(e?.message ?? e).slice(0, 300) }; }
const text = A.over === 'ax' ? await tab.ariaSnapshot() : await tab.locator('body').innerText({ timeout: 15000 });
return { origin: tab.url(), lines: text.split('\\n').filter(line => regex.test(line)).slice(0, A.limit).map(line => line.slice(0, 500)) };
`,
  screenshot: guard + own + tab + `
if (A.annotate) return await neo.annotatedScreenshot({ page: tab });
return { image: await tab.screenshot(A.options) };
`,
  pdf: guard + own + tab + `
const file = await tab.pdf(A.options);
if (file.length > A.limit) return { tooLarge: file.length };
return { bytes: file.length, file };
`,
  // BrowserOS keeps returned files for the session that made them. Two parts fit into one reply.
  output: guard + own + `
const data = [];
let next = A.offset;
while (data.length < 2 && next !== null) {
  const part = await neo.readOutput({ outputId: A.outputId, part: A.part, offset: next, limit: 65536, encoding: 'base64' });
  data.push(part.data);
  next = part.nextOffset ?? null;
}
return { data, next };
`,
  // BrowserOS reads the history of the profile that the guard has just confirmed.
  history: guard + `
const found = (await neo.recentHistory({ maxResults: A.limit })).entries ?? [];
const entries = [];
let size = 0;
for (const e of found.slice(0, A.limit)) {
  const entry = { id: String(e.id ?? ''), url: String(e.url ?? '').slice(0, 2000), title: String(e.title ?? '').slice(0, 300),
    lastVisitTime: Number(e.lastVisitTime), visitCount: Number(e.visitCount), typedCount: Number(e.typedCount) };
  size += JSON.stringify(entry).length;
  if (size > 80000) return { entries, truncated: true };
  entries.push(entry);
}
return { entries, truncated: false };
`,
  wait: guard + own + tab + `
if (A.for === 'time') { await pause(A.ms); return { matched: true }; }
const deadline = Date.now() + A.ms;
for (;;) {
  let matched = false;
  try {
    matched = A.for === 'text'
      ? (await tab.locator('body').innerText({ timeout: 2000 })).includes(A.value)
      : await tab.locator('css=' + A.value).count() > 0;
  } catch (e) { if (tab.isClosed()) throw e; }
  if (matched) return { matched: true };
  const left = deadline - Date.now();
  if (left <= 0) return { matched: false };
  await pause(Math.min(left, 300));
}
`,
  // A.source is evaluated by the page, in the page. This script never evaluates it itself.
  evaluate: guard + own + settle + tab + `
let timer;
const limit = new Promise(done => { timer = setTimeout(() => done({ timedOut: true }), A.timeout); });
let result;
try { result = await Promise.race([tab.evaluate(A.source).then(value => ({ value })), limit]); }
catch (e) { return { origin: tab.url(), failed: fault(e) }; }
finally { clearTimeout(timer); }
if (result.timedOut) return { timedOut: true };
if (A.settle) { await settled(tab); await tab.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}); }
let json;
try { json = JSON.stringify(result.value) ?? null; } catch { json = JSON.stringify(String(result.value)); }
return { origin: tab.url(), json: json === null ? null : json.slice(0, A.maxChars), length: json === null ? 0 : json.length };
`,
  download: guard + own + tab + `
const pending = tab.waitForEvent('download', { timeout: 30000 });
pending.catch(() => {});
await tab.getByRef(A.ref).click({ timeout: 15000 });
const file = await pending;
const path = await file.path();
// The browser's own file may be moved away at any time, so a copy is made at once.
let saved = true;
try { await file.saveAs(A.saveTo); } catch { saved = false; }
return { path, filename: file.suggestedFilename(), saved };
`,
  upload: guard + own + tab + `
const files = A.files.map(file => ({ name: file.name, buffer: Buffer.from(file.data, 'base64') }));
await tab.getByRef(A.ref).setInputFiles(files, { timeout: 15000 });
return { uploaded: files.length };
`,
  pursue: guard + own + tab + `
const ask = () => neo.pursue({ page: tab, ...A.request });
let reply = await ask();
// BrowserOS takes one goal per task. Every call here brings a new goal, and this one did not start.
if (reply.status === 'already_handed_back') { await neo.createTask(A.taskName); reply = await ask(); }
const { page: _page, ...out } = reply;
return { origin: tab.url(), out };
`,
  // Lists name only what belongs to the bound profile, whatever BrowserOS returns.
  windowsList: guard + `return { windows: ((await neo.listWindows()).windows ?? []).filter(w => w.browserProfileId === A.profileId) };`,
  windowsCreate: guard + own + `
const { taskIds, restart } = await ownTask();
if (restart) return { restart };
return { taskIds, window: (await neo.openWindow()).window };
`,
  // A window closes with all its tabs, so each of them must be proven to be ours first.
  windowsClose: guard + own + groups + `
const window = ((await neo.listWindows()).windows ?? []).find(w => w.windowId === A.windowId);
if (!window) return { refused: 'window' };
const owned = new Set(mine().map(p => p.tabId));
const inside = new Set((await listGroups()).filter(g => g.windowId === A.windowId).flatMap(g => g.tabIds ?? []));
if (window.activeTabId != null) inside.add(window.activeTabId);
if (inside.size === 0 || inside.size !== window.tabCount || [...inside].some(id => !owned.has(id))) return { refused: 'foreign-window' };
await neo.closeWindow(A.windowId);
return { windowId: A.windowId };
`,
  groupsList: guard + own + groups + `
const known = new Set(context.pages().map(p => p.tabId));
return { groups: (await listGroups()).filter(g => (g.tabIds ?? []).some(id => known.has(id))) };
`,
  groupsCreate: guard + own + groups + chosen + `
let id = A.groupId;
if (id) {
  const group = (await listGroups()).find(g => g.groupId === id);
  if (!group) return { refused: 'group' };
  if (!allMine(group.tabIds ?? [])) return { refused: 'foreign-group' };
} else id = (await neo.createTabGroup({ pages: chosen, title: A.title })).group.groupId;
// A group with earlier tabs refuses changes, so they come before the new tabs.
if (Object.keys(A.changes).length) await neo.updateTabGroup(id, A.changes);
if (A.groupId) await neo.addToTabGroup(id, chosen);
return { group: (await listGroups()).find(g => g.groupId === id) ?? { groupId: id } };
`,
  groupsUpdate: guard + own + groups + `
const group = (await listGroups()).find(g => g.groupId === A.groupId);
if (!group) return { refused: 'group' };
if (!allMine(group.tabIds ?? [])) return { refused: 'foreign-group' };
await neo.updateTabGroup(A.groupId, A.changes);
return { group: (await listGroups()).find(g => g.groupId === A.groupId) ?? group };
`,
  groupsUngroup: guard + own + chosen + `await neo.removeFromTabGroup(chosen);\nreturn { pageIds: A.pages };`,
  groupsClose: guard + own + groups + `
const group = (await listGroups()).find(g => g.groupId === A.groupId);
if (!group) return { refused: 'group' };
if (!allMine(group.tabIds ?? [])) return { refused: 'foreign-group' };
await neo.closeTabGroup(A.groupId);
return { groupId: A.groupId };
`,
} as const;
export type TemplateName = keyof typeof templates;

// BrowserOS keeps the source of ordinary runs in its local journal and drops sources that name
// credentials. This constant comment keeps entered values out of that journal.
const privateRun = '/* credential: this run carries entered values */\n';

/** The complete script: constant code, preceded by its arguments as one JSON string literal. */
export function script(name: TemplateName, args: Record<string, unknown>, entersValues = false): string {
  const literal = JSON.stringify(JSON.stringify(args)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `${entersValues ? privateRun : ''}const A = JSON.parse(${literal});\n${templates[name]}`;
}
