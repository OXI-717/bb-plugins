import {verifiedHostResult} from './vpn-test-fixture.js';
import {expect,it,onTestFinished,vi} from 'vitest';
import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import plugin from './server.js';
import {statusSchema} from './contract.js';

it('retains ownership and retries when release leaves its hold active',async()=>{
 let owner='';let releases=0;
 const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{system:{config:async()=>({primaryHostId:'host-a'}) as never},hosts:{list:async()=>[makeHostResponse({id:'host-a'})]},threads:{listRunning:async()=>[]}},experimental_callHostRpc:async({method,input})=>{
  if(method==='readState')return verifiedHostResult('connected');
  const args=input as {action:string;instanceId:string};
  if(args.action==='hold')owner='vpn-guard:'+args.instanceId;
  if(args.action==='release')releases++;
  return {schema:'oxi-auto/protection-status/1',blocked:true,holds:owner?[{owner,reason:'Protection'}]:[],recoveryPending:!!owner,pausedCount:0,activeRuns:[],errors:args.action==='release'?['Release incomplete']:[],legacyBlocked:false};
 }});
 onTestFinished(()=>fake.harness.lifecycle.dispose());
 await plugin(fake.bb);
 await fake.harness.behavior.callRpc('setHosts',{hostIds:['host-a']});
 await fake.harness.behavior.callRpc('setAutomationCoordination',{enabled:true,executable:'/controller/oxi-auto'});
 await fake.harness.behavior.callRpc('setManualBlock',{blocked:true});
 await fake.harness.behavior.callRpc('setManualBlock',{blocked:false});
 await vi.waitFor(async()=>{const s=statusSchema.parse(await fake.harness.behavior.callRpc('status',null));expect(s.automations.busy).toBe(false);expect(s.automations.error).toContain('not released');});
 expect(statusSchema.parse(await fake.harness.behavior.callRpc('status',null)).automations.held).toBe(true);
 await fake.harness.behavior.callRpc('setManualBlock',{blocked:false});
 await vi.waitFor(async()=>{const s=statusSchema.parse(await fake.harness.behavior.callRpc('status',null));expect(s.automations.busy).toBe(false);expect(s.automations.error).toContain('not released');});
 expect(releases).toBe(2);
});

it('requires both host proof and strict pool transport under verified enforcement',async()=>{
 let poolPolicyVersion=1;
 let verified=true;
 const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{hosts:{list:async()=>[makeHostResponse({id:'host-a'})]},threads:{listRunning:async()=>[]},plugins:{callRpc:async()=>({vpnGuardEnabled:true,vpnPolicyVersion:poolPolicyVersion,vpnOnlyProviders:['codex']}) as never}},experimental_callHostRpc:async()=>({state:'connected',evidence:{state:'connected',assurance:verified?'verified_ipv4':'unverified',reason:'ok',updatedAt:Date.now(),probeAt:Date.now()}})});
 onTestFinished(()=>fake.harness.lifecycle.dispose());
 await plugin(fake.bb);
 await fake.harness.behavior.callRpc('setHosts',{hostIds:['host-a']});
 await fake.harness.behavior.callRpc('setMode',{mode:'enforce'});
 const decision=()=>fake.harness.behavior.callRpc('networkDecision',{hostId:'host-a',provider:'codex'});
 expect(await decision()).toMatchObject({allowed:false});
 poolPolicyVersion=2;
 expect(await decision()).toMatchObject({allowed:true});
 verified=false;
 expect(await decision()).toMatchObject({allowed:false});
});

it('coordinates a manual block and preserves an external manual pause',async()=>{
 const actions:string[]=[];
 const controller={schema:'oxi-auto/protection-status/1' as const,blocked:false,holds:[] as {owner:string;reason:string}[],recoveryPending:false,pausedCount:0,activeRuns:[],errors:[],legacyBlocked:false};
 const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{system:{config:async()=>({primaryHostId:'host-a'}) as never},hosts:{list:async()=>[makeHostResponse({id:'host-a'})]},threads:{listRunning:async()=>[]}},experimental_callHostRpc:async({method,input})=>{
  if(method==='readState')return verifiedHostResult('connected');
  const args=input as {action:string;instanceId:string};actions.push(args.action);
  if(args.action==='hold'){controller.holds.push({owner:'vpn-guard:'+args.instanceId,reason:'Protection'});controller.blocked=true;controller.pausedCount=1;}
  if(args.action==='release'){controller.holds=controller.holds.filter(h=>!h.owner.startsWith('vpn-guard:'));controller.recoveryPending=true;controller.blocked=true;}
  if(args.action==='pause'){controller.holds.push({owner:'manual',reason:'Raycast'});controller.blocked=true;}
  return {...controller};
 }});
 onTestFinished(()=>fake.harness.lifecycle.dispose());
 await plugin(fake.bb);
 await fake.harness.behavior.callRpc('setHosts',{hostIds:['host-a']});
 await fake.harness.behavior.callRpc('setAutomationCoordination',{enabled:true,executable:'/controller/oxi-auto'});
 await fake.harness.behavior.callRpc('setManualBlock',{blocked:true});
 await vi.waitFor(()=>expect(actions).toContain('hold'));
 await fake.harness.behavior.callRpc('automationAction',{action:'pause'});
 await fake.harness.behavior.callRpc('setManualBlock',{blocked:false});
 const status=statusSchema.parse(await fake.harness.behavior.callRpc('status',null));
 expect(status.automations.status).toMatchObject({recoveryPending:true,pausedCount:1});
 expect(actions).not.toContain('resume');
 await fake.harness.behavior.callRpc('automationAction',{action:'pause',reviewed:false});
 expect(controller.holds.some(h=>h.owner==='manual')).toBe(true);
});

it('strict mode rejects an old host response and controller failures remain visible',async()=>{
 const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{system:{config:async()=>({primaryHostId:'host-a'}) as never},hosts:{list:async()=>[makeHostResponse({id:'host-a'})]},threads:{listRunning:async()=>[]}},experimental_callHostRpc:async({method})=>{
  if(method==='readState')return {state:'connected'};
  throw Error('Controller offline');
 }});
 onTestFinished(()=>fake.harness.lifecycle.dispose());
 await plugin(fake.bb);
 await fake.harness.behavior.callRpc('setHosts',{hostIds:['host-a']});
 await fake.harness.behavior.callRpc('setMode',{mode:'enforce'});
 expect(await fake.harness.behavior.callRpc('networkDecision',{hostId:'host-a',provider:'codex'})).toMatchObject({allowed:false});
 await fake.harness.behavior.callRpc('setAutomationCoordination',{enabled:true,executable:'/controller/oxi-auto'});
 await vi.waitFor(async()=>expect(statusSchema.parse(await fake.harness.behavior.callRpc('status',null)).automations.error).toBe('Error: Automation controller unavailable.'));
 expect(statusSchema.parse(await fake.harness.behavior.callRpc('status',null)).automations.error).toBe('Error: Automation controller unavailable.');
 expect(statusSchema.parse(await fake.harness.behavior.callRpc('status',null)).coordinateAutomations).toBe(true);
 const logs=JSON.stringify(fake.harness.logEntries);
 expect(logs).toContain('controller_unavailable stage=host_rpc action=hold category=rpc_error');
 expect(logs).not.toContain('Controller offline');
});

it('only coordinates a machine block on the pinned controller host',async()=>{
 const actions:string[]=[];
 const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{
  system:{config:async()=>({primaryHostId:'server'}) as never},
  hosts:{list:async()=>['server','laptop'].map(id=>makeHostResponse({id}))},
  threads:{listRunning:async()=>[]},
 },experimental_callHostRpc:async({method,hostId,input})=>{
  if(method==='readState')return verifiedHostResult('connected');
  const args=input as {action:string;instanceId:string};actions.push(`${hostId}:${args.action}`);
  return {schema:'oxi-auto/protection-status/1',blocked:args.action==='hold',restoreRevision:'a'.repeat(64),holds:args.action==='hold'?[{owner:`vpn-guard:${args.instanceId}`,reason:'Protection'}]:[],recoveryPending:false,pausedCount:0,activeRuns:[],errors:[],legacyBlocked:false};
 }});
 onTestFinished(()=>fake.harness.lifecycle.dispose());
 await plugin(fake.bb);
 try {
  await fake.harness.behavior.callRpc('setHosts',{hostIds:['server','laptop']});
  await fake.harness.behavior.callRpc('setAutomationHost',{hostId:'server'});
  await fake.harness.behavior.callRpc('setAutomationCoordination',{enabled:true,executable:'/controller/oxi-auto'});
  await vi.waitFor(async()=>expect(statusSchema.parse(await fake.harness.behavior.callRpc('status',null)).automations.busy).toBe(false));
  await fake.harness.behavior.callRpc('setHostManualBlock',{hostId:'laptop',blocked:true});
  await vi.waitFor(async()=>expect(statusSchema.parse(await fake.harness.behavior.callRpc('status',null)).automations.busy).toBe(false));
  expect(actions).not.toContain('server:hold');
  await fake.harness.behavior.callRpc('automationAction',{action:'resume'});
  expect(actions).toContain('server:resume');
  await fake.harness.behavior.callRpc('setHostManualBlock',{hostId:'server',blocked:true});
  await vi.waitFor(()=>expect(actions).toContain('server:hold'));
  await expect(fake.harness.behavior.callRpc('automationAction',{action:'resume'})).rejects.toThrow('blocks');
 } finally {await fake.harness.lifecycle.dispose();}
});

it('keeps the pinned controller available after the observation grace expires for two offline peers',async()=>{
  const actions:string[]=[];
  const reads:string[]=[];
  const ids=['scheduler','controller','offline','missing'];
  let enrolled=true;
  const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{
    system:{config:async()=>({primaryHostId:'scheduler'}) as never},
    hosts:{list:async()=>ids.filter(id=>enrolled||id!=='missing').map(id=>
      makeHostResponse({id,status:!enrolled&&id==='offline'?'disconnected':'connected'}))},
    threads:{listRunning:async()=>[]},
  },experimental_callHostRpc:async({hostId,method,input})=>{
    if(method==='readState'){
      reads.push(hostId);
      return verifiedHostResult('connected');
    }
    const {action}=input as {action:string};
    actions.push(hostId+':'+action);
    return {schema:'oxi-auto/protection-status/1',blocked:false,holds:[],recoveryPending:false,
      pausedCount:0,activeRuns:[],errors:[],legacyBlocked:false};
  }});
  await plugin(fake.bb);
  const rpc=fake.harness.behavior.callRpc;
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now());
  try {
    await rpc('setHosts',{hostIds:ids});
    await rpc('setDirectHosts',{hostIds:['scheduler']});
    await rpc('setAutomationHost',{hostId:'controller'});
    enrolled=false;
    reads.length=0;
    await rpc('setMode',{mode:'enforce'});
    clock.mockReturnValue(Date.now()+95_000);
    await rpc('setAutomationCoordination',{enabled:true,executable:'/controller/oxi-auto'});
    await vi.waitFor(async()=>{
      const snapshot=statusSchema.parse(await rpc('status',null));
      expect(snapshot.automations.busy).toBe(false);
      expect(snapshot.automations.held).toBe(false);
      expect(snapshot.automations.error).toBeNull();
      expect(actions).toContain('controller:status');
      expect(snapshot.hosts.filter(h=>!h.available).map(h=>h.id)).toEqual(['offline','missing']);
      expect(snapshot.hosts.find(h=>h.id==='controller')?.vpn).toBe('connected');
    });
    expect(actions).not.toContain('controller:hold');
    expect(new Set(reads)).toEqual(new Set(['controller']));
  } finally {clock.mockRestore();await fake.harness.lifecycle.dispose();}
});
