// Every panel and state with texts in two languages, over synthetic answers.
import type {ReactElement} from 'react';
import {ProjectAnalysis} from '../autopilot/project-analysis';
import {CatalogDrift} from '../catalog-view';
import {MachineHeaderMark, MachineMarksSettings} from '../machine-marks-view';
import {MemorySettings} from '../memory-settings';
import {ProjectRefresh} from '../project-refresh';
import {ProjectTaskLink} from '../task-links-view';
import {TaskNotesView} from '../tasknotes-view';
import {ThreadProjectBoundary} from '../thread-project-boundary';
import {WorkActions} from '../work-actions';
import {CatalogSettings, WorkspaceFrame} from '../workspace-view';
import {cases, memoryStates, type Scene} from './language-fixture';

/** `press`: the buttons to press one after another, in either language. */
export type Shown = {scene: Scene; element: ReactElement; press: RegExp[]};
const project = 'proj_example';
const workspace = <WorkspaceFrame projectId={project}><p>Board</p></WorkspaceFrame>;
const settings = <CatalogSettings projectId={project}/>;
const work = <WorkActions reference={{projectId: project, source: 'github', kind: 'pr', locator: 'org/site#1'}}/>;
const panel = <ProjectRefresh projectId={project}/>;
const boundary = <ThreadProjectBoundary threadId="thr_example" fallbackProjectId={null}>{() => null}</ThreadProjectBoundary>;
const show = (element: ReactElement, scene: Scene = {}, ...press: RegExp[]): Shown => ({element, scene, press});

const tab = {autopilot: /^(Автопилот|Autopilot)$/, prs: /^PRs?$/, control: /^(Контроль|Checks)$/, issues: /^GitHub Issues$/, notes: /^TaskNotes$/};
const plan = /^(Изменить последовательность и модели|Change the order and the models)$/;
const prepare = /^(Подготовить тред|Prepare thread)$/;

export const scenes: Record<string, Shown> = {
  ...Object.fromEntries(Object.keys(cases).map(name => [`autopilot-${name}`, show(workspace, {autopilot: name}, tab.autopilot)])),
  'autopilot-plan': show(workspace, {autopilot: 'launched'}, tab.autopilot, plan),
  'autopilot-plan-saved': show(workspace, {autopilot: 'launched'}, tab.autopilot, plan, /^(Сохранить в автопилот|Save to the autopilot)$/),
  'autopilot-chat': show(workspace, {autopilot: 'launched'}, tab.autopilot, /^(Показать итог|Show the summary)$/),
  'autopilot-chat-failed': show(workspace, {autopilot: 'launched', fail: ['chatContext']}, tab.autopilot, /^(Показать итог|Show the summary)$/),
  'autopilot-analysis': show(workspace, {autopilot: 'signals', draft: true}, tab.autopilot, /^(Разобрать проблемы с агентом|Analyse the problems with an agent)$/),
  'autopilot-failed': show(workspace, {fail: ['autopilot_status']}, tab.autopilot),
  'autopilot-not-linked': show(workspace, {connections: 'none'}, tab.autopilot),
  analysis: show(<ProjectAnalysis sourceId="example" project="example"/>),
  'analysis-failed': show(<ProjectAnalysis sourceId="example" project="example"/>, {fail: ['resolveAutopilotProject']}),
  prs: show(workspace, {}, tab.prs),
  'prs-open': show(workspace, {draft: true}, tab.prs, /^#1 /),
  'prs-reviewed': show(workspace, {}, tab.prs, /^#2 /),
  'prs-unreadable': show(workspace, {fail: ['github_read']}, tab.prs, /^#1 /),
  'prs-empty': show(workspace, {list: 'empty'}, tab.prs),
  'prs-partial': show(workspace, {list: 'partial'}, tab.prs),
  'prs-failed': show(workspace, {list: 'error'}, tab.prs),
  'prs-none': show(workspace, {connections: 'none'}, tab.prs),
  issues: show(workspace, {}, tab.issues),
  notes: show(workspace, {}, tab.notes, /Example own\.md/),
  'notes-described': show(workspace, {}, tab.notes, /Example plain\.md/),
  'notes-empty': show(workspace, {notes: 'empty'}, tab.notes),
  'notes-skipped': show(workspace, {notes: 'skipped'}, tab.notes),
  'notes-failed': show(workspace, {notes: 'error'}, tab.notes),
  'notes-unreadable': show(workspace, {fail: ['notesRead']}, tab.notes, /Example own\.md/),
  'notes-off': show(<TaskNotesView projectId={project} connections={[]}/>),
  control: show(workspace, {}, tab.control),
  'control-ok': show(workspace, {control: 'ok'}, tab.control),
  'control-attention': show(workspace, {control: 'attention'}, tab.control),
  'control-unavailable': show(workspace, {control: 'unavailable'}, tab.control),
  connections: show(settings),
  'connections-edit': show(settings, {}, /^(Настроить|Configure)$/),
  'connections-saved': show(settings, {}, /^(Настроить|Configure)$/, /^(Сохранить проект|Save project)$/),
  'connections-new': show(settings, {}, /^(Добавить подключение|Add connection)$/, /^(Добавить репозиторий|Add repository)$/, /^(Сохранить проект|Save project)$/),
  'connections-notes': show(settings, {}, /^Example notes · /),
  'connections-failed': show(settings, {fail: ['github_catalog', 'workspaceHosts']}),
  ...Object.fromEntries(Object.keys(memoryStates).map(name => [`memory-${name}`, show(<MemorySettings projectId={project}/>, {memory: name})])),
  'memory-conflict': show(<MemorySettings projectId={project}/>, {}, /^(Сохранить привязку|Save link)$/),
  'memory-synced': show(<MemorySettings projectId={project}/>, {}, /^(Синхронизировать список из волта|Sync the list from the vault)$/),
  'memory-not-synced': show(<MemorySettings projectId={project}/>, {memory: 'no-catalog'}, /^(Синхронизировать список из волта|Sync the list from the vault)$/),
  'memory-off': show(<MemorySettings projectId={project}/>, {fail: ['memoryInspect']}),
  'drift-none': show(<CatalogDrift projectId={project}/>, {findings: 'none'}),
  'drift-failed': show(<CatalogDrift projectId={project}/>, {findings: 'error'}),
  machines: show(<MachineMarksSettings/>),
  'machines-saved': show(<MachineMarksSettings/>, {}, /^(Сохранить значки|Save icons)$/),
  'machines-not-saved': show(<MachineMarksSettings/>, {fail: ['machineMarksSave']}, /^(Сохранить значки|Save icons)$/),
  'machines-damaged': show(<MachineMarksSettings/>, {marks: 'damaged'}),
  'machines-failed': show(<MachineMarksSettings/>, {marks: 'error'}),
  'machine-mark': show(<><MachineHeaderMark threadId="thr_known" projectId={project} isCompactViewport={false}/><MachineHeaderMark threadId="thr_example" projectId={project} isCompactViewport={false}/></>),
  'machine-mark-failed': show(<MachineHeaderMark threadId="thr_example" projectId={project} isCompactViewport={false}/>, {fail: ['machineMarkThread']}),
  work: show(work, {}, /^(Привязать текущий тред|Link the current thread)$/),
  'work-draft': show(work, {draft: true}, prepare),
  'work-blocked': show(work, {fail: ['prepareWork']}, prepare),
  refresh: show(panel),
  'refresh-empty': show(panel, {sources: 'none'}),
  'refresh-failed': show(panel, {sources: 'failed'}),
  'task-link': show(<ProjectTaskLink source="" attributes={{project, source: 'github', locator: encodeURIComponent('org/site#1')}} {...{} as {threadId: string}}/>, {}, /org\/site#1/),
  'thread-loading': show(boundary, {thread: 'loading'}),
  'thread-federated': show(boundary, {thread: 'federated'}),
};
