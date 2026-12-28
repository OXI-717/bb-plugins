import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {afterEach,expect,it} from 'vitest';
import plugin from './server.js';
import {recordSignals} from './signal-record.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

const hostId='test-host',checkId='782953f8-e669-4941-ba70-d78499a2530d',ROUNDS=12;
let record:ReturnType<typeof recordSignals>|undefined;
afterEach(()=>{record?.restore();record=undefined;});

async function setup(callHost:(input:{signal?:AbortSignal})=>Promise<unknown>) {
  record=recordSignals();
  const fake=createFakePluginHost({
    pluginId:'vpn-guard',
    sdk:{
      hosts:{list:async()=>[makeHostResponse({id:hostId})],get:async()=>({id:hostId,status:'connected',lifecycle:{phase:'active'}}) as never},
      plugins:{callRpc:async()=>({vpnGuardEnabled:true,vpnPolicyVersion:2,vpnOnlyProviders:['codex','agy']}) as never},
      threads:{listRunning:async()=>[]},
    },
    experimental_callHostRpc:callHost as never,
  });
  await plugin(fake.bb);
  const rpc=fake.harness.behavior.callRpc;
  await rpc('setHosts',{hostIds:[hostId]});
  await rpc('setMode',{mode:'enforce'});
  return {fake,rpc};
}

it.each([
  ['networkDecisionV2','codex',false],['networkDecisionV3','codex',false],['networkDecisionV4','agy',false],
  ['networkDecisionV5','codex',false],['networkDecisionV2','codex',true],['networkDecisionV4','agy',true],
])('%s for %s leaves nothing on the signals of the plugin (direct: %s)',async(method,provider,direct)=>{
  const {fake,rpc}=await setup(async()=>verifiedHostResult('connected'));
  try {
    if(direct)await rpc('setDirectHosts',{hostIds:[hostId]});
    const input={hostId,provider,...(/V[34]/.test(method)?{checkId}:{})};
    for(let i=0;i<ROUNDS;i++)expect(await rpc(method,input)).toMatchObject({allowed:true});
    expect(record!.most()).toBeLessThanOrEqual(3);
  } finally {await fake.harness.lifecycle.dispose();}
});

it('ends a read of the machine when the plugin stops',async()=>{
  let seen:AbortSignal|undefined,silent=false;
  const {fake,rpc}=await setup(async({signal})=>{
    if(!silent)return verifiedHostResult('connected');
    seen=signal;return new Promise(()=>{});
  });
  silent=true;
  const decision=rpc('networkDecisionV3',{hostId,provider:'codex',checkId}).catch(()=>undefined);
  await expect.poll(()=>seen).toBeDefined();
  expect(seen!.aborted).toBe(false);
  await fake.harness.lifecycle.dispose();
  expect(seen!.aborted).toBe(true);
  await decision;
});
