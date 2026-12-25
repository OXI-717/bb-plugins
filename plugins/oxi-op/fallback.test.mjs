// Emergency manual access: a person approves one command with agent keys on the owner machine while
// the service account is blocked. Commands and key reads run for real against a stand-in op.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate, setTimeout as delay} from 'node:timers/promises';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import {experimental_createHostEntryHarness} from '@get-bb/plugin-sdk/testing/host';
import plugin from './dist/test/server.js';
import {fallbackRoute} from './dist/test/fallback.js';

const project = 'example-project', foreign = 'other-project';
const context = {projectId: project, threadId: 'example-thread'};
const secret = 'synthetic-secret-automation';
const token = 'synthetic-token-reader';
const sensitive = /synthetic-(?:secret|token)/;
const digest = text => createHash('sha256').update(text).digest('hex');

const agentRoute = (binary, changes = {}) => ({
  projectId: project, profile: 'routine', label: 'Agent keys', hostId: 'session-machine', hostLabel: 'Agent host', vaultId: 'automation-vault', vaultLabel: 'Example — Automation',
  opBinary: join(binary, 'agent-op'), authentication: 'service-account', tokenSetting: 'projectServiceAccounts', requireApproval: false, allowAgentCommands: true,
  sessionHosts: {'session-machine': join(binary, 'agent-op')}, operations: [], ...changes,
});
const ownerRoute = (binary, changes = {}) => ({
  projectId: project, profile: 'default', label: 'Example owner', hostId: 'session-machine', vaultId: 'critical-vault', vaultLabel: 'Example critical',
  authentication: 'desktop', accountId: 'example-account', requireApproval: true,
  desktopHosts: [{hostId: 'owner-air', opBinary: join(binary, 'air-op')}, {hostId: 'owner-max', opBinary: join(binary, 'max-op')}],
  operations: [{name: 'critical-operation', argv: ['true'], references: {K: 'op://critical-vault/Root/password'}}], ...changes,
});
const usual = dir => [agentRoute(dir), ownerRoute(dir)];

let copies = 0;
async function stand(t, {routes = usual, settings = {}, offline = ['owner-air'], reply, lookup, origin = null} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'oxi-op-fallback-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  // Every machine has its own op, so the log shows which one was started and with which token.
  for (const name of ['agent-op', 'air-op', 'max-op']) await writeFile(join(dir, name), `#!/bin/sh
dir=$(dirname "$0")
printf '%s|%s|%s\\n' ${name} "$OP_SERVICE_ACCOUNT_TOKEN" "$*" >> "$dir/calls"
if [ ${name} = agent-op ] && [ -e "$dir/limited" ]; then echo '[ERROR] (429) Too Many Requests' >&2; exit 1; fi
cat "$dir/item"
`, {mode: 0o700});
  await mkdir(join(dir, 'work'));
  await writeFile(join(dir, 'item'), JSON.stringify({fields: [{label: 'credential', value: secret}]}));
  const machines = new Map(), rpc = [], down = new Set(offline);
  const machine = async id => {
    if (!machines.has(id)) {
      const {default: entry} = await import('./dist/test/host.js?fallback=' + ++copies);
      const harness = experimental_createHostEntryHarness(entry);
      t.after(() => harness.experimental_dispose());
      machines.set(id, harness);
    }
    return machines.get(id);
  };
  const host = createFakePluginHost({
    pluginId: 'oxi-op',
    settings: {routes: JSON.stringify(routes(dir)), projectServiceAccounts: JSON.stringify({[project]: {routine: token, second: token, intake: token}}), ...settings},
    sdk: {
      projects: {get: async ({projectId}) => ({id: projectId, name: 'Example'})},
      threads: {get: async ({threadId}) => ({id: threadId, projectId: project, title: 'Example', environmentId: 'example-env', originKind: null, originPluginId: origin}), send: async () => ({delivery: 'sent'})},
      environments: {get: async ({environmentId}) => ({id: environmentId, hostId: 'session-machine', path: join(dir, 'work')})},
      hosts: {get: async ({hostId, signal}) => lookup?.(hostId, signal) ?? ({id: hostId, name: 'Machine ' + hostId, status: down.has(hostId) ? 'disconnected' : 'connected'})},
      plugins: {callRpc: async () => {throw new Error('push-notifications is not installed');}},
    },
    experimental_callHostRpc: async call => {
      rpc.push({method: call.method, hostId: call.hostId, input: structuredClone(call.input)});
      const answer = await reply?.(call);
      if (answer) return answer;
      return (await machine(call.hostId)).experimental_call(call.method, call.input, {signal: call.signal})
        .catch(error => {throw new Error('Host call failed: ' + error.message);});
    },
  });
  // The server's own copy of the values it received, to see that it is emptied after use.
  // Calls the server tried to make are listed too: the fake host itself stops those with an aborted signal.
  const held = [], attempted = [];
  plugin({...host.bb, hosts: {...host.bb.hosts, experimental_client: options => {
    const client = host.bb.hosts.experimental_client(options);
    return {...client, call: async (method, ...rest) => {
      attempted.push(method);
      const answer = await client.call(method, ...rest);
      if (method === 'resolveKeys') held.push(answer.bindings);
      return answer;
    }};
  }}});
  t.after(() => host.harness.lifecycle.dispose());
  const h = host.harness;
  const cards = () => h.inspection.pendingInteractions;
  const command = {argv: ['/bin/sh', '-c', 'printf %s "$API_KEY" | sha256sum; printf %s "$API_KEY"'], keys: {API_KEY: {item: 'Example API', field: 'credential'}}};
  const start = (input = {}, signal) => h.behavior.callAgentTool('oxi_op_exec', {...command, fallbackDesktop: true, ...input}, {...context, signal});
  const cli = (extra = [], argv = command.argv, signal) => h.behavior.runCli(['exec', '--argv', JSON.stringify(argv), '--keys', JSON.stringify(command.keys), ...extra], {...context, signal});
  return {
    h, dir, rpc, down, held, attempted, cards, start, cli, bb: host.bb,
    methods: () => rpc.map(call => call.method).filter(name => !['clearCache', 'cacheStatus'].includes(name)),
    ops: async () => existsSync(join(dir, 'calls')) ? (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n') : [],
    async card(work) {
      let settled = false;
      work.then(() => {settled = true;}, () => {settled = true;});
      while (!cards().length && !settled) await setImmediate();
      assert.equal(cards().length, 1, 'expected a card, got ' + (settled ? JSON.stringify(await work.catch(error => error.message)) : 'none'));
      return cards()[0];
    },
    async approve(work, before) {
      const form = await this.card(work);
      await before?.();
      h.behavior.submitInteraction(form.id, {approved: true});
      return JSON.parse(await work);
    },
    /** Refused before a card, a key read or a command. */
    async refused(input, code) {
      let text;
      const work = start(input).then(result => {text = result;});
      while (text === undefined && !cards().length) await setImmediate();
      for (const card of cards()) h.behavior.cancelInteraction(card.id);
      await work;
      assert(!text.startsWith('Cancelled'), 'a card was shown');
      const answer = JSON.parse(text);
      assert.equal(answer.completed, false);
      assert.equal(answer.code, code);
      assert.equal(cards().length, 0, 'no card');
      assert(!this.methods().some(name => name !== 'programAvailable'), 'no key read and no command: ' + this.methods());
      assert.deepEqual(await this.ops(), []);
      return answer;
    },
    limit: () => writeFile(join(dir, 'limited'), ''),
    report: async () => JSON.parse((await h.behavior.runCli(['diagnose', '--profile', 'routine'], context)).stdout),
    history: async () => JSON.parse(await h.behavior.callAgentTool('oxi_op_history', {}, context)),
  };
}

test('approved emergency access reads the automation vault on the owner machine and runs on the session machine', async t => {
  const s = await stand(t);
  const work = s.start();
  const form = await s.card(work);
  assert.deepEqual(s.methods(), ['programAvailable'], 'nothing else runs before the card');
  const {payload} = form;
  assert.match(form.title, /^Аварийный доступ \/ Emergency access: Example API/);
  assert.match(payload.title, /Аварийный ручной доступ/);
  const lines = payload.purpose.split('\n');
  assert.equal(lines[0], 'Аварийный ручной доступ через 1Password Desktop / Touch ID к сейфу автоматизации «Example — Automation» (профиль routine).');
  assert(lines.includes('Команда целиком: ' + String.raw`/bin/sh -c "printf %s \"$API_KEY\" | sha256sum; printf %s \"$API_KEY\""`), payload.purpose);
  assert(lines.includes('Выполнится на: Machine session-machine'));
  assert(lines.includes('Авторизация 1Password: Machine owner-max'));
  assert.deepEqual(payload.secrets, [{variable: 'API_KEY', item: 'Example API', field: 'credential'}]);
  assert.equal(payload.vaultId, 'automation-vault');
  assert.equal(payload.vaultLabel, 'Example — Automation');
  assert.equal(payload.hostId, 'owner-max');
  assert.equal(payload.profile, 'routine');
  assert(!JSON.stringify(form).includes('critical'), 'the critical vault is not part of this access');

  const result = await s.approve(work);
  assert.equal(result.exitCode, 0);
  assert.equal(result.output.slice(0, 64), digest(secret), 'the command got the key of the automation vault');
  assert(result.output.includes('<concealed>') && !sensitive.test(JSON.stringify(result)));
  assert.deepEqual(s.rpc.map(call => [call.method, call.hostId]), [['programAvailable', 'session-machine'], ['resolveKeys', 'owner-max'], ['execResolved', 'session-machine']]);
  assert.deepEqual(s.rpc[1].input.route, {
    projectId: project, profile: 'routine', label: 'Example owner', hostId: 'session-machine', credentialHostId: 'owner-max',
    vaultId: 'automation-vault', vaultLabel: 'Example — Automation', opBinary: join(s.dir, 'max-op'), authentication: 'desktop', accountId: 'example-account',
    requireApproval: true, allowAgentCommands: false, operations: [],
  });
  assert.deepEqual(await s.ops(), ['max-op||--account example-account item get Example API --vault automation-vault --reveal --format=json']);
});

test('the owner machine and its broker come from the default route, whichever way it names them', async t => {
  for (const [changes, expected] of [
    [{desktopHosts: undefined, credentialHostId: 'owner-max', opBinary: '/max/op', opBroker: '/run/broker.sock', hostLabel: 'Owner label'},
      {credentialHostId: 'owner-max', opBinary: '/max/op', opBroker: '/run/broker.sock', hostLabel: 'Owner label'}],
    [{desktopHosts: [{hostId: 'owner-max', opBinary: '/max/op', opBroker: '/run/broker.sock'}]},
      {credentialHostId: 'owner-max', opBinary: '/max/op', opBroker: '/run/broker.sock', hostLabel: undefined}],
  ]) {
    const s = await stand(t, {routes: dir => [agentRoute(dir), ownerRoute(dir, changes)], reply: ({method}) => method === 'resolveKeys' ? {bindings: {API_KEY: secret}} : undefined});
    await s.approve(s.start());
    const read = s.rpc.find(call => call.method === 'resolveKeys');
    assert.equal(read.hostId, 'owner-max');
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map(name => [name, read.input.route[name]])), expected);
    assert.equal(read.input.route.vaultId, 'automation-vault');
  }
});

test('emergency access works with a used-up budget and changes neither the budget nor the keys in memory', async t => {
  const s = await stand(t, {settings: {projectDailyUpstreamHardLimit: 1}});
  assert.equal((await s.h.behavior.callAgentTool('oxi_op_exec', {argv: ['true'], keys: {K: {item: 'Warm', field: 'credential'}}}, context).then(JSON.parse)).upstreamCalls, 1);
  const before = await s.report();
  assert.deepEqual([before.budget24h.projectUpstreamCalls24h, before.budget24h.state, before.cache.entriesCount], [1, 'exceeded', 1]);
  const result = await s.approve(s.start());
  assert.equal(result.exitCode, 0);
  assert(!('upstreamCalls' in result) && !('cache' in result));
  const after = await s.report();
  assert.deepEqual(after.budget24h, before.budget24h);
  assert.deepEqual(after.cache, before.cache);
  // The value was not kept: the ordinary command still has to read it and is still refused.
  assert.equal(JSON.parse(await s.start({fallbackDesktop: false})).code, 'project-budget-exceeded');
  assert.equal((await s.ops()).filter(line => line.startsWith('agent-op')).length, 1);
  // And it is read again for the next approval.
  await s.approve(s.start());
  assert.equal((await s.ops()).filter(line => line.startsWith('max-op')).length, 2);
});

test('emergency desktop access works without any shared budget left and costs none', async t => {
  const minute = Math.floor(Date.now() / 60_000);
  for (const calls of [800, 900, 1200]) {
    const s = await stand(t);
    await s.bb.storage.kv.set('upstream-calls', ['third-project']);
    await s.bb.storage.kv.set('upstream-calls:third-project', [[minute, calls]]);
    const before = (await s.report()).budget24h;
    assert.deepEqual([before.totalUpstreamCalls24h, before.totalAvailableForNormal], [calls, 0]);
    assert.equal(JSON.parse(await s.start({fallbackDesktop: false})).code, calls < 900 ? 'account-reserve-protected' : 'account-budget-exceeded');
    assert.equal(s.cards().length, 0, 'a refusal opens no card');
    assert.equal((await s.approve(s.start())).exitCode, 0);
    assert.deepEqual((await s.report()).budget24h, before);
    assert((await s.ops()).every(line => line.startsWith('max-op||')));
  }
});

test('a rate limit or a used-up budget never opens a card by itself', async t => {
  const limited = await stand(t);
  await limited.limit();
  assert.equal(JSON.parse(await limited.start({fallbackDesktop: false})).code, 'op-rate-limited');
  assert.equal((await limited.cli()).exitCode, 1);
  const spent = await stand(t, {settings: {projectDailyUpstreamHardLimit: 1}});
  await spent.h.behavior.callAgentTool('oxi_op_exec', {argv: ['true'], keys: {K: {item: 'Warm', field: 'credential'}}}, context);
  assert.equal(JSON.parse(await spent.start({fallbackDesktop: undefined})).code, 'project-budget-exceeded');
  assert.match((await spent.cli()).stderr, /project-budget-exceeded/);
  for (const s of [limited, spent]) {
    assert.equal(s.cards().length, 0);
    assert(!s.methods().includes('resolveKeys'));
    assert((await s.ops()).every(line => line.startsWith('agent-op|' + token)));
    assert((await s.history()).every(row => !('fallbackDesktop' in row)));
  }
  // Only the explicit request reaches the owner machine.
  assert.equal((await limited.approve(limited.start())).exitCode, 0);
});

test('emergency access needs an approved desktop default route of the same project', async t => {
  for (const [name, own] of [
    ['none', () => []],
    ['another profile', dir => [ownerRoute(dir, {profile: 'admin'})]],
    ['two', dir => [ownerRoute(dir), ownerRoute(dir)]],
    ['no approval', dir => [ownerRoute(dir, {requireApproval: false, desktopHosts: undefined})]],
    ['service account with approval', dir => [agentRoute(dir, {profile: 'default', vaultId: 'critical-vault', requireApproval: true, allowAgentCommands: false})]],
    ['service account', dir => [agentRoute(dir, {profile: 'default', vaultId: 'critical-vault'})]],
  ]) await t.test(name, async t => {
    const s = await stand(t, {routes: dir => [ownerRoute(dir, {projectId: foreign, vaultId: 'foreign-vault'}), agentRoute(dir), ...own(dir)]});
    const answer = await s.refused({}, 'fallback-not-configured');
    assert.match(answer.message, /default/);
    assert(!answer.message.includes(foreign));
  });
});

test('an own default route is used even when another project is listed first', async t => {
  const s = await stand(t, {routes: dir => [
    ownerRoute(dir, {projectId: foreign, vaultId: 'foreign-vault', accountId: 'foreign-account'}),
    agentRoute(dir, {projectId: foreign, vaultId: 'foreign-automation'}), ...usual(dir)]});
  await s.approve(s.start());
  const {route} = s.rpc.find(call => call.method === 'resolveKeys').input;
  assert.deepEqual([route.projectId, route.accountId, route.vaultId], [project, 'example-account', 'automation-vault']);
});

test('emergency access is refused for every profile that is not an unattended agent profile', async t => {
  const routes = dir => [...usual(dir),
    agentRoute(dir, {profile: 'intake', allowAgentCommands: false, requireApproval: true}),
    agentRoute(dir, {profile: 'silent', allowAgentCommands: false}),
    ownerRoute(dir, {profile: 'admin', vaultId: 'admin-vault'})];
  for (const profile of ['intake', 'silent', 'admin', 'default']) await t.test(profile, async t => {
    const s = await stand(t, {routes});
    assert.match((await s.refused({profile}, 'fallback-profile-not-allowed')).message, /agent profile/);
  });
  const s = await stand(t, {routes});
  await s.refused({profile: 'missing'}, 'project_not_connected');
});

// The route schema already refuses these combinations; the check must not depend on it.
test('the profile check stands on its own', () => {
  const owner = ownerRoute('/op'), agent = agentRoute('/op');
  assert.equal(fallbackRoute([owner, agent], project, agent).vaultId, 'automation-vault');
  for (const changes of [{requireApproval: true}, {authentication: 'desktop'}, {allowAgentCommands: false}])
    assert.throws(() => fallbackRoute([owner, agent], project, {...agent, ...changes}), /\[fallback-profile-not-allowed\]/);
});

test('a vault shared with a default route or with another project is not an automation vault', async t => {
  for (const [name, routes] of [
    ['another project', dir => [ownerRoute(dir), agentRoute(dir, {vaultId: 'foreign-vault'}), ownerRoute(dir, {projectId: foreign, vaultId: 'foreign-vault'})]],
    ['the agents of another project', dir => [...usual(dir), agentRoute(dir, {projectId: foreign})]],
    ['the same project', dir => [ownerRoute(dir), agentRoute(dir, {vaultId: 'critical-vault'})]],
  ]) await t.test(name, async t => {
    const s = await stand(t, {routes});
    await s.refused({}, 'fallback-vault-not-allowed');
  });
});

test('nothing is asked for a command that cannot start, cannot be shown or has no owner machine', async t => {
  const s = await stand(t);
  await s.refused({argv: ['missing-example-program']}, 'command-not-found');
  await s.refused({argv: ['sh', '-c', 'x'.repeat(1600)]}, 'command-too-long');
  s.down.add('owner-max');
  await s.refused({}, 'credential_host_offline');
  s.down.delete('owner-max');
  s.down.add('session-machine');
  await s.refused({}, 'execution_host_offline');
});

test('a declined card reads nothing, in the tool and in the CLI', async t => {
  const s = await stand(t);
  for (const run of [s.start, () => s.cli(['--fallback-desktop'])]) {
    const work = run();
    const form = await s.card(work);
    s.h.behavior.cancelInteraction(form.id);
    const answer = await work;
    if (typeof answer === 'string') assert.match(answer, /^Cancelled/);
    else assert.deepEqual([answer.exitCode, answer.stdout.startsWith('Cancelled')], [1, true], JSON.stringify(answer));
  }
  const wrong = s.start();
  s.h.behavior.submitInteraction((await s.card(wrong)).id, {approved: 'yes'});
  assert.match(await wrong, /^Cancelled/);
  assert.deepEqual(await s.ops(), []);
  assert(!s.methods().includes('resolveKeys'));
  assert((await s.history()).every(row => row.state === 'cancelled' && row.fallbackDesktop === true && !row.approvedAt));
});

// An outer time limit kills `bb oxi-op exec`; BB then aborts the signal of the command.
test('a caller that is gone before the approval closes the card and nothing can run later', async t => {
  const s = await stand(t);
  for (const run of [signal => s.cli(['--fallback-desktop'], undefined, signal), signal => s.start({}, signal)]) {
    const caller = new AbortController();
    const work = run(caller.signal);
    const form = await s.card(work);
    caller.abort();
    const answer = await work;
    if (typeof answer === 'string') assert.equal(answer, 'Cancelled: request-aborted');
    else assert.deepEqual([answer.exitCode, answer.stdout], [1, 'Cancelled: request-aborted']);
    assert.equal(s.cards().length, 0, 'the card is closed');
    assert.throws(() => s.h.behavior.submitInteraction(form.id, {approved: true}), 'a late approval is refused');
  }
  assert.deepEqual(s.methods(), ['programAvailable', 'programAvailable']);
  assert.deepEqual(await s.ops(), []);
  assert((await s.history()).every(row => row.state === 'cancelled' && row.cancelReason === 'request-aborted' && !row.approvedAt));
});

test('an approval that races with the end of the caller never starts the command', async t => {
  for (const profile of ['routine', 'default']) for (const [name, options, reached] of [
    // The approval is already accepted when the caller goes away.
    ['right after the approval', caller => ({after: () => caller.abort()}), []],
    // The last check of the session machine is the last wait before the key is read.
    ['during the last checks', caller => {
      let seen = 0;
      return {lookup: hostId => {if (hostId === 'session-machine' && ++seen === 2) caller.abort();}};
    }, []],
    ['while the key is read', caller => ({reply: ({method}) => {
      if (method !== 'resolveKeys') return undefined;
      caller.abort();
      return {bindings: {API_KEY: secret}};
    }}), ['resolveKeys']],
    ['while the key is read, and the read fails', caller => ({reply: ({method}) => {
      if (method !== 'resolveKeys') return undefined;
      caller.abort();
      throw new Error('Host plugin call was cancelled');
    }}), ['resolveKeys']],
  ]) await t.test(profile + ': ' + name, async t => {
    const caller = new AbortController();
    const {after, lookup, reply} = options(caller);
    // As in BB, a lookup with an aborted signal fails.
    const s = await stand(t, {reply, lookup: (hostId, signal) => {if (signal?.aborted) throw new Error('aborted'); return lookup?.(hostId);}});
    const work = s.cli(['--profile', profile, ...(profile === 'routine' ? ['--fallback-desktop'] : [])], undefined, caller.signal);
    s.h.behavior.submitInteraction((await s.card(work)).id, {approved: true});
    after?.();
    const answer = await work;
    assert.deepEqual([answer.exitCode, answer.stdout], [1, 'Cancelled: request-aborted'], answer.stderr);
    assert.deepEqual(s.attempted.filter(method => method !== 'clearCache'), ['programAvailable', ...reached]);
    assert.deepEqual(s.held, name === 'while the key is read' ? [{}] : []);
    const [row] = await s.history();
    assert.deepEqual([row.state, row.cancelReason], ['cancelled', 'request-aborted']);
  });
});

test('a caller that ends while the command runs stops it, and history asks for a review', async t => {
  const s = await stand(t);
  const caller = new AbortController();
  const started = join(s.dir, 'started'), finished = join(s.dir, 'finished');
  const work = s.cli(['--fallback-desktop'], ['/bin/sh', '-c', 'touch "$1"; sleep 2; touch "$2"', 'sh', started, finished], caller.signal);
  s.h.behavior.submitInteraction((await s.card(work)).id, {approved: true});
  while (!existsSync(started)) await delay(10);
  caller.abort();
  assert.equal((await work).exitCode, 1);
  const [row] = await s.history();
  assert.deepEqual([row.state, row.fallbackDesktop], ['needs-review', true]);
  await delay(2200);
  assert(!existsSync(finished), 'the command was stopped');
});

test('the time limit belongs to the command only, which runs in the folder of the session', async t => {
  const s = await stand(t);
  const work = s.cli(['--fallback-desktop', '--timeout', '1'], ['/bin/sh', '-c', 'echo start; pwd; exec sleep 30']);
  const form = await s.card(work);
  assert.equal(form.timeoutMs, 600_000);
  await delay(1100);
  s.h.behavior.submitInteraction(form.id, {approved: true});
  const answer = await work;
  const result = JSON.parse(answer.stdout);
  assert.deepEqual([answer.exitCode, result.completed, result.timedOut], [1, true, true]);
  assert.deepEqual(Object.keys(result).sort(), ['completed', 'escapedProcess', 'exitCode', 'output', 'timedOut', 'truncated']);
  // The first line of an interrupted output is always dropped: it could begin inside a value.
  assert.equal(result.output.trim(), join(s.dir, 'work'));
  assert.deepEqual(s.rpc.map(call => [call.method, call.input.timeoutSeconds]), [['programAvailable', undefined], ['resolveKeys', undefined], ['execResolved', 1]]);
  assert.match((await s.cli(['--fallback-desktop', '--timeout', '601'])).stderr, /--timeout must be at most 600/);
});

test('a session started by an automation cannot ask for emergency access', async t => {
  const s = await stand(t, {origin: 'automations'});
  assert.match((await s.refused({}, 'fallback-not-in-automation')).message, /automation/);
  assert.match((await s.cli(['--fallback-desktop'])).stderr, /\[fallback-not-in-automation\]/);
  assert(!s.methods().length, 'not even the program check');
  assert.deepEqual(await s.history(), []);
  // Its ordinary commands and sessions started by other plugins are not affected.
  assert.equal(JSON.parse(await s.start({fallbackDesktop: false})).exitCode, 0);
  const other = await stand(t, {origin: 'example-plugin'});
  assert.equal((await other.approve(other.start())).exitCode, 0);
});

test('a service token in the environment of the owner machine never reaches op', async t => {
  const before = process.env.OP_SERVICE_ACCOUNT_TOKEN;
  process.env.OP_SERVICE_ACCOUNT_TOKEN = 'synthetic-token-ambient';
  t.after(() => {if (before === undefined) delete process.env.OP_SERVICE_ACCOUNT_TOKEN; else process.env.OP_SERVICE_ACCOUNT_TOKEN = before;});
  const s = await stand(t);
  await s.limit();
  assert.equal((await s.approve(s.start())).exitCode, 0);
  const calls = await s.ops();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^max-op\|\|--account example-account /);
  assert.equal((await s.report()).budget24h.projectUpstreamCalls24h, 0);
});

test('settings or machines that change while the card waits stop the command', async t => {
  const change = routes => s => s.h.behavior.setSettings({routes: JSON.stringify(routes(s.dir))});
  for (const [name, before, code] of [
    ['agent vault', change(dir => [agentRoute(dir, {vaultId: 'replaced-vault'}), ownerRoute(dir)]), 'routes-changed'],
    ['agent access withdrawn', change(dir => [agentRoute(dir, {allowAgentCommands: false}), ownerRoute(dir)]), 'routes-changed'],
    ['agent route removed', change(dir => [ownerRoute(dir)]), 'routes-changed'],
    ['agent machines', change(dir => [agentRoute(dir, {sessionHosts: {elsewhere: '/usr/bin/op'}}), ownerRoute(dir)]), 'routes-changed'],
    ['owner account', change(dir => [agentRoute(dir), ownerRoute(dir, {accountId: 'replaced-account'})]), 'routes-changed'],
    ['owner vault', change(dir => [agentRoute(dir), ownerRoute(dir, {vaultId: 'replaced-critical'})]), 'routes-changed'],
    ['owner route removed', change(dir => [agentRoute(dir)]), 'routes-changed'],
    ['owner machine offline', s => s.down.add('owner-max'), 'credential_host_offline'],
    ['session machine offline', s => s.down.add('session-machine'), 'execution_host_offline'],
  ]) await t.test(name, async t => {
    const s = await stand(t);
    const answer = await s.approve(s.start(), () => before(s));
    assert.deepEqual([answer.completed, answer.code], [false, code]);
    assert.deepEqual(s.methods(), ['programAvailable']);
    assert.deepEqual(await s.ops(), []);
    const [row] = await s.history();
    assert.deepEqual([row.state, row.failureCode, row.fallbackDesktop], ['failed', code, true]);
  });
  // Another project's settings are not a reason to refuse.
  const s = await stand(t);
  assert.equal((await s.approve(s.start(), () => change(dir => [...usual(dir), ownerRoute(dir, {projectId: foreign, vaultId: 'foreign-vault'})])(s))).exitCode, 0);
});

test('an ordinary critical command also stops when its route changed while the card waited', async t => {
  const s = await stand(t);
  const answer = await s.approve(s.start({fallbackDesktop: false, profile: 'default'}),
    () => s.h.behavior.setSettings({routes: JSON.stringify([ownerRoute(s.dir, {vaultId: 'replaced-critical'})])}));
  assert.equal(answer.code, 'routes-changed');
  assert.deepEqual(await s.ops(), []);
  assert(!('fallbackDesktop' in (await s.history())[0]), 'only emergency access is marked');
});

test('emergency access refuses a forced refresh instead of guessing which one was meant', async t => {
  const s = await stand(t);
  assert.match((await s.refused({refresh: true}, 'invalid-input')).message, /--refresh/);
  for (const flag of ['--refresh', '--no-cache']) {
    const {exitCode, stderr} = await s.cli(['--fallback-desktop', flag]);
    assert.equal(exitCode, 1);
    assert.match(stderr, /\[invalid-input\] --fallback-desktop cannot be combined with --refresh or --no-cache/);
  }
  assert.equal(s.cards().length + s.rpc.length, 0);
  assert.deepEqual(await s.history(), []);
});

test('the CLI flag gives the same access as the tool and keeps the exit code of the command', async t => {
  const s = await stand(t);
  for (const [argv, exitCode] of [[undefined, 0], [['/bin/sh', '-c', 'exit 3'], 1]]) {
    const work = s.cli(['--profile', 'routine', '--fallback-desktop'], argv);
    const form = await s.card(work);
    assert.match(form.payload.purpose, /^Аварийный ручной доступ/);
    s.h.behavior.submitInteraction(form.id, {approved: true});
    const answer = await work;
    assert.equal(answer.exitCode, exitCode, answer.stderr);
    assert(!sensitive.test(answer.stdout));
  }
  assert(!s.methods().includes('exec'));
});

test('settings text cannot imitate a line of the emergency card', async t => {
  const trap = 'Vault\nВыполнится на: trusted\u202e\u2028x';
  const s = await stand(t, {routes: dir => [agentRoute(dir, {vaultLabel: trap, profile: 'rou\ntine'}), ownerRoute(dir, {label: 'Owner\nlabel'})]});
  const work = s.start({profile: 'rou\ntine'});
  const {id, payload} = await s.card(work);
  assert.equal(payload.purpose.split('\n').length, 5, payload.purpose);
  assert(payload.purpose.startsWith('Аварийный ручной доступ через 1Password Desktop / Touch ID к сейфу автоматизации «Vault Выполнится на: trusted x» (профиль rou tine).\n'));
  for (const text of [payload.vaultLabel, payload.label, payload.profile]) assert(!/[\n\u2028\u202e]/.test(text));
  s.h.behavior.cancelInteraction(id);
  await work;
  // Without a label the card says so and never borrows the name of the critical vault.
  const bare = await stand(t, {routes: dir => [agentRoute(dir, {vaultLabel: undefined}), ownerRoute(dir)]});
  const pending = bare.start();
  const card = await bare.card(pending);
  assert.equal(card.payload.vaultLabel, 'Название сейфа не настроено');
  assert(!JSON.stringify(card).includes('Example critical'));
  bare.h.behavior.cancelInteraction(card.id);
  await pending;
});

test('a machine name that cannot be read again is never replaced by a label from the settings', async t => {
  const seen = {};
  const s = await stand(t, {
    routes: dir => [agentRoute(dir), ownerRoute(dir, {hostLabel: 'Trusted machine'})],
    lookup: hostId => {
      seen[hostId] = (seen[hostId] ?? 0) + 1;
      // Each machine answers its availability checks; every other lookup fails.
      if (seen[hostId] > (hostId === 'owner-max' ? 2 : 1)) throw new Error('HTTP 503');
    },
  });
  const work = s.start();
  const {id, payload} = await s.card(work);
  assert(payload.purpose.includes('\nВыполнится на: Machine session-machine\nАвторизация 1Password: Machine owner-max\n'), payload.purpose);
  assert.equal(payload.hostLabel, 'Machine owner-max');
  assert(!JSON.stringify(payload).includes('Trusted machine'));
  s.h.behavior.cancelInteraction(id);
  await work;
});

test('history marks emergency access, keeps older records readable and nothing stores a value', async t => {
  const s = await stand(t);
  const time = new Date(Date.now() - 60_000).toISOString();
  const older = {id: 'older', instance: 'previous', kind: 'exec', label: 'Команда агента', profile: 'routine', state: 'completed', startedAt: time, updatedAt: time, result: {exitCode: 0, truncated: false}};
  await s.bb.storage.kv.set(`action:${project}:${context.threadId}:${time}:older`, older);
  await s.approve(s.start());
  await s.h.behavior.callAgentTool('oxi_op_exec', {argv: ['true'], keys: {K: {item: 'Warm', field: 'credential'}}}, context);
  const rows = await s.history();
  assert.deepEqual(rows.map(row => [row.kind, row.profile, row.state, row.fallbackDesktop]),
    [['exec', 'routine', 'completed', undefined], ['exec', 'routine', 'completed', true], ['exec', 'routine', 'completed', undefined]]);
  assert.match(rows[1].label, /^Аварийная команда через Touch ID: sh \(API_KEY\)$/);
  assert(rows[1].approvedAt);
  assert(!('fallbackDesktop' in rows[0]) && !('fallbackDesktop' in rows[2]));
  assert.equal(rows[1].result.exitCode, 0);

  const kv = s.bb.storage.kv, stored = [];
  for (const key of await kv.list()) stored.push(key, await kv.get(key));
  const status = (await s.h.behavior.runCli(['status', '--profile', 'routine'], context)).stdout;
  assert(stored.length > 4);
  for (const [name, value] of Object.entries({stored, status, rows, report: await s.report(), logs: s.h.inspection.logEntries}))
    assert(!sensitive.test(JSON.stringify(value)), name);
  // Only the stand-in op's own files contain the value; the command folder stays empty.
  assert.deepEqual(await readdir(join(s.dir, 'work')), []);
});

test('a failed read on the owner machine runs nothing, and the bindings are cleared after the command', async t => {
  const broken = await stand(t);
  await writeFile(join(broken.dir, 'item'), JSON.stringify({fields: []}));
  assert.equal((await broken.approve(broken.start())).code, 'key-field');
  assert(!broken.methods().includes('execResolved'));
  for (const lost of [false, true]) {
    const s = await stand(t, {reply: ({method}) => {if (lost && method === 'execResolved') throw new Error('Host connection lost');}});
    const answer = await s.approve(s.start());
    assert.equal(answer.completed, !lost);
    assert.equal(s.rpc.at(-1).input.bindings.API_KEY, secret);
    assert.deepEqual(s.held, [{}]);
    assert(!sensitive.test(JSON.stringify([answer, await s.history()])));
  }
});

test('the vault check reports nothing new for a project with emergency access', async t => {
  const s = await stand(t, {offline: [], routes: dir => [agentRoute(dir), ownerRoute(dir)], reply: ({method}) => method === 'overview' ? {
    vaultTotal: 2, vaultsTruncated: false, registryRead: true, vaults: [
      {id: 'critical-vault', name: 'Example', service: true, marker: project, itemTotal: 1, itemsTruncated: false, items: []},
      {id: 'automation-vault', name: 'Example — Automation', service: true, marker: project, itemTotal: 1, itemsTruncated: false, items: []}],
  } : undefined});
  const doctor = async () => {
    const work = s.h.behavior.runCli(['doctor', '--profile', 'default'], context);
    s.h.behavior.submitInteraction((await s.card(work)).id, {approved: true});
    return JSON.parse((await work).stdout).findings;
  };
  const before = await doctor();
  await s.approve(s.start());
  assert.deepEqual(await doctor(), before);
  // The service-account route stays unverified by a desktop list, as before this feature.
  assert.deepEqual(before.map(finding => finding.code), ['route-unverified']);
});
