import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {deferred,guardWithController,guardWithDirectScheduler} from './automation-test-host.js';
import {OBSERVATION_GRACE_MS} from './observation.js';

let s:Awaited<ReturnType<typeof guardWithController>>;
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});});
afterEach(async()=>{await s.dispose();vi.useRealTimers();});

const refused=(code:string)=>({schema:'bb-vpn-guard/automation-refusal/1',code});
const refuse=(action:string,code='snapshot_changed')=>s.answer((call,reply)=>call.action===action?refused(code):reply());
const diagnostics=()=>s.log().filter(line=>/controller_|coordination failed/.test(line));

it('names a refused recovery instead of calling the controller unavailable',async()=>{
  s=await guardWithController({recoveryPending:true});refuse('resume');
  await s.connect();
  const automations=await s.settle();
  expect(automations).toMatchObject({held:false,needsReconcile:true,error:'Error: Automation controller refused the action. (action=resume, code=snapshot_changed)'});
  expect(automations.status).toMatchObject({recoveryPending:true});
  // Monitoring matches the retry line exactly, so it must stay as it is.
  expect(diagnostics()).toEqual([
    'VPN Guard controller_refused action=resume code=snapshot_changed',
    'VPN Guard automation coordination failed; retry scheduled',
  ]);
  expect((await s.status()).events.map(event=>event.kind)).not.toContain('automation_restored');
});

it('never takes a refusal for a confirmed hold or release',async()=>{
  s=await guardWithController();await s.connect();await s.settle();
  refuse('hold','busy');
  await s.rpc('setManualBlock',{blocked:true});
  expect(await s.settle()).toMatchObject({held:true,needsReconcile:true,error:expect.stringContaining('action=hold, code=busy')});
  expect((await s.status()).events.map(event=>event.kind)).not.toContain('automation_hold');
  s.answer((_call,reply)=>reply());s.advance(5_000);await s.cycle();await s.settle();
  refuse('release','busy');
  await s.rpc('setManualBlock',{blocked:false});
  expect(await s.settle()).toMatchObject({held:true,needsReconcile:true,error:expect.stringContaining('action=release, code=busy')});
  expect((await s.status()).events.map(event=>event.kind)).not.toContain('automation_release');
});

it('does not trust an unknown refusal code',async()=>{
  s=await guardWithController({recoveryPending:true});refuse('resume','PRIVATE_REASON');
  await s.connect();
  expect(await s.settle()).toMatchObject({error:'Error: Automation controller unavailable.'});
  expect(diagnostics()[0]).toBe('VPN Guard controller_unavailable stage=response_validation action=resume category=invalid_response');
  expect(JSON.stringify([await s.status(),s.log()])).not.toContain('PRIVATE_REASON');
});

it('says that a slow controller ran out of time',async()=>{
  s=await guardWithController({recoveryPending:true});
  s.answer((call,reply)=>{
    if(call.action==='resume')throw Object.assign(new Error('Automation controller timed out. (action=resume, response=empty, signal=SIGTERM)'),{code:'rpc_error'});
    return reply();
  });
  await s.connect();
  expect(await s.settle()).toMatchObject({error:'Error: Automation controller timed out. (action=resume)'});
  expect(diagnostics()[0]).toBe('VPN Guard controller_unavailable stage=host_rpc action=resume category=timeout');
});

it('keeps the last failure visible while the next attempt runs and clears it on success',async()=>{
  s=await guardWithController({recoveryPending:true});refuse('resume');
  await s.connect();await s.settle();
  const finish=deferred();
  s.answer(async(call,reply)=>{if(call.action==='resume')await finish.promise;return reply();});
  s.advance(5_000);await s.cycle();await s.reached('resume',2);
  expect((await s.status()).automations).toMatchObject({busy:true,needsReconcile:true,error:expect.stringContaining('code=snapshot_changed')});
  finish.resolve();
  expect(await s.settle()).toMatchObject({needsReconcile:false,error:null,retryAt:null});
  expect((await s.status()).events.map(event=>event.kind)).toContain('automation_restored');
});

it('keeps a failure until the controller has answered',async()=>{
  s=await guardWithController();await s.connect();await s.settle();
  refuse('status','busy');
  s.advance(5_000);await s.cycle();
  expect((await s.settle()).error).toContain('code=busy');
  // Without a known server machine an attempt ends before it reaches any controller.
  s.server.known=false;
  const before=s.calls.length;
  s.advance(5_000);await s.cycle();
  expect((await s.settle()).error).toContain('code=busy');
  expect(s.calls).toHaveLength(before);
});

it('does not blame a new policy for an earlier failure',async()=>{
  s=await guardWithController();await s.connect();await s.settle();
  refuse('status','busy');
  s.advance(5_000);await s.cycle();
  expect((await s.settle()).error).toContain('code=busy');
  const finish=deferred();
  s.answer(async(_call,reply)=>{await finish.promise;return reply();});
  await s.rpc('setManualBlock',{blocked:true});await s.reached('hold');
  expect((await s.status()).automations).toMatchObject({busy:true,needsReconcile:true,error:null});
  finish.resolve();
  expect(await s.settle()).toMatchObject({held:true,error:null});
});

it('does not blame a corrected setting for the failure that it fixes',async()=>{
  s=await guardWithController();refuse('status','identity_unconfirmed');
  await s.connect();
  expect((await s.settle()).error).toContain('code=identity_unconfirmed');
  const finish=deferred();
  s.answer(async(_call,reply)=>{await finish.promise;return reply();});
  await s.rpc('setAutomationCoordination',{enabled:true,executable:'/corrected/oxi-auto'});await s.reached('status',2);
  expect((await s.status()).automations).toMatchObject({busy:true,error:null});
  finish.resolve();
  expect(await s.settle()).toMatchObject({error:null});
});

it('does not blame a hold that becomes necessary without any setting for an earlier failure',async()=>{
  s=await guardWithDirectScheduler();
  s.offline.add('scheduler');await s.cycle();await s.settle();
  refuse('status','busy');
  s.advance(OBSERVATION_GRACE_MS-1_000);await s.cycle();
  expect((await s.settle()).error).toContain('code=busy');
  const finish=deferred();
  s.answer(async(_call,reply)=>{await finish.promise;return reply();});
  s.advance(1_001);await s.cycle();await s.reached('hold');
  expect((await s.status()).automations).toMatchObject({busy:true,needsReconcile:true,error:null});
  finish.resolve();
  expect(await s.settle()).toMatchObject({held:true,error:null});
});

it('returns the outcome of an operator action together with its status',async()=>{
  s=await guardWithController();await s.connect();await s.settle();
  refuse('status','busy');
  s.advance(5_000);await s.cycle();
  expect((await s.settle()).error).toContain('code=busy');
  s.answer((_call,reply)=>reply());
  expect(await s.rpc('automationAction',{action:'pause'})).toMatchObject({automations:{error:null}});
  await s.settle();
});
