// Every card the server can open, with synthetic data. Names a person entered are partly Russian,
// so a lost or translated name shows up. consent-ru.json holds the cards as the server built them
// before it knew a second language; card-language.test.mjs compares the Russian text with it.
import {setImmediate} from 'node:timers/promises';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';

export const context = {projectId: 'example-project', threadId: 'example-thread'};
const id = name => name.padEnd(26, 'a');
const home = ['', 'home', 'example'].join('/');
const names = {'example-project': 'Проект Ёж', 'p-one': 'Project One', 'p-two': 'Проект Два', 'p-three': 'Project Three'};
const machines = {'linux-server': 'Machine Linux', 'owner-max': 'Ноутбук Макс'};
const owner = {projectId: 'example-project', profile: 'default', label: 'Доступ владельца', hostId: 'owner-max', vaultId: id('critical'), vaultLabel: 'Сейф Ёж',
  authentication: 'desktop', accountId: 'example-account', requireApproval: true, desktopHosts: [{hostId: 'owner-max', opBinary: '/max/op'}], operations: []};
const agent = {projectId: 'example-project', profile: 'routine', label: 'Проект Ёж — ключи агентов', hostId: 'linux-server', vaultId: id('automation'), vaultLabel: 'Проект Ёж — Automation',
  opBinary: '/usr/bin/op', authentication: 'service-account', tokenSetting: 'projectServiceAccounts', requireApproval: false, allowAgentCommands: true, sessionHosts: {'linux-server': '/usr/bin/op'}, operations: []};
const intake = {...agent, profile: 'intake', label: 'Проект Ёж — приём ключей', requireApproval: true, allowAgentCommands: false};
const operation = {name: 'example-operation', label: 'Проверить сервер demo-7', purpose: 'Настроить сервер demo-7', argv: ['example-program'], references: {EXAMPLE_PASSWORD: 'op://example/server/password'},
  referenceLabels: {EXAMPLE_PASSWORD: {item: 'Запись demo-7', field: 'Пароль root'}}};
const plan = [{kind: 'same', a: {vaultId: id('critical'), item: 'Root 1'}, b: {vaultId: id('two'), item: 'Корень 2'}}, {kind: 'move', vaultId: id('critical'), item: 'Root 1', toVaultId: id('two')},
  {kind: 'archive', vaultId: id('two'), item: 'Old key'}, {kind: 'note', vaultId: id('critical'), item: 'Реестр', text: 'first line\n2. Forged step'}, {kind: 'delete-vault', vaultId: id('unused')}];
const files = [{file: home + '/work/app.env', title: 'App env', kind: 'env', vaultId: id('one'), vaultLabel: 'Project One'}, {file: home + '/work/id.key', title: 'Key', kind: 'document', vaultId: id('one'), vaultLabel: 'Project One'},
  {file: '/srv/б.env', title: 'B', kind: 'env', vaultId: id('two'), vaultLabel: 'Проект Два'}];
const keys = {SSHPASS: {item: 'Example root', field: 'password'}, API_KEY: {item: 'Ключ API', field: 'credential'}};
const argv = ['ssh', 'root@example.test', 'echo "готово 7"'];
const second = {...owner, projectId: 'p-one', vaultId: id('two'), vaultLabel: 'Project One'};
const exec = extra => h => h.behavior.callAgentTool('oxi_op_exec', {argv, keys, ...extra}, context);
const cli = (...args) => h => h.behavior.runCli(args, context);
const automate = (projects, ...extra) => cli('automate', '--projects', projects, '--profile', 'default', '--host', 'linux-server', '--session-hosts', JSON.stringify({'linux-server': '/usr/bin/op', 'owner-max': '/max/op'}), ...extra);
const migrate = (mode, ...extra) => cli('migrate', '--profile', 'default', '--mode', mode, '--plan', JSON.stringify(files), ...extra);
const setup = [owner, second, {...owner, projectId: 'p-two', vaultId: id('three')}];
const bare = route => ({...route, label: undefined, vaultLabel: undefined});

/** values: what the person decides about, in the order the purpose names it. */
export const scenarios = {
  'store password': {routes: [owner], open: h => h.behavior.callAgentTool('oxi_op_store', {title: 'Сервер demo-7', username: 'root'}, context)},
  'store fields': {routes: [bare(owner)], open: h => h.behavior.callAgentTool('oxi_op_store', {title: 'Ключ demo-7', category: 'API_CREDENTIAL', fields: [{id: 'credential'}, {id: 'second', section: 'custom'}]}, context)},
  'store agent key': {routes: [owner, intake], open: h => h.behavior.callAgentTool('oxi_op_store', {title: 'Ключ demo-7', profile: 'intake'}, context)},
  'nameless places': {routes: [bare(owner)], unnamed: true, open: h => h.behavior.callAgentTool('oxi_op_store', {title: 'Ключ demo-7'}, context)},
  'unavailable places': {routes: [bare(owner)], unavailable: true, open: h => h.behavior.callAgentTool('oxi_op_store', {title: 'Ключ demo-7'}, context)},
  'configured operation': {routes: [{...owner, operations: [operation]}], values: ['Настроить сервер demo-7'], open: cli('run', 'example-operation')},
  'operation without labels': {routes: [{...bare(owner), desktopHosts: undefined, hostId: 'linux-server', credentialHostId: 'owner-max', operations: [{...operation, label: undefined, purpose: undefined, referenceLabels: undefined}]}], values: ['example-operation', 'Ноутбук Макс'], open: cli('run', 'example-operation')},
  'connect': {routes: [owner], values: ['Проект Два'], open: cli('connect', '--project', 'p-two', '--profile', 'default')},
  'connect many': {routes: [owner], values: ['Project One', 'Общий сейф', 'Проект Два', 'Общий сейф', 'Project Three'], open: cli('connect-many', '--profile', 'default', '--projects', JSON.stringify([{projectId: 'p-one', vaultName: 'Общий сейф'}, {projectId: 'p-two', vaultName: 'Общий сейф'}, {projectId: 'p-three', existingVaultId: id('three')}]))},
  'automate one': {routes: setup, values: ['read_items', 'Machine Linux', '/usr/bin/op', 'Ноутбук Макс', '/max/op', 'read_items', 'write_items', 'share_items', 'Machine Linux'], open: automate('p-one')},
  'automate many with a term': {routes: setup, values: ['30d', 'read_items', 'Machine Linux', '/usr/bin/op', 'Ноутбук Макс', '/max/op', 'read_items', 'write_items', 'share_items', 'Machine Linux'], open: automate('p-one,p-two', '--expires-in', '30d')},
  'reissue': {routes: [...setup, {...agent, projectId: 'p-one', vaultId: id('old')}, {...intake, projectId: 'p-one', vaultId: id('old')}], values: ['read_items', 'Machine Linux', '/usr/bin/op', 'Ноутбук Макс', '/max/op', 'read_items', 'write_items', 'share_items', 'Machine Linux'], open: automate('p-one', '--reissue')},
  'overview': {routes: [bare(owner)], open: cli('overview', '--profile', 'default', '--registry', 'Реестр 7')},
  'tidy': {routes: [owner, second], values: ['Сейф Ёж', 'Root 1', 'Project One', 'Корень 2', 'Root 1', 'Сейф Ёж', 'Project One', 'Old key', 'Project One', 'Реестр', 'Сейф Ёж', '  | first line', '  | 2. Forged step', id('unused')], open: cli('tidy', '--profile', 'default', '--plan', JSON.stringify(plan))},
  'migrate import': {routes: [owner], values: ['Machine Linux', 'Ноутбук Макс', 'Project One', '~/work/app.env', '~/work/id.key', 'Проект Два', '/srv/б.env'], open: migrate('import')},
  'migrate reference': {routes: [owner], values: ['Machine Linux', 'Ноутбук Макс', 'op://', '~/moved', 'Project One', '~/work/app.env', '~/work/id.key', 'Проект Два', '/srv/б.env'], open: migrate('reference', '--archive-dir', home + '/moved')},
  'migrate reference without a folder': {routes: [owner], values: ['Machine Linux', 'Ноутбук Макс', 'op://', 'Project One', '~/work/app.env', '~/work/id.key', 'Проект Два', '/srv/б.env'], open: migrate('reference')},
  'one-time command': {routes: [owner], values: ['ssh root@example.test "echo \\"готово 7\\""', 'Machine Linux'], open: exec({profile: 'default'})},
  'emergency desktop command': {routes: [owner, agent], values: ['Проект Ёж — Automation', 'routine', 'ssh root@example.test "echo \\"готово 7\\""', 'Machine Linux', 'Ноутбук Макс'], open: exec({fallbackDesktop: true})},
  'emergency reserve command': {routes: [owner, bare(agent)], values: ['ssh root@example.test "echo \\"готово 7\\""', 'Machine Linux'], open: exec({useEmergencyReserve: true})},
  'inventory': {routes: [owner], open: cli('inventory', '--title', 'Реестр 7')},
  'check': {routes: [bare(owner)], open: cli('check')},
  'verify': {routes: [owner], open: cli('verify')},
  'approval test': {routes: [owner], open: h => h.behavior.callAgentTool('oxi_op_approval_test', {}, context)},
  'service health once': {routes: [intake], open: cli('service-health', '--profile', 'intake', '--budget', '1')},
  'service health twice': {routes: [bare(intake)], open: cli('service-health', '--profile', 'intake', '--budget', '2')},
  'display test': {routes: [bare(owner)], open: cli('display-test')},
};

export function serve(plugin, {routes, unnamed, unavailable, callHost}) {
  const missing = () => {throw new Error('unavailable');};
  const host = createFakePluginHost({
    pluginId: 'oxi-op',
    settings: {routes: JSON.stringify(routes), projectServiceAccounts: JSON.stringify({'example-project': {routine: 'synthetic-r', intake: 'synthetic-i'}})},
    sdk: {
      projects: {get: async ({projectId}) => unavailable ? missing() : ({id: projectId, name: unnamed ? ' ' : names[projectId]})},
      threads: {get: async ({threadId}) => unavailable ? missing() : ({id: threadId, projectId: context.projectId, title: unnamed ? '' : 'Настройка demo-7', environmentId: 'example-env', originPluginId: null}), send: async () => ({delivery: 'sent'}), interactions: {list: async () => []}},
      environments: {get: async ({environmentId}) => ({id: environmentId, hostId: 'linux-server', path: '/work/example'})},
      hosts: {get: async ({hostId}) => ({id: hostId, name: unnamed || unavailable ? ' ' : machines[hostId], status: 'connected'})},
      plugins: {callRpc: async () => {throw new Error('push-notifications is not installed');}},
    },
    experimental_callHostRpc: callHost ?? (({method}) => {
      if (method === 'programAvailable') return {available: true};
      if (method === 'exec') throw new Error('[account-reserve-protected] reserved');
      return {completed: true};
    }),
  });
  plugin(host.bb);
  return host.harness;
}
/** Open one card and return it with the work that waits for it. */
export async function open(plugin, scenario) {
  const h = serve(plugin, scenario);
  let done;
  const work = Promise.resolve(scenario.open(h)).then(result => {done = result;}, error => {done = error;});
  while (!h.inspection.pendingInteractions.length && done === undefined) await setImmediate();
  const card = h.inspection.pendingInteractions[0];
  if (!card) throw new Error('no card: ' + (done?.message ?? JSON.stringify(done)));
  return {h, card, work, result: () => done};
}
