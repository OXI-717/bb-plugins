/** Interactive visual preview of the real settings page for the owner actions:
 * releasing one uncertain lease and editing the callers of one executor.
 * Synthetic state only; no Pooler, BB server, provider or account is contacted.
 * The scenario is chosen by the URL hash, for example `#release`. */
import {loadPluginApp, renderSlot} from '@get-bb/plugin-sdk/testing/app';
import {DEFAULT_ACCOUNT_POOL_CONFIG} from '../src/contracts';
import {diffCallers, type NativeCallersUpdateInput, type NativeExecutorCallers, type NativeLeaseDetail,
  type NativeReleaseUncertainInput} from '../src/native-management-wire';

const scenario = window.location.hash.slice(1) || 'banner';
const revision = (seed: string) => seed.repeat(64).slice(0, 64);
const leases: NativeLeaseDetail[] = [
  {leaseId: '11111111-1111-4111-8111-111111111111', accountId: 'example-subscription', accountLabel: 'person@example.com',
    executorId: 'example-server', executorHostId: 'example-host', kind: 'task', phase: 'uncertain',
    caller: {hostId: 'example-laptop', projectId: 'example-project', threadId: 'example-thread'},
    ageMs: 47 * 60_000, reason: 'host-unavailable', revision: revision('a')},
  {leaseId: '22222222-2222-4222-8222-222222222222', accountId: 'example-subscription', accountLabel: 'person@example.com',
    executorId: 'example-server', executorHostId: 'example-host', kind: 'task', phase: 'uncertain',
    caller: {hostId: 'external_example-launcher', projectId: 'example-project', purpose: 'autopilot'},
    ageMs: 95_000, reason: 'unit-active', live: 'unit-active', revision: revision('b')},
  ...(scenario.startsWith('places') ? [{leaseId: '33333333-3333-4333-8333-333333333333', accountId: 'example-subscription', accountLabel: 'person@example.com',
    executorId: 'example-notebook', executorHostId: 'example-laptop', kind: 'task' as const, phase: 'uncertain' as const,
    caller: {hostId: 'example-laptop', projectId: 'example-project', threadId: 'other-thread'},
    ageMs: 6 * 3_600_000, reason: 'host-unavailable' as const, revision: revision('9')}] : []),
];
const callers: NativeExecutorCallers = {accountId: 'example-subscription', executorId: 'example-server', hostId: 'example-host',
  callerIds: ['example-laptop', 'example-host', 'external_example-launcher'], catalogCallerIds: ['example-host'],
  leases: scenario === 'callers-busy' ? {active: 1, queued: 2, uncertain: 0} : {active: 0, queued: 0, uncertain: 0}, revision: revision('c')};
const providers = ['claude', 'codex', 'kimi', 'zai', 'opencode-go', 'neuraldeep', 'agy', 'cursor', 'devin', 'grok'] as const;
const status = () => ({
  route: '/api/v1/plugins/account-pool/http', enabledAccountCount: 0, inFlight: 0, accepting: true,
  hosts: [{hostId: 'example-host', hostName: 'Пример сервера', mintedAt: 1, lastUsedAt: 2},
    {hostId: 'example-laptop', hostName: 'Пример ноутбука', mintedAt: 1, lastUsedAt: 2}],
  accounts: [], activeAccounts: Object.fromEntries(providers.map(id => [id, null])),
  routing: Object.fromEntries(providers.map(id => [id, true])),
  uncertainNativeLeases: scenario.startsWith('callers') ? [] : leases.map(lease => ({leaseId: lease.leaseId, executorId: lease.executorId,
    kind: lease.kind, ageMs: lease.ageMs, reason: lease.reason})),
});
const rpc = {
  'status.get': status,
  'config.get': () => DEFAULT_ACCOUNT_POOL_CONFIG,
  'projects.list': () => [{id: 'example-project', name: 'Пример проекта'}],
  'native.accounts': () => ({managed: true, selectionRevision: revision('d'), accounts: [{
    accountId: 'example-subscription', label: 'person@example.com', role: 'primary', priority: 1,
    projects: {onlySelected: true, rules: [{projectId: 'example-project', role: 'primary'}]},
    projectsRevision: revision('e'), mixedProjects: false,
    executors: [{id: 'example-server', hostId: 'example-host', enabled: true, autopilotAllowed: true},
      ...(scenario.startsWith('places') ? [{id: 'example-notebook', hostId: 'example-laptop', enabled: true, autopilotAllowed: true}] : [])],
    active: callers.leases.active, queued: callers.leases.queued, uncertain: scenario.startsWith('callers') ? 0 : leases.length, maxConcurrentSessions: scenario === 'places' ? 8 : scenario === 'places-full' ? 3 : 2,
  }]}),
  'native.updateAccount': () => null,
  'native.checkStopped': ({leaseId}: {leaseId: string}) => ({state: 'kept', reason: leases.find(lease => lease.leaseId === leaseId)?.reason}),
  'native.leaseDetail': ({leaseId}: {leaseId: string}) => leases.find(lease => lease.leaseId === leaseId) ?? null,
  'native.releaseUncertain': ({leaseId}: NativeReleaseUncertainInput) => {
    if (scenario === 'refused') {
      leases[0] = {...leases[0]!, live: 'owner-contact'};
      return {state: 'refused', code: 'process-alive', live: 'owner-contact'};
    }
    leases.splice(leases.findIndex(lease => lease.leaseId === leaseId), 1);
    return {state: 'released', mode: 'emergency'};
  },
  'native.executorCallers': () => callers,
  'native.updateCallers': (input: NativeCallersUpdateInput) => {
    if (scenario === 'callers-conflict') return {state: 'refused', code: 'executor-changed'};
    if (scenario === 'callers-ambiguous') return {state: 'refused', code: 'callers-ambiguous'};
    const task = diffCallers(callers.callerIds, input.callerIds), catalog = diffCallers(callers.catalogCallerIds, input.catalogCallerIds);
    Object.assign(callers, {callerIds: input.callerIds, catalogCallerIds: input.catalogCallerIds, revision: revision('f')});
    return {state: 'saved', callers, added: {callerIds: task.added, catalogCallerIds: catalog.added},
      removed: {callerIds: task.removed, catalogCallerIds: catalog.removed}};
  },
};

// The page is driven the way a person would drive it, so every screenshot shows a reachable state.
const settle = () => new Promise(resolve => setTimeout(resolve, 150));
async function find(label: string, root: ParentNode = document) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const match = [...root.querySelectorAll<HTMLElement>('button,input')].find(element =>
      element.getAttribute('aria-label') === label || element.textContent?.trim() === label);
    if (match) return match;
    await settle();
  }
  throw Error(`Preview control not found: ${label}`);
}
const click = async (label: string) => { (await find(label)).click(); await settle(); };
async function type(label: string, value: string) {
  const input = await find(label) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', {bubbles: true}));
  await settle();
}

const app = await loadPluginApp(() => import('../app'));
const mount = document.getElementById('root')!;
renderSlot(app.settingsSections[0]!, {}, {rpc: rpc as never, openUrl: () => true, container: mount} as never);
if (scenario === 'release' || scenario === 'refused')
  await click('Освободить без подтверждения остановки: example-server');
if (scenario === 'refused') await click('Освободить этот допуск');
if (scenario === 'live')
  (await (async () => { await find('Освободить без подтверждения остановки: example-server');
    return [...document.querySelectorAll<HTMLElement>('button')].filter(button => button.getAttribute('aria-label') === 'Освободить без подтверждения остановки: example-server')[1]!; })()).click();
if (scenario.startsWith('places')) {
  await click('Открыть person@example.com');
  document.querySelector('[aria-label="Зависшие места"]')?.scrollIntoView({block: 'center'});
}
if (scenario.startsWith('callers')) {
  await click('Открыть person@example.com');
  await click('Кто может запускать');
  if (scenario !== 'callers-busy') {
    await type('Новая запись: Запуск задач', 'example-workstation');
    (await find('Добавить')).click();
    await settle();
    await click('Убрать example-host: Каталог моделей');
    if (scenario === 'callers-invalid') { await type('Новая запись: Запуск задач', 'не идентификатор'); (await find('Добавить')).click(); }
    if (scenario === 'callers-conflict' || scenario === 'callers-ambiguous' || scenario === 'callers-saved') await click('Сохранить списки');
  }
  document.getElementById('pool-native-callers-example-server')?.scrollIntoView({block: 'center'});
}
document.body.dataset.previewReady = scenario;
