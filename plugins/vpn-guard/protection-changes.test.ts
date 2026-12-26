import {afterEach,describe,expect,it} from 'vitest';
import type {BbPluginApi} from '@get-bb/plugin-sdk';
import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import plugin from './server.js';
import {statusSchema} from './contract.js';
import {guardWithController} from './automation-test-host.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

type Plugins=Awaited<ReturnType<BbPluginApi['sdk']['plugins']['list']>>;
const CHANGES='protection-changes-v1';
const other={experimental_caller:{kind:'plugin' as const,pluginId:'demo-plugin'}};
let dispose:(()=>Promise<unknown>)|null=null;
afterEach(async()=>{await dispose?.();dispose=null;});

/** Two connected machines and a native plugin that is on. */
async function guard(stored:Record<string,unknown>={}) {
  const vpn=new Map<string,'connected'|'disconnected'>([['host-a','connected'],['host-b','connected']]);
  const enabled=new Map([['provider-codex',true]]);
  const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{
    hosts:{list:async()=>[...vpn.keys()].map(id=>makeHostResponse({id,name:id}))},
    plugins:{
      list:async()=>({plugins:[...enabled].map(([id,value])=>({id,enabled:value}))}) as Plugins,
      enable:async({pluginId})=>{enabled.set(pluginId,true);return {} as never;},
      disable:async({pluginId})=>{enabled.set(pluginId,false);return {} as never;},
    },
    threads:{listRunning:async()=>[]},
  },experimental_callHostRpc:async({hostId})=>verifiedHostResult(vpn.get(hostId)!,'no_route')});
  for(const [key,value] of Object.entries(stored))await fake.bb.storage.kv.set(key,value as never);
  await plugin(fake.bb);
  let {harness}=fake;
  dispose=()=>harness.lifecycle.dispose();
  const s={
    vpn,enabled,
    rpc:(method:string,input:unknown,caller?:typeof other)=>harness.behavior.callRpc(method,input,caller),
    cli:async(argv:string[],context?:Parameters<typeof harness.behavior.runCli>[1])=>{
      const result=await harness.behavior.runCli(argv,context);
      if(result.exitCode)throw Error(result.stderr);
    },
    status:async()=>statusSchema.parse(await harness.behavior.callRpc('status',null)),
    /** Without the time, which every entry has. */
    changes:async()=>(await s.status()).changes.map(({at,...change})=>{expect(at).toBeGreaterThan(0);return change;}),
    log:()=>harness.logEntries.map(entry=>entry.message),
    reload:async()=>{harness=(await harness.lifecycle.reload(plugin)).harness;},
  };
  return s;
}
const page={kind:'client'},own={kind:'guard'};

describe('log of released and weakened protection',()=>{
  it('writes what was released and leaves strengthening out',async()=>{
    const s=await guard();
    await s.rpc('setHosts',{hostIds:['host-a','host-b']});
    await s.rpc('setMode',{mode:'enforce'});
    await s.rpc('setManualBlock',{blocked:true});
    await s.rpc('setHostManualBlock',{hostId:'host-b',blocked:true});
    expect(await s.changes()).toEqual([]);
    await s.rpc('setManualBlock',{blocked:false});
    await s.rpc('setHostManualBlock',{hostId:'host-b',blocked:false});
    await s.rpc('setDirectHosts',{hostIds:['host-b']});
    await s.rpc('setDirectHosts',{hostIds:[]});
    await s.rpc('setHosts',{hostIds:['host-a']});
    await s.rpc('setMode',{mode:'observe'});
    await s.rpc('setMode',{mode:'observe'});
    expect(await s.changes()).toEqual([
      {kind:'manual_block_released',by:page},
      {kind:'manual_block_released',hostId:'host-b',by:page},
      {kind:'host_direct',hostId:'host-b',by:page},
      {kind:'host_unprotected',hostId:'host-b',by:page},
      {kind:'mode_observe',by:page},
    ]);
    expect(s.log()).toContain('VPN Guard: Защита по VPN: включена → только наблюдение, страница Guard или другой клиент BB / VPN protection: enforced → observe only, Guard page or another BB client');
    await s.reload();
    expect(await s.changes()).toHaveLength(5);
  });

  it('names the thread or the command that the client reports',async()=>{
    const s=await guard();
    await s.cli(['hosts','host-a']);await s.cli(['enforce']);
    await s.cli(['observe'],{threadId:'thr_demo'});
    await s.cli(['block']);await s.cli(['unblock']);
    await s.cli(['block','--host','host-a']);await s.cli(['unblock','--host','host-a'],{threadId:'not a thread\n'});
    expect(await s.changes()).toEqual([
      {kind:'mode_observe',by:{kind:'thread',threadId:'thr_demo'}},
      {kind:'manual_block_released',by:{kind:'cli'}},
      {kind:'manual_block_released',hostId:'host-a',by:{kind:'cli'}},
    ]);
    expect(s.log().join('\n')).toContain('тред thr_demo (со слов клиента) / VPN protection: enforced → observe only, thread thr_demo (as reported by the client)');
  });

  it('names Guard itself when it enables a native plugin again',async()=>{
    const s=await guard();
    await s.rpc('setHosts',{hostIds:['host-a']});
    await s.rpc('setGlobalSuspension',{enabled:true,acknowledgeGlobalImpact:true});
    await s.rpc('setMode',{mode:'enforce'});
    s.vpn.set('host-a','disconnected');await s.rpc('setMode',{mode:'enforce'});
    expect(s.enabled.get('provider-codex')).toBe(false);
    expect(await s.changes()).toEqual([]);
    s.vpn.set('host-a','connected');await s.rpc('setMode',{mode:'enforce'});
    expect(s.enabled.get('provider-codex')).toBe(true);
    await s.rpc('setGlobalSuspension',{enabled:false,acknowledgeGlobalImpact:false});
    expect(await s.changes()).toEqual([
      {kind:'native_restored',pluginId:'provider-codex',by:own},
      {kind:'native_suspension_off',by:page},
    ]);
  });

  it('writes a released entry that waited for review',async()=>{
    const s=await guard({'pending-native-plugin-changes-v2':['provider-codex']});
    await s.rpc('acknowledgeAmbiguous',{pluginId:'provider-codex',acknowledgeReviewed:true});
    expect(await s.changes()).toEqual([{kind:'ambiguous_acknowledged',pluginId:'provider-codex',by:page}]);
  });

  it('writes its own holds of schedules and what the page did with the controller',async()=>{
    const c=await guardWithController();dispose=c.dispose;
    await c.connect();await c.settle();
    await c.rpc('setManualBlock',{blocked:true});await c.settle();
    await c.rpc('setManualBlock',{blocked:false});await c.settle();
    await c.rpc('automationAction',{action:'pause'});await c.settle();
    await c.rpc('automationAction',{action:'resume'});await c.settle();
    await c.rpc('setAutomationCoordination',{enabled:true,executable:'/controller/other'});await c.settle();
    await c.rpc('setAutomationCoordination',{enabled:false,executable:'/controller/other'});
    const changes=(await c.status()).changes.map(({at:_at,...change})=>change);
    expect(changes).toEqual([
      {kind:'manual_block_released',by:page},
      {kind:'automation_released',hostId:'host-a',by:own},
      // Guard starts what it held, and the page starts what the page paused.
      {kind:'automation_resumed',hostId:'host-a',by:own},
      {kind:'automation_resumed',hostId:'host-a',by:page},
      {kind:'automation_controller',by:page},
      {kind:'automation_disconnected',by:page},
    ]);
  });

  it('writes that saved protection could not be read or had no machine',async()=>{
    const broken=await guard({'configuration-v2':{mode:'unknown'}});
    expect(await broken.changes()).toEqual([{kind:'state_reset',by:own}]);
    await dispose?.();
    const empty=await guard({'configuration-v2':{mode:'enforce',hostIds:[],suspendNativePluginsGlobally:false}});
    expect(await empty.changes()).toEqual([{kind:'mode_observe',by:own}]);
    await dispose?.();
    const fresh=await guard();
    expect(await fresh.changes()).toEqual([]);
  });

  it('keeps the entries it can read and drops its own ones first',async()=>{
    const at=1_000;
    const stored=[{at,kind:'mode_observe',by:page},{at,kind:'from a later version',by:page},
      ...Array.from({length:99},()=>({at,kind:'automation_released',hostId:'host-a',by:own}))];
    const s=await guard({[CHANGES]:stored});
    expect(await s.changes()).toHaveLength(100);
    await s.rpc('setHosts',{hostIds:['host-a']});await s.rpc('setHosts',{hostIds:[]});
    const changes=await s.changes();
    expect(changes).toHaveLength(100);
    expect(changes[0]).toEqual({kind:'mode_observe',by:page});
    expect(changes.at(-1)).toEqual({kind:'host_unprotected',hostId:'host-a',by:page});
  });
});

describe('other plugins',()=>{
  const refusal='Другой плагин не может снимать или ослаблять защиту / Another plugin cannot release or weaken protection';
  it('may strengthen protection but not weaken it',async()=>{
    const s=await guard();
    await s.rpc('setHosts',{hostIds:['host-a','host-b']},other);
    await s.rpc('setDirectHosts',{hostIds:['host-b']});
    await s.rpc('setDirectHosts',{hostIds:[]},other);
    await s.rpc('setGlobalSuspension',{enabled:true,acknowledgeGlobalImpact:true},other);
    await s.rpc('setMode',{mode:'enforce'},other);
    await s.rpc('setManualBlock',{blocked:true},other);
    await s.rpc('setHostManualBlock',{hostId:'host-a',blocked:true},other);
    const before=await s.status();
    for(const [method,input] of [
      ['setManualBlock',{blocked:false}],['setHostManualBlock',{hostId:'host-a',blocked:false}],['setMode',{mode:'observe'}],
      ['setHosts',{hostIds:['host-a']}],['setGlobalSuspension',{enabled:false,acknowledgeGlobalImpact:false}],
    ] as const)await expect(s.rpc(method,input,other),method).rejects.toThrow(refusal);
    const {mode,manualBlock,manualBlockHostIds,hostIds,suspendNativePluginsGlobally,changes}=await s.status();
    expect({mode,manualBlock,manualBlockHostIds,hostIds,suspendNativePluginsGlobally,changes}).toEqual({
      mode:'enforce',manualBlock:true,manualBlockHostIds:['host-a'],hostIds:['host-a','host-b'],suspendNativePluginsGlobally:true,
      changes:before.changes});
    expect(s.log()).toContain('Плагину demo-plugin отказано в снятии защиты / Plugin demo-plugin was refused to release protection');
  });

  it('cannot let a machine out directly or release a native plugin',async()=>{
    const s=await guard({'owned-disabled-native-plugins-v2':['provider-codex'],'pending-native-plugin-changes-v2':['provider-claude-code']});
    s.enabled.set('provider-codex',false);s.vpn.set('host-a','disconnected');
    await s.rpc('setHosts',{hostIds:['host-a']},other);
    await expect(s.rpc('setDirectHosts',{hostIds:['host-a']},other)).rejects.toThrow(refusal);
    await expect(s.rpc('restoreOwned',null,other)).rejects.toThrow(refusal);
    await expect(s.rpc('acknowledgeAmbiguous',{pluginId:'provider-claude-code',acknowledgeReviewed:true},other)).rejects.toThrow(refusal);
    expect(await s.status()).toMatchObject({directHostIds:[],ownedDisabledPlugins:['provider-codex'],ambiguousPluginChanges:['provider-claude-code'],changes:[]});
  });

  it('cannot resume schedules or change their controller',async()=>{
    const c=await guardWithController({hosts:['host-a','host-b']});dispose=c.dispose;
    await c.connect();await c.settle();
    await c.rpc('automationAction',{action:'pause'},other);await c.settle();
    const calls=c.calls.length;
    await expect(c.rpc('automationAction',{action:'resume'},other)).rejects.toThrow(refusal);
    await expect(c.rpc('setAutomationHost',{hostId:'host-b'},other)).rejects.toThrow(refusal);
    await expect(c.rpc('setAutomationCoordination',{enabled:false,executable:'/controller/oxi-auto'},other)).rejects.toThrow(refusal);
    expect(c.calls.slice(calls).map(call=>call.action)).not.toContain('resume');
    expect(await c.status()).toMatchObject({coordinateAutomations:true,automationHostId:null});
  });
});
