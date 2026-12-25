// Every screen and state of the task board, over synthetic answers.
import {renderSlot, type CapturedPluginApp} from '@get-bb/plugin-sdk/testing/app';
import {boardAnswer, boardMethods, credentials, type BoardScene} from './board-fixture';
import {answer, methods} from './language-fixture';

type Surface = 'page' | 'thread' | 'new-thread' | 'composer' | 'settings' | 'credentials';
/** A button to press by its name in either language, or a field and the text to type into it. */
export type Step = RegExp | [field: RegExp, text: string];
export type Board = {surface: Surface; path: string; scene: BoardScene; steps: Step[]; payload?: unknown; project?: null; text?: string};
const page = (path: string, scene: BoardScene = {}, ...steps: Step[]): Board => ({surface: 'page', path, scene, steps});
const on = (surface: Surface, more: Partial<Board> = {}, ...steps: Step[]): Board => ({surface, path: '', scene: {}, steps, ...more});

const kanban = /^(Канбан|Kanban)$/, create = /^(Создать задачу на доске|Create a new Taskboard issue)$/;
const presets = /^(Наборы|Presets)$/, change = /^(Изменить статус DEMO-1|Change status for DEMO-1)\b/;
const saveView = /^(Сохранить вид доски|Save board preferences)$/, saveConnection = /^(Сохранить подключение проекта|Save project connection)$/;
const title: Step = [/^(Заголовок|Title)$/, 'Example title'], submit = /^(Создать задачу в|Create \w+ issue)/;
const team = /^(Ключ команды Linear|Linear team key)$/, order = /^(Порядок статусов|Workflow status order)$/;
const lost = 'Could not reach Linear', manage = 'manage/proj_example';

export const boards: Record<string, Board> = {
  list: page('proj_example'),
  'list-many': page('proj_example', {list: 'many'}),
  'list-empty': page('proj_example', {list: 'empty'}),
  'list-filtered': page('proj_example', {list: 'empty'}, [/^(Поиск задач|Search work items)$/, 'nothing']),
  'list-failed': page('proj_example', {errors: {listItems: lost}}),
  'list-loading': page('proj_example', {waits: 'listItems'}),
  'no-projects': page('', {projects: 'none'}),
  all: page('all'),
  'all-source': page('all', {}, /^(Источник|Source)$/),
  'projects-failed': page('proj_example', {errors: {listProjects: 'BB project was not found'}}),
  ...Object.fromEntries((['Группа статусов|State group', 'Статус|Status', 'Исполнитель|Assignee', 'Приоритет|Priority', 'Проект|Project', 'Метки|Labels'])
    .map(names => [`filter-${names.split('|')[1]!.toLowerCase().replace(' ', '-')}`, page('proj_example', {}, new RegExp(`^(${names})$`))])),
  presets: page('proj_example', {}, presets),
  'presets-none': page('proj_example', {presets: 'none'}, presets),
  'presets-failed': page('proj_example', {errors: {listFilterPresets: 'Unknown filter preset: one'}}, /^(Наборы требуют внимания|Presets need attention)$/),
  'preset-applied': page('proj_example', {}, presets, /^Example one$/),
  'preset-other-tracker': page('proj_example', {}, presets, /^Example two$/),
  'preset-save': page('proj_example', {}, presets, /^(Сохранить текущий вид как…|Save current view as…)$/),
  'preset-saved': page('proj_example', {}, presets, /^(Сохранить текущий вид как…|Save current view as…)$/, [/^(Название набора|Preset name)$/, 'Example'], /^(Сохранить|Save)$/),
  'preset-not-saved': page('proj_example', {errors: {saveFilterPreset: 'A filter preset named "Example" already exists'}}, presets,
    /^(Сохранить текущий вид как…|Save current view as…)$/, [/^(Название набора|Preset name)$/, 'Example'], /^(Сохранить|Save)$/),
  statuses: page('proj_example', {}, change),
  'statuses-loading': page('proj_example', {waits: 'statusOptions'}, change),
  'statuses-failed': page('proj_example', {errors: {statusOptions: 'Linear could not load valid statuses for this item'}}, change),
  'status-changed': page('proj_example', {}, change, /^Done$/),
  'status-not-changed': page('proj_example', {errors: {updateItemStatus: 'Linear could not update this item status'}}, change, /^Done$/),
  kanban: page('proj_example', {}, kanban),
  'kanban-loading': page('proj_example', {waits: 'statusOptions'}, kanban),
  'kanban-empty': page('proj_example', {list: 'empty'}, kanban),
  item: page('item/proj_example/linear/DEMO-1'),
  'item-plain': page('item/proj_example/linear/DEMO-2'),
  'item-failed': page('item/proj_example/linear/DEMO-1', {errors: {getItem: 'Linear could not load the requested item'}}),
  create: page('proj_example', {}, create, title),
  'create-github': page('proj_example', {tracker: 'github'}, create),
  'create-jira': page('proj_example', {tracker: 'jira'}, create),
  'create-labels': page('proj_example', {}, create, /^(Выбрано меток: 0|0 labels selected)$/),
  'create-priority': page('proj_example', {}, create, /^(Приоритет: Без приоритета|Priority: No priority)$/),
  'create-loading': page('proj_example', {waits: 'getCreateIssueContext'}, create),
  'create-context-failed': page('proj_example', {errors: {getCreateIssueContext: 'BB project was not found'}}, create),
  'create-unavailable': page('proj_example', {unavailable: 'Add a Linear personal API key for this BB project in Manage.'}, create),
  'create-options-failed': page('proj_example', {metadata: 'failed'}, create),
  'create-options-lost': page('proj_example', {errors: {getCreateIssueMetadata: 'offline'}}, create),
  'create-refused': page('proj_example', {errors: {createIssue: 'Linear could not create the issue. Linear rejected the new issue'}}, create, title, submit),
  'create-uncertain': page('proj_example', {errors: {
    createIssue: '[TASKBOARD_CREATE_OUTCOME_UNCERTAIN] Linear may have created the issue, but Taskboard could not confirm the response. Refresh the board and check for it before trying again.',
  }}, create, title, submit),
  'create-warned': page('proj_example', {warnings: ['GitHub created the issue without example.', 'GitHub created the issue but could not attach the selected milestone.']}, create, title, submit),
  manage: page(manage),
  'manage-github': page(manage, {tracker: 'github'}),
  'manage-github-none': page(manage, {tracker: 'github', config: {githubRepos: []}}),
  'manage-jira': page(manage, {tracker: 'jira', config: {jiraCredentialConfigured: false}}),
  'manage-no-projects': page('manage', {projects: 'none'}),
  'manage-failed': page(manage, {errors: {getProjectConfig: 'BB project was not found'}}),
  'connection-saved': page(manage, {}, [team, 'NEXT'], saveConnection),
  'connection-refused': page(manage, {errors: {saveProjectConfig: 'Linear team NEXT was not found'}}, [team, 'NEXT'], saveConnection),
  'connection-no-team': page(manage, {}, [team, ''], saveConnection),
  'connection-no-key': page(manage, {config: {linearCredentialConfigured: false}}, [team, 'NEXT'], saveConnection),
  'connection-removal': page(manage, {}, /^(Удалить ключ Linear|Remove Linear credential)$/),
  'connection-jira-token': page(manage, {tracker: 'jira'}, [/^(Адрес Jira|Jira site)$/, 'https://other.atlassian.net'], saveConnection),
  'connection-jira-address': page(manage, {tracker: 'jira'}, [/^(Адрес Jira|Jira site)$/, 'http://example.com'], saveConnection),
  'connection-jira-email': page(manage, {tracker: 'jira'}, [/^(Почта аккаунта Jira|Jira account email)$/, ''], saveConnection),
  'connection-jira-jql': page(manage, {tracker: 'jira'}, [/^(JQL для Jira|Jira JQL)$/, ''], saveConnection),
  'connection-jira-key': page(manage, {tracker: 'jira', config: {jiraCredentialConfigured: false}}, [/^(JQL для Jira|Jira JQL)$/, 'project = NEXT'], saveConnection),
  'preferences-saved': page(manage, {}, [order, 'Todo'], saveView),
  'preferences-repeated': page(manage, {}, [order, 'Todo\nTodo'], saveView),
  'preferences-none': page(manage, {}, [order, ''], saveView),
  'preferences-long': page(manage, {}, [order, 'x'.repeat(81)], saveView),
  'preset-renamed': page(manage, {}, [/^(Название набора Example one|Preset name for Example one)$/, 'Next'], /^(Сохранить название Example one|Save name for Example one)$/),
  'preset-unnamed': page(manage, {}, [/^(Название набора Example one|Preset name for Example one)$/, ' '], /^(Сохранить название Example one|Save name for Example one)$/),
  'preset-moved': page(manage, {}, /^(Опустить Example one ниже|Move Example one down)$/),
  'preset-raised': page(manage, {}, /^(Поднять Example two выше|Move Example two up)$/),
  'preset-not-moved': page(manage, {errors: {reorderFilterPresets: 'BB project was not found'}}, /^(Опустить Example one ниже|Move Example one down)$/),
  'preset-deleted': page(manage, {}, /^(Удалить Example one|Delete Example one)$/),
  'preset-not-deleted': page(manage, {errors: {deleteFilterPreset: 'Unknown filter preset: one'}}, /^(Удалить Example one|Delete Example one)$/),
  thread: on('thread'),
  'thread-no-project': on('new-thread', {project: null}),
  'new-thread': on('new-thread'),
  composer: on('composer', {text: 'Example prompt'}, /^(Создать задачу из текста|Create Taskboard issue)$/),
  'composer-empty': on('composer', {text: ''}),
  'composer-no-project': on('composer', {project: null, text: 'Example prompt'}),
  settings: on('settings'),
  credentials: on('credentials', {payload: credentials}),
  'credentials-draft': on('credentials', {payload: credentials}, [/^(Ключ API Linear|Linear API key)$/, 'example-key'], [/^(Токен API Jira|Jira API token)$/, 'example-token']),
  'credentials-removal': on('credentials', {payload: credentials}, /^(Удалить ключ Linear|Remove Linear credential)$/),
  'credentials-invalid': on('credentials', {payload: {}}),
};

const found = <T extends {id: string}>(list: readonly T[], id: string) => list.find(entry => entry.id === id)!;
export function openBoard(app: CapturedPluginApp, {surface, path, scene, payload, project, text}: Board) {
  const projectId = project === null ? null : 'proj_example';
  const props = {
    page: {subPath: path}, thread: {threadId: 'thr_example', params: null}, 'new-thread': {projectId}, composer: {}, settings: {},
    credentials: {interaction: {id: 'int_example', threadId: 'thr_example', title: 'Credentials', createdAt: 1, expiresAt: null, payload}, submit: async () => {}, cancel: async () => {}},
  }[surface];
  const slot = {
    page: () => app.navPanels[0]!, thread: () => found(app.threadPanelActions, 'taskboard-panel'), 'new-thread': () => app.newThreadPanelActions[0]!,
    composer: () => ({component: app.composerCustomizations[0]!.actions![0]!.component}), settings: () => found(app.settingsSections, 'connections'),
    credentials: () => app.pendingInteractions[0]!,
  }[surface]();
  const Header = app.navPanels[0]!.headerContent;
  const Body = slot.component as (props: object) => React.ReactNode;
  // The host draws the actions of the page above it.
  const component = () => <div data-bb-plugin="oxi-projects" className="h-screen">
    {surface === 'page' && Header ? <div className="flex justify-end p-2"><Header subPath={path}/></div> : null}
    <Body {...props}/>
  </div>;
  const board = new Set(boardMethods);
  return renderSlot({component} as never, {}, {
    context: {projectId, threadId: surface === 'page' ? null : 'thr_example'},
    composer: {text: text ?? ''},
    rpc: Object.fromEntries([...new Set([...methods, ...boardMethods])].map(method =>
      [method, async (input: unknown) => board.has(method) ? boardAnswer(scene, method, input) : answer({}, method, input)])),
  } as never);
}
