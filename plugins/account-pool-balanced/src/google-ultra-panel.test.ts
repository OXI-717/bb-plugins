import {expect, it, vi} from 'vitest';
import {GoogleUltraPanel, type GoogleUltraAccess} from './google-ultra-panel.js';
import {clientOnlyRpcMethods} from './management-boundary.js';
import {googleUltraRpc} from './google-ultra-wire.js';

const CODE = 'one-time-code-7391', loginId = '11111111-1111-4111-8111-111111111111';
const info = {login: null, projects: []};
function setup(call: GoogleUltraAccess['call'], hosts = [{id: 'laptop', name: 'A laptop', status: 'connected'}, {id: 'server', name: 'Server', status: 'connected'}]) {
  const record = vi.fn(), calls = vi.fn(call);
  const panel = new GoogleUltraPanel({hosts: async () => hosts, server: async () => 'server', projects: async () => [{id: 'proj_one'}], call: calls, record});
  return {panel, record, calls, hosts};
}

it('names only machines with the launcher, the pool server first', async () => {
  let laptop: unknown = null;
  const {panel, hosts} = setup(async (_method, _input, {hostId}) => {
    if (hostId === 'laptop') {if (laptop instanceof Error) throw laptop; return laptop;}
    return info;
  });
  expect(await panel.status()).toEqual({machines: [{hostId: 'server', name: 'Server', info}]});
  // A machine that never had it does not appear because of a failure.
  laptop = Error('timeout');
  expect((await panel.status()).machines).toHaveLength(1);
  laptop = info;
  expect((await panel.status()).machines.map(machine => machine.hostId)).toEqual(['server', 'laptop']);
  // One that had it is shown as silent.
  laptop = Error('timeout');
  expect((await panel.status()).machines[1]).toEqual({hostId: 'laptop', name: 'A laptop', info: null});
  hosts[0]!.status = 'disconnected';
  expect((await panel.status()).machines[1]).toEqual({hostId: 'laptop', name: 'A laptop', info: null});
  hosts[0]!.status = 'connected';
  laptop = null;
  expect((await panel.status()).machines).toHaveLength(1);
});

it('does not take silence for a missing launcher', async () => {
  let answer: unknown = Error('timeout');
  const {panel} = setup(async (_method, _input, {hostId}) => {
    if (hostId === 'server' && answer instanceof Error) throw answer;
    return hostId === 'server' ? answer : null;
  });
  await expect(panel.status()).rejects.toThrow('No machine told');
  answer = info;
  expect((await panel.status()).machines.map(machine => machine.hostId)).toEqual(['server']);
  const none = setup(async () => null);
  expect(await none.panel.status()).toEqual({machines: []});
});

it('starts only on a connected machine', async () => {
  const {panel, calls, hosts} = setup(async () => ({state: 'failed', reason: 'client-failed'}));
  hosts[1]!.status = 'disconnected';
  for (const hostId of ['server', 'stranger']) await expect(panel.start({hostId})).rejects.toThrow('not connected');
  expect(calls).not.toHaveBeenCalled();
  expect(await panel.start({hostId: 'laptop'})).toEqual({state: 'failed', reason: 'client-failed'});
});

it('writes one journal entry for a sign-in, whichever call learns its end', async () => {
  let answer: object = {state: 'waiting'};
  const {panel, record} = setup(async () => answer);
  await panel.progress({hostId: 'server', loginId});
  answer = {state: 'refused', reason: 'other-login'};
  await panel.submit({hostId: 'server', loginId, pasted: 'x'});
  expect(record).not.toHaveBeenCalled();
  answer = {state: 'complete'};
  await panel.submit({hostId: 'server', loginId, pasted: 'x'});
  await panel.progress({hostId: 'server', loginId});
  expect(record.mock.calls).toEqual([['server', null]]);
  answer = {state: 'failed', reason: 'code-rejected'};
  await panel.submit({hostId: 'server', loginId: loginId.replace(/1/g, '2'), pasted: 'x'});
  expect(record).toHaveBeenLastCalledWith('server', 'code-rejected');
});

it('does not pass on an error that repeats the address', async () => {
  const {panel, record} = setup(async (_method, input) => {throw Error(`call failed: ${JSON.stringify(input)}`);});
  const answer = await panel.submit({hostId: 'server', loginId, pasted: `http://127.0.0.1:1/x?code=${CODE}`});
  expect(answer).toEqual({state: 'failed', reason: 'no-answer'});
  expect(JSON.stringify(record.mock.calls)).not.toContain(CODE);
});

it('allows only projects of BB, and can forbid any', async () => {
  const {panel, calls} = setup(async () => ({state: 'saved'}));
  expect(await panel.setProject({hostId: 'server', projectId: 'proj_gone', enabled: true})).toEqual({state: 'refused', code: 'project-unknown'});
  expect(calls).not.toHaveBeenCalled();
  expect(await panel.setProject({hostId: 'server', projectId: 'proj_gone', enabled: false})).toEqual({state: 'done'});
  expect(await panel.setProject({hostId: 'server', projectId: 'proj_one', enabled: true})).toEqual({state: 'done'});
  calls.mockResolvedValue({state: 'list-unusable'});
  expect(await panel.setProject({hostId: 'server', projectId: 'proj_one', enabled: true})).toEqual({state: 'refused', code: 'list-unusable'});
  calls.mockResolvedValue({state: 'failed'});
  expect(await panel.logout({hostId: 'server'})).toEqual({state: 'refused', code: 'logout-failed'});
});

it('serves the page only, not other plugins', () => {
  expect(Object.keys(googleUltraRpc).filter(method => !clientOnlyRpcMethods.has(method))).toEqual([]);
});
