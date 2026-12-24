import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createFakePluginHost, makeHostResponse } from '@get-bb/plugin-sdk/testing';
import { createAccountPoolPlugin } from './server.js';
import { egressProfileSchema } from './account-egress.js';
import { profileFingerprint } from './http-scope-acceptance.js';

function asBbClient(host: ReturnType<typeof createFakePluginHost>) {
  const register = host.bb.rpc.register.bind(host.bb.rpc);
  vi.spyOn(host.bb.rpc, 'register').mockImplementation((contract, handlers, options) => {
    const clientHandlers = Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [
      method, (input: unknown) => (handler as (value: unknown, context: unknown) => unknown)(
        input, { experimental_caller: { kind: 'client' } },
      ),
    ])) as typeof handlers;
    return register(contract, clientHandlers, options);
  });
}

it('accepts and revokes declarations through a BB client and keeps production without a source closed',async()=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'scope-management-'));
  const host=createFakePluginHost({pluginId:'fixture-pool',dataDir,sdk:{hosts:{list:async()=>[],get:async({hostId}:{hostId:string})=>makeHostResponse({id:hostId})},system:{config:async()=>({primaryHostId:'host-one'})}}});
  try {
    asBbClient(host);
    await createAccountPoolPlugin({now:()=>1000})(host.bb);
    const call=host.harness.behavior.callRpc;
    const account=await call('account.add',{provider:'claude',source:{kind:'api-key',apiKey:'fixture-upstream'},label:'Fixture',priority:100}) as {id:string};
    const profile=egressProfileSchema.parse({id:'corporate',version:1,label:'Fixture',transport:'http-connect',
      hostIds:['host-one'],endpoint:'http://proxy.example:18444/',secretRef:'11111111-1111-4111-8111-111111111111',failure:'closed'});
    await call('egress.configure',profile);
    const binding={accountId:account.id,hostId:'host-one',profile:{id:'corporate',version:1},profileFingerprint:profileFingerprint(profile)};
    const input={...binding,receiptDigest:'a'.repeat(64),configDigest:'b'.repeat(64),authGeneration:'auth-one',
      expectedExit:['192.0.2.1'],checkedAt:1000,expiresAt:60000};
    const accepted=await call('egress.scopeAccept',input) as {active:boolean;acceptanceId:string};
    expect(accepted.active).toBe(false);
    const revoke={...binding,acceptanceId:accepted.acceptanceId};
    await expect(call('egress.scopeRevoke',revoke)).resolves.toBeNull();
    expect((await call('egress.status',null) as {bindings:unknown}).bindings).toEqual({});
  } finally {await host.harness.lifecycle.dispose();await fs.rm(dataDir,{recursive:true,force:true});}
});

it('registers a named proxy without binding it and hides credentials from status', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-management-'));
  const host = createFakePluginHost({
    pluginId: 'fixture-pool', dataDir,
    sdk: {hosts: {list: async () => [], get: async ({hostId}: {hostId: string}) => makeHostResponse({id: hostId})}, system: {config: async () => ({primaryHostId: 'host-one'})}},
  });
  try {
    asBbClient(host);
    await createAccountPoolPlugin()(host.bb);
    const call = host.harness.behavior.callRpc;
    const method = 'egress.registerProxy';
    const input = {id: 'node-full-name', label: 'node-full-name', url: 'https://fixture-user:fixture-password@proxy.example:18444'};
    const result = {id: input.id, version: 1};
    await expect(call(method, input)).resolves.toEqual(result);
    await expect(call(method, input)).resolves.toEqual(result);
    await expect(call(method, {...input, url: 'https://other.example:18444'})).rejects.toThrow('immutable');
    const snapshot = await call('egress.status', null);
    expect(snapshot).toMatchObject({
      profiles: [expect.objectContaining({
        id: input.id, label: input.label, version: 1, endpoint: 'https://proxy.example:18444/',
        hostIds: ['host-one'], failure: 'closed',
      })],
      bindings: {}, pins: {},
    });
    expect(JSON.stringify(snapshot)).not.toMatch(/fixture-user|fixture-password/);
  } finally {
    await host.harness.lifecycle.dispose();
    await fs.rm(dataDir, {recursive: true, force: true});
  }
});
