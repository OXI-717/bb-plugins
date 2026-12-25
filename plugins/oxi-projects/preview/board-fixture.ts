// Synthetic answers for the task board, its settings and the credential form.
const updated = (day: number) => `2026-12-${String(day).padStart(2, '0')}T10:00:00.000Z`;
const item = (key: string, status: string, stateCategory: string, more = {}) => ({
  bbProjectId: 'proj_example', source: 'linear', locator: key, key, title: `Example task ${key}`, description: 'Example description', url: 'https://example.com/task',
  status, stateCategory, priority: 'High', assignee: 'Example Person', project: 'Example project', labels: ['example'], updatedAt: updated(24), ...more,
});
const items = [
  item('DEMO-1', 'In Progress', 'in_progress'),
  item('DEMO-2', 'Todo', 'todo', {priority: null, assignee: null, project: null, labels: []}),
  item('DEMO-3', 'Backlog', 'backlog', {priority: 'Urgent', labels: ['constructor'], updatedAt: updated(2)}),
  item('DEMO-4', 'Done', 'done', {priority: 'Low'}),
  item('DEMO-5', 'Canceled', 'canceled', {priority: 'No priority'}),
];
const many = Array.from({length: 40}, (_, i) => item(`DEMO-${i + 10}`, 'Todo', 'todo'));
const options = [['s1', 'Todo', 'todo'], ['s2', 'In Progress', 'in_progress'], ['s3', 'Done', 'done']]
  .map(([id, name, stateCategory]) => ({id, name, stateCategory}));
const state = (more = {}) => ({
  version: 1, provider: 'linear', source: 'all', stateCategories: [], statuses: [], assignees: [], priorities: [], externalProjects: [], labels: [],
  query: '', view: 'list', collapsedGroups: {}, ...more,
});
const preset = (id: string, position: number, more = {}) => ({id, projectId: 'proj_example', name: `Example ${id}`, state: state(more), position});
const presets = [preset('one', 0), preset('two', 1, {provider: 'jira'}), preset('three', 2)];
const named = (...labels: string[]) => labels.map((label, i) => ({id: `${label}-${i}`, label}));
export const config = {
  projectId: 'proj_example', source: 'linear', linearTeamKey: 'DEMO', jiraBaseUrl: 'https://example.atlassian.net', jiraEmail: 'person@example.com', jiraJql: 'project = DEMO',
  githubRepos: ['org/site'], linearCredentialConfigured: true, jiraCredentialConfigured: true, sources: [{projectId: 'proj_example', source: 'linear', teamKey: 'DEMO', credentialConfigured: true}],
};
export const credentials = {
  projectId: 'proj_example', projectName: 'Example', linearTeamKey: 'DEMO', jiraBaseUrl: '', jiraEmail: '', linearCredentialConfigured: true, jiraCredentialConfigured: false,
};

/** `errors`: the text a method fails with. */
export type BoardScene = {
  tracker?: 'github' | 'linear' | 'jira'; list?: 'empty' | 'many'; projects?: 'none'; presets?: 'none'; unavailable?: string; metadata?: 'failed'; warnings?: string[];
  config?: Record<string, unknown>; errors?: Record<string, string>; waits?: string;
};

export function boardAnswer(scene: BoardScene, method: string, input: any): unknown {
  if (scene.waits === method) return new Promise(() => {});
  if (scene.errors?.[method]) throw new Error(scene.errors[method]);
  const source = scene.tracker ?? 'linear';
  switch (method) {
    case 'listProjects': return {projects: scene.projects ? [] : [{id: 'proj_example', name: 'Example'}, {id: 'proj_other', name: 'Example'}]};
    case 'threadProject': return {projectId: 'proj_example'};
    case 'listItems': return {items: scene.list === 'empty' ? [] : scene.list === 'many' ? many : items, providers: ['linear']};
    case 'getItem': return {item: input.locator === 'DEMO-2'
      ? {...items[1], description: '', comments: []}
      : {...items[0], comments: [{author: 'Example Person', body: 'Example comment', createdAt: updated(23)}]}};
    case 'statusOptions': return {options: options.map(o => ({...o, current: items.find(i => i.key === input.locator)?.status === o.name}))};
    case 'updateItemStatus': {
      const next = options.find(o => o.id === input.statusId)!;
      return {item: {...items.find(i => i.key === input.locator)!, status: next.name, stateCategory: next.stateCategory}};
    }
    case 'getProjectBoardSettings': return {settings: {
      projectId: 'proj_example', defaultView: 'list', enabledFilters: ['state', 'status', 'assignee', 'priority', 'project', 'labels'], statusOrder: ['In Progress', 'Todo', 'Backlog', 'Done', 'Canceled'],
    }};
    case 'saveProjectBoardSettings': return {settings: input};
    case 'getProjectConfig': return {config: {...config, source, ...scene.config}};
    case 'saveProjectConfig': return {config: {...config, source: input.source, linearTeamKey: input.linearTeamKey}};
    case 'listFilterPresets': return {presets: scene.presets ? [] : presets};
    case 'saveFilterPreset': {
      const saved = {...preset('saved', 0), ...presets.find(p => p.id === input.id), name: input.name};
      return {preset: {id: saved.id, projectId: saved.projectId, name: saved.name, position: saved.position}, presets: input.id ? presets.map(p => p.id === input.id ? saved : p) : [saved]};
    }
    case 'deleteFilterPreset': return {presets: presets.filter(p => p.id !== input.id).map((p, position) => ({...p, position}))};
    case 'reorderFilterPresets': return {presets: input.ids.map((id: string, position: number) => ({...presets.find(p => p.id === id)!, position}))};
    case 'getCreateIssueContext': return {context: {
      projectId: 'proj_example', projectName: 'Example', source, available: !scene.unavailable, message: scene.unavailable ?? null,
      destinationLabel: {github: 'Repository', linear: 'Team', jira: 'Project key'}[source], destinations: source === 'jira' ? [] : named('ONE', 'TWO'),
      defaultDestinationId: source === 'jira' ? null : 'ONE-0', allowsCustomDestination: source === 'jira', defaultIssueType: null,
    }};
    case 'getCreateIssueMetadata': return scene.metadata
      ? {ok: false, error: {code: 'metadata_unavailable', safeMessage: 'Linear could not load issue creation options. Check the connection and try again.'}}
      : {ok: true, connectorRevision: 1, metadata: {
        statusOptions: named('Todo'), assigneeOptions: named('Example Person'), priorityOptions: named('High'), labelOptions: named('example', 'second'), milestoneOptions: named('Example milestone'),
        issueTypeOptions: named('Task'), defaultStatusId: null, defaultIssueTypeId: null, supportsDueDate: true,
      }};
    case 'createIssue': return {item: items[0], warnings: scene.warnings ?? [], assigneeConfirmation: {confirmed: false}, mention: {provider: 'external-work-item', id: 'mention-1', label: 'DEMO-1'}};
    case 'status': case 'refresh': return {sources: [], itemCount: 0};
    default: throw new Error(`No synthetic answer for ${method}`);
  }
}
export const boardMethods = [
  'listProjects', 'threadProject', 'listItems', 'getItem', 'statusOptions', 'updateItemStatus', 'getProjectBoardSettings', 'saveProjectBoardSettings', 'getProjectConfig', 'saveProjectConfig',
  'listFilterPresets', 'saveFilterPreset', 'deleteFilterPreset', 'reorderFilterPresets', 'getCreateIssueContext', 'getCreateIssueMetadata', 'createIssue', 'status', 'refresh',
];
