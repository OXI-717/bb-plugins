import {verifiedHostResult} from './vpn-test-fixture.js';
import {afterEach,beforeEach,expect,it,onTestFinished,vi} from 'vitest';
import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import plugin from './server.js';
import {statusSchema} from './contract.js';
import {AUTOMATION_FAILURE_CONFIRM_MS} from './automation-contract.js';

beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});});
afterEach(()=>{vi.useRealTimers();});

async function setup() {
 let failing=false;let calls=0;
 const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{system:{config:async()=>({primaryHostId:'host-a'}) as never},hosts:{list:async()=>[makeHostResponse({id:'host-a'})]},threads:{listRunning:async()=>[]}},experimental_callHostRpc:async({method})=>{
  if(method==='readState')return verifiedHostResult('connected');
  calls++;
  if(failing)throw Object.assign(Error('synthetic controller outage'),{code:'rpc_error'});
  return {schema:'oxi-auto/protection-status/1',blocked:false,holds:[],recoveryPending:false,pausedCount:0,activeRuns:[],errors:[],legacyBlocked:false};
 }});
 onTestFinished(()=>fake.harness.lifecycle.dispose());
 await plugin(fake.bb);
 const rpc=fake.harness.behavior.callRpc;
 await rpc('setHosts',{hostIds:['host-a']});
 await rpc('setAutomationCoordination',{enabled:true,executable:'/controller/oxi-auto'});
 const settle=async()=>vi.waitFor(async()=>expect(statusSchema.parse(await rpc('status',null)).automations.busy).toBe(false));
 await settle();
 const cycle=async()=>{const run=fake.harness.behavior.runService('reconcile');await Promise.resolve();run.controller.abort();await run.done.catch(()=>{});};
 const attempt=async()=>{const before=calls;await cycle();await vi.waitFor(()=>expect(calls).toBeGreaterThan(before));await settle();};
 const kinds=async()=>statusSchema.parse(await rpc('status',null)).events.map(e=>e.kind).filter(k=>k.startsWith('automation_'));
 return {setFailing:(v:boolean)=>{failing=v;},attempt,kinds,advance:(ms:number)=>vi.setSystemTime(Date.now()+ms)};
}

it('does not journal a controller failure that recovers within the confirmation window',async()=>{
 const s=await setup();
 s.setFailing(true);
 await s.attempt();
 s.advance(6_000);await s.attempt();
 s.advance(6_000);
 s.setFailing(false);await s.attempt();
 expect(await s.kinds()).toEqual([]);
});

it('journals a persistent controller failure once and its recovery once',async()=>{
 const s=await setup();
 s.setFailing(true);
 await s.attempt();
 s.advance(AUTOMATION_FAILURE_CONFIRM_MS-2_000);await s.attempt();
 expect(await s.kinds()).toEqual([]);
 // Retries are spaced by the 5 s controller backoff.
 s.advance(6_000);await s.attempt();
 expect(await s.kinds()).toEqual(['automation_failed']);
 s.advance(6_000);await s.attempt();
 expect(await s.kinds()).toEqual(['automation_failed']);
 s.advance(6_000);s.setFailing(false);await s.attempt();
 expect(await s.kinds()).toEqual(['automation_failed','automation_recovered']);
});
