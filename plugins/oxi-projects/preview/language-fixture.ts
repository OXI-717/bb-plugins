// Synthetic answers for every panel with texts in two languages. language.test.tsx
// and the preview draw the same scenes. No real projects, hosts or accounts.
export const now = Date.parse('2026-12-25T12:00:00Z');
const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

const engines = [
  {engine: 'example-a', taskModel: 'model-large', taskEffort: 'high', reviewModel: 'model-large', reviewEffort: 'xhigh'},
  {engine: 'example-b', taskModel: 'model-small', taskEffort: 'none', reviewModel: '', reviewEffort: 'custom'},
];
type Run = Record<string, unknown>;
const run = (phase: 'Задачи' | 'Ревью', minutes: number, more: Run = {}) => ({
  project: '', at: at(minutes), phase, engine: 'example-a', reason: '', candidates: 3, launched: 1, scanComplete: true, reposExpected: 1,
  filters: [], tasks: [], repos: ['org/site'], summary: '', ...more,
});
const task = (status: string, more = {}) => ({issue: 7, title: 'Example task', status, reason: '', repo: 'org/site', pipelineId: 'run-1', ...more});
type Case = {project?: Record<string, unknown>; runs?: Run[]; rows?: string[]; alerts?: string[]; detail?: Record<string, unknown> | null; error?: string; loading?: boolean; snapshotError?: string};

/** Words of the autopilot source itself. The page shows them as they came. */
export const foreignTexts = [
  'последний отбор: очередь пуста', 'последний отбор: запущено 0 из 3', 'результат отбора устарел', 'неизвестно: example host',
  'история ограничена 100 отчётами', 'итог: example review',
];
const [queueEmpty, launchedZero, outdated, unknown, historyCut, reviewTotal] = foreignTexts as [string, string, string, string, string, string];

const pr = (number: number, state: string, title = `Example PR ${number}`) =>
  ({number, title, repo: 'org/site', state, kind: 'autofix', at: at(number * 60), url: number === 14 ? null : `https://github.com/org/site/pull/${number}`});
const activity = {lastCycle: at(5), fixed: 2, followups: 1, failed: 0, errors: 0, budgetStops: null};

/** One autopilot project per state of the work. */
export const cases: Record<string, Case> = {
  paused: {project: {state: 'paused'}},
  disabled: {project: {state: 'disabled', policy: 'none', partial: true}},
  unknown: {project: {state: 'unknown', executionPlan: [], engines: [], engineCatalog: [], policy: 'custom'}},
  remote: {
    project: {local: false, fleetRevision: 'a'.repeat(40), policy: 'strict', countsAt: null, countsError: 'Счётчики задач и PR получены не полностью', issues: null, autoPrs: null, devPrs: null,
      engineControls: {host: 'example-server', checkedAt: at(1), error: 'GitHub CLI: истекло время ожидания ответа.', paused: []}},
    detail: null, error: 'Источник не вернул полный JSON статуса',
  },
  'remote-old': {project: {local: false, engineControls: {host: 'example-server', checkedAt: at(60), error: null, paused: [{engine: 'example-a', reason: 'budget'}]}}, detail: {observedAt: at(20)}, loading: true},
  silent: {detail: null, loading: true, snapshotError: 'Некорректный список проектов'},
  stale: {runs: [run('Ревью', 60 * 30, {summary: 'Reviewed\n' + reviewTotal})]},
  limited: {runs: [run('Ревью', 5, {reason: 'budget limit'})]},
  'selection-paused': {runs: [run('Ревью', 5), run('Задачи', 10, {reason: 'five hour limit', scanComplete: null})]},
  failures: {runs: [run('Задачи', 5, {tasks: [task('failed', {reason: 'example reason'}), task('done', {issue: null, title: '', pipelineId: ''})]})]},
  launched: {
    runs: [run('Задачи', 5, {launched: 2, tasks: [task('done')]}), run('Ревью', 90, {engine: '', summary: 'Example review text'})],
    project: {engineControls: {host: 'example-laptop', checkedAt: at(1), error: null, paused: [{engine: 'example-b', reason: 'budget'}]}},
    detail: {activity, prs: [pr(11, 'OPEN'), pr(12, 'MERGED'), pr(13, 'CLOSED'), pr(14, 'В истории', '')]},
  },
  'pr-errors': {detail: {prs: [pr(11, 'OPEN')], errors: ['Не удалось проверить PR: org/site', 'Список PR усечён: источник вернул 140, показаны 100']}},
  empty: {runs: [run('Задачи', 5, {candidates: 0, launched: 0})]},
  'not-launched': {runs: [run('Задачи', 5, {launched: 0, engine: '', scanComplete: false})]},
  filtered: {runs: [run('Задачи', 5, {launched: 0, filters: ['label: 3']})]},
  finished: {runs: [run('Ревью', 5, {summary: ''}), run('Задачи', 60 * 5, {candidates: null, launched: null})]},
  protected: {rows: ['Protection hold: recovery_pending']},
  'stopped-host': {rows: ['STOP. example']},
  'queue-empty': {rows: [queueEmpty]},
  'zero-launched': {rows: [launchedZero]},
  outdated: {rows: [outdated]},
  signals: {
    rows: ['host report'], alerts: ['signals: unknown subscription \'example-plan\'', 'signals: карантин — example'],
    project: {engineControls: {host: 'example-laptop', checkedAt: at(1), error: 'timeout', paused: []}, countsError: 'offline'},
    detail: {signals: [{host: 'example-laptop', at: at(1), rows: ['Protection hold: example', queueEmpty, unknown, historyCut, 'STOP, example', 'plain signal']}]},
  },
};

const project = (name: string) => ({
  name, host: cases[name]?.project?.local === false ? 'example-server' : 'example-laptop', state: 'enabled', countsAt: at(3), countsError: null, issues: 4, autoPrs: 1, devPrs: 2,
  partial: false, engines: engines.map(e => e.engine), local: true, engineControls: null, fleetRevision: null, executionPlan: engines, fixEngines: ['example-a'],
  allowPremiumAuto: false, engineCatalog: [...engines, {...engines[0]!, engine: 'example-c'}], repoCount: 1, maxPrs: 2, policy: 'standard', ...cases[name]?.project,
});
const status = (name: string) => {
  const value = cases[name]!;
  return {
    snapshots: [{
      source: {id: 'example', label: 'Example source'}, attemptedAt: at(1), updatedAt: name === 'silent' ? null : at(1), error: value.snapshotError ?? null,
      data: {
        status: {projects: [project(name)], alerts: value.alerts ?? [], budgets: [], lastCycle: at(5)},
        pipelines: value.runs?.length ? [{id: 'run-1', repo: 'org/site', status: 'done', engine: 'example-a', updatedAt: at(4)}] : [], pipelineError: null,
        runs: (value.runs ?? (name === 'silent' ? [] : [run('Ревью', 5, {summary: 'Example review text'})])).map(r => ({...r, project: name})), runsError: null,
      },
    }],
    refreshing: false, configurationError: null, now: at(0),
    projectObservations: value.rows ? [{sourceId: 'example', project: name, at: at(1), rows: value.rows}] : [],
  };
};
const detail = (name: string) => {
  const value = cases[name]!;
  return {
    data: value.detail === null ? null : {project: name, observedAt: at(1), activity: null, signals: [], prs: [], errors: [], ...value.detail},
    error: value.error ?? null, loading: value.loading ?? false,
  };
};
const threadStates = ['draft', 'active', 'starting', 'pending', 'idle', 'error', 'archived', 'created', 'send-failed', 'unavailable'];

const note = (path: string, more = {}) => ({path, title: `Example ${path}`, status: 'open', priority: 'high', tags: ['task'], archived: false, details: '', dateModified: '', ...more});
export const notes = [
  note('own.md', {direction: 'owed_by_me', attribution_confident: true, scheduled: '2026-12-26', due: '2026-12-27', verified_ticket: 'DEMO-1', conductor_role: 'lead', related_thread: 'thr_example'}),
  note('waiting.md', {direction: 'waiting_on', attribution_confident: true, source_meeting: 'Example meeting', meeting_link: 'https://example.com/meeting'}),
  note('team.md', {team_action: true}), note('team-named.md', {team_action: ['Team A', 'Team B']}),
  note('unclear.md', {direction: 'uncertain', attribution_confident: false, team_action: false}), note('direction-only.md', {direction: 'custom'}), note('plain.md', {details: 'Example text'}),
];

const item = (number: number, more = {}) => ({
  repo: 'org/site', account: 'example', number, kind: 'pr', title: `Example item ${number}`, state: 'OPEN', author: 'example', labels: ['demo'], assignees: [], updatedAt: at(1440 * number),
  url: `https://github.com/org/site/pull/${number}`, body: '', ...more,
});
export const pull = {
  repo: 'org/site', number: 1, title: 'Example item 1', state: 'OPEN', author: 'example', body: '', url: 'https://github.com/org/site/pull/1', createdAt: at(90), updatedAt: at(30), baseRefName: 'main', headRefName: 'feature',
  additions: 3, deletions: 1, changedFiles: 2, labels: [], assignees: [], reviewDecision: '', mergeStateStatus: 'CLEAN', reviewRequests: [], checks: [], comments: [], reviews: [], reviewThreads: [],
  files: [{path: 'a.bin', additions: 0, deletions: 0, patch: null}],
};
const reviewed = {...pull, body: 'Example body', reviewDecision: 'APPROVED', checks: [{name: 'test', status: 'success', url: ''}], comments: [{author: 'example', body: 'Example comment', createdAt: at(20)}]};

const memoryBase = {projectId: 'proj_example', binding: {mode: 'project', code: 'DEMO'}, mappingRevision: '1', catalogRevision: '1', catalog: [{code: 'DEMO', label: 'Example project'}, {code: 'OTHER', label: 'OTHER'}],
  catalogAvailable: true, status: 'linked', access: 'available', read: true, add: true, automatic: true};
export const memoryStates: Record<string, Record<string, unknown>> = {
  linked: {}, denied: {access: 'denied', read: false, add: false, automatic: false}, timeout: {access: 'timeout'}, unavailable: {access: 'unavailable'},
  unselected: {binding: {mode: 'unselected', code: null}, status: 'unselected', access: 'not-checked'}, 'not-applicable': {binding: {mode: 'not-applicable', code: null}, status: 'not-applicable'},
  ambiguous: {binding: {mode: 'ambiguous', code: null}, status: 'ambiguous'}, 'missing-catalog': {binding: {mode: 'project', code: 'GONE'}, status: 'missing-catalog'},
  'invalid-mapping': {status: 'invalid-mapping'}, 'catalog-unavailable': {status: 'catalog-unavailable', catalogAvailable: false}, 'no-catalog': {catalogAvailable: false},
};

const finding = (level: 'error' | 'warn', message: string) => ({level, scope: 'panel:example', message, projectIds: ['proj_example']});
export const findings = [
  finding('error', 'секции автопилота нет в панели (нет записи с autopilotProject)'), finding('error', 'autopilotProject=demo, но такой секции в автопилоте нет'),
  finding('error', '/work/site: нет чекаута или origin не GitHub'), finding('error', 'org/site есть в автопилоте, но не в панели'), finding('error', 'org/site есть в панели, но не в автопилоте'),
  finding('warn', 'не привязан к проекту bb — задачи не видны ни в одном проекте'), finding('error', 'bbProjectId=proj_x, но такого проекта в bb нет'), finding('error', 'подключение TaskNotes без имени проекта'),
  finding('error', 'репо в нескольких записях панели: a, b'), finding('warn', 'проект bb без записи в панели — вкладка задач пустая'), finding('error', '/work/site/AGENTS.md: файла нет, а в панели TaskNotes demo'),
  finding('error', '/work/site/AGENTS.md: tracker не задан, а в панели TaskNotes demo'), finding('error', '/work/site/AGENTS.md: tracker=tasknotes:demo, а в панели TaskNotes не подключены'),
];

const connection = (id: string, more = {}) => ({id, name: `Example ${id}`, bbProjectId: 'proj_example', autopilotProject: null, repositories: [{repo: 'org/site', account: 'example'}], ...more});
const incident = (text: string, count: number, minutes: number, active = true) => ({text, messageId: 1, count, handled: false, lastAt: Math.floor(now / 1000) - minutes * 60, active});

export type Scene = {
  autopilot?: string; memory?: string; findings?: 'none' | 'error'; connections?: 'none'; list?: 'empty' | 'partial' | 'error'; notes?: 'empty' | 'skipped' | 'error';
  marks?: 'damaged' | 'error'; control?: 'ok' | 'attention' | 'unavailable'; sources?: 'none' | 'failed'; thread?: 'loading' | 'federated'; fail?: string[]; draft?: boolean;
};
const refused = (text: string) => { throw new Error(text); };
const reference = {projectId: 'proj_example', source: 'github', kind: 'pr', locator: 'org/site#1'};
export const draft = {id: 'draft-1', reference, title: 'Example task', prompt: '@project:proj_example\n\nРазбери задачу проекта.', createdAt: at(0)};

/** The answer of the server to one call. `fail` names the calls that end with an error. */
export function answer(scene: Scene, method: string, input: any): unknown {
  if (scene.fail?.includes(method)) refused('Предыдущий запуск ещё не подтверждён. Проверь список тредов; новый черновик заблокирован, чтобы не запустить дубль.');
  const name = scene.autopilot ?? 'launched';
  switch (method) {
    case 'integrationStatus': return {memory: true, autopilot: true, tasknotes: true};
    case 'saveIntegrations': return input;
    case 'getProjectConfig': return {config: {sources: [{source: 'linear'}]}};
    case 'github_catalog': return {
      projects: scene.connections === 'none' ? [] : [
        connection('one', {autopilotProject: name, integrations: [{id: 'notes', kind: 'tasknotes', label: 'Example notes', hostId: 'host_a', vaultPath: '/vault', executable: '/bin/tasknotes', projectName: 'demo', folders: ['a', 'b'], tags: []}]}),
        connection('two'), connection('loose', {bbProjectId: null}),
      ],
      accounts: ['example'], accountError: 'Прежний каталог имеет неверный формат. Проверь его JSON и перезагрузи плагин; исходные настройки сохранены. · Не удалось получить список аккаунтов GitHub. Проверь вход в GitHub CLI.',
    };
    case 'github_saveProject': return input;
    case 'github_list':
      if (scene.list === 'error') refused('Подключение проекта не найдено');
      return {
        items: scene.list ? [] : [item(1), item(2, {kind: 'issue'})], limited: scene.list ? [] : ['org/site'], at: at(2),
        errors: scene.list === 'empty' ? [] : [{repo: 'org/docs', account: 'example', message: 'GitHub CLI: доступ запрещён. Проверьте права выбранного аккаунта и SSO. Этап: страница 2 списка задач.'}],
      };
    case 'github_read': return input.number === 1 ? pull : reviewed;
    case 'autopilot_status': return status(name);
    case 'autopilot_project': return detail(name);
    case 'autopilot_links': return cases[name]?.detail === null ? [] : threadStates.map((state, i) => ({
      key: state, sourceId: 'example', project: name, problem: i ? `STOP. ${i}` : 'plain signal', threadId: `thr_${i}`, createdAt: at(i), status: state, error: i ? null : 'Проект отсутствует в источнике'}));
    case 'autopilot_saveModelPlan': return {changed: true};
    case 'resolveAutopilotProject': return {projects: [{id: 'proj_a', name: 'Example A'}, {id: 'proj_b', name: 'Example B'}]};
    case 'workLinks': return scene.draft ? [] : threadStates.filter(s => s !== 'created' && s !== 'send-failed').map(state => ({threadId: `thr_${state}`, status: state, createdAt: at(1), reference}));
    case 'prepareWork': return draft;
    case 'attachWork': return refused('Тред относится к другому проекту');
    case 'chatContext': return {projectId: 'proj_example', snapshot: {cursor: '1', collectedDate: '2026-12-25', lastMessageAt: Math.floor(now / 1000) - 60, total: 9, currentTotal: 5, runs: [],
      incidents: [incident('failed', 2, 5), incident('opened pr', 1, 6), incident('queue is empty', 3, 7), incident('old', 1, 8, false)]}};
    case 'controlStatus': case 'controlCheck': return scene.control === 'unavailable' ? {unavailable: true, last: null} : !scene.control ? {unavailable: false, last: null} : {unavailable: false, last: {at: now - 60_000,
      reading: {state: scene.control, revision: 'abcdef0123456789', summary: input.action === 'rules' ? 'Контекст ≈ 12000 / 20000 токенов · правила: ok' : 'Привязка и доступ подтверждены'}}};
    case 'memoryInspect': return {...memoryBase, ...memoryStates[scene.memory ?? 'linked']};
    case 'memorySave': return {ok: false, reason: 'conflict'};
    case 'catalogCheck': return scene.findings === 'error' ? refused('Хост сверки не настроен: bb plugin config oxi-projects set catalogHost <host_id>') : {findings: scene.findings === 'none' ? [] : findings, checkedAt: now};
    case 'workspaceHosts': return [{id: 'host_a', name: 'Example laptop'}];
    case 'notesList': return scene.notes === 'error' ? refused('TaskNotes CLI недоступен на выбранном хосте') : scene.notes ? {tasks: [], skipped: scene.notes === 'skipped' ? 2 : 0} : {tasks: notes, skipped: 1};
    case 'notesRead': return notes.find(n => n.path === input.path);
    case 'machineMarksRead': return scene.marks === 'error' ? refused('offline') : {
      config: scene.marks === 'damaged' ? null : {enabled: true, hosts: {host_a: {kind: 'local'}, host_gone: {kind: 'primary', icon: 'chip'}}}, revision: 'a'.repeat(64),
      error: scene.marks === 'damaged' ? 'Сохранённая настройка значков повреждена. Исправьте её перед включением.' : null,
      hosts: [{id: 'host_a', name: 'Example laptop'}, {id: 'host_b', name: 'Example server'}]};
    case 'machineMarksSave': return {saved: true};
    case 'machineMarkThread': return {host: null};
    case 'status': case 'refresh': return {sources: scene.sources === 'none' ? [] : [{source: 'github', configured: true, available: scene.sources !== 'failed', lastSyncedAt: scene.sources === 'failed' ? null : at(10), itemCount: 1,
      message: scene.sources === 'failed' ? 'GitHub CLI: запрос не выполнен (код 4). Обновите данные; если ошибка повторится, нужна диагностика GitHub CLI. Этап: запрос API.' : null}]};
    case 'threadProject': return scene.thread === 'loading' ? new Promise(() => {}) : Promise.reject(Object.assign(new Error('refused'), {serverCode: 'federation_plugin_not_federated'}));
    default: return refused(`Unexpected call: ${method}`);
  }
}

export const methods = [
  'attachWork', 'autopilot_links', 'autopilot_project', 'autopilot_saveModelPlan', 'autopilot_status', 'catalogCheck', 'chatContext', 'controlCheck', 'controlStatus', 'getProjectConfig', 'github_catalog', 'github_list', 'github_read', 'github_saveProject', 'integrationStatus', 'machineMarkThread', 'machineMarksRead', 'machineMarksSave', 'memoryInspect', 'memorySave', 'notesList', 'notesRead', 'prepareWork', 'refresh', 'resolveAutopilotProject', 'saveIntegrations', 'status', 'threadProject', 'workLinks', 'workspaceHosts',
];
