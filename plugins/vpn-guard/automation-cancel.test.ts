import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import hostEntry from './host.js';
import {deferred,guardWithController,guardWithDirectScheduler,untilCancelled} from './automation-test-host.js';
import {OBSERVATION_GRACE_MS} from './observation.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

let dispose=async()=>{};
afterEach(async()=>{await dispose();dispose=async()=>{};});
async function guard(options:Parameters<typeof guardWithController>[0]={}) {
  const s=await guardWithController(options);
  dispose=async()=>{await s.dispose();};
  return s;
}

it.each(['status','resume'])('places a hold at once instead of waiting for a running %s',async action=>{
  const s=await guard({recoveryPending:true});
  s.answer((call,reply)=>call.action===action?untilCancelled(call):reply());
  await s.connect();await s.reached(action);
  await s.rpc('setManualBlock',{blocked:true});
  const automations=await s.settle();
  expect(s.actions().slice(-2)).toEqual([action,'hold']);
  expect(automations).toMatchObject({held:true,error:null,needsReconcile:false});
  expect((await s.status()).events.map(event=>event.kind)).not.toContain('automation_restored');
  // Cancelled work is superseded, not broken.
  expect(s.log().filter(line=>/controller_|coordination failed/.test(line))).toEqual([]);
});

it('takes the hold back at once when a block returns during a release',async()=>{
  const s=await guard();
  await s.connect();await s.settle();
  await s.rpc('setManualBlock',{blocked:true});await s.settle();
  s.answer((call,reply)=>call.action==='release'?untilCancelled(call):reply());
  await s.rpc('setManualBlock',{blocked:false});await s.reached('release');
  await s.rpc('setManualBlock',{blocked:true});
  expect(await s.settle()).toMatchObject({held:true,error:null});
  expect(s.actions().slice(-2)).toEqual(['release','hold']);
});

it('lets a block interrupt a recovery that the operator started',async()=>{
  const s=await guard();
  await s.connect();await s.settle();
  s.answer((call,reply)=>call.action==='resume'?untilCancelled(call):reply());
  const resume=s.rpc('automationAction',{action:'resume'}).then(()=>'resumed',(error:Error)=>error.message);
  await s.reached('resume');
  await s.rpc('setManualBlock',{blocked:true});
  expect(await resume).toContain('policy changed');
  expect(await s.settle()).toMatchObject({held:true,error:null});
  expect(s.actions().at(-1)).toBe('hold');
});

it.each(['status','resume'])('places an explicit pause at once instead of waiting for a running %s',async action=>{
  const s=await guard({recoveryPending:true});
  let interrupted=false;
  s.answer((call,reply)=>{
    if(call.action!==action||interrupted)return reply();
    interrupted=true;return untilCancelled(call);
  });
  await s.connect();await s.reached(action);
  await s.rpc('automationAction',{action:'pause'});
  expect(await s.settle()).toMatchObject({held:false,error:null,needsReconcile:false,status:{holds:[{owner:'manual'}]}});
  expect(s.actions().slice(s.actions().indexOf('pause')-1)).toEqual([action,'pause','status']);
  expect(s.log().filter(line=>/controller_|coordination failed/.test(line))).toEqual([]);
});

it('starts no recovery while an explicit pause is waiting',async()=>{
  const s=await guard({recoveryPending:true});
  const proof=deferred();
  // The status is known, but the VPN proof for the recovery is still on its way.
  s.answer((_call,reply)=>{
    s.evidence(async()=>{await proof.promise;return verifiedHostResult('connected');});
    return reply();
  });
  await s.connect();await s.reached('status');
  const pause=s.rpc('automationAction',{action:'pause'});
  proof.resolve();await pause;await s.settle();
  expect(s.actions()).not.toContain('resume');
  expect(s.journal.holds.map(hold=>hold.owner)).toEqual(['manual']);
});

it('stops a running recovery when the plugin unloads',async()=>{
  const s=await guard({recoveryPending:true});
  s.answer((call,reply)=>call.action==='resume'?untilCancelled(call):reply());
  await s.connect();
  const resume=await s.reached('resume');
  dispose=async()=>{};await s.dispose();
  expect(resume.signal?.aborted).toBe(true);
  expect(s.actions().at(-1)).toBe('resume');
});

it('never interrupts a running hold for a newer policy',async()=>{
  const s=await guard();
  await s.connect();await s.settle();
  const finish=deferred();
  s.answer(async(call,reply)=>{if(call.action==='hold')await finish.promise;return reply();});
  await s.rpc('setManualBlock',{blocked:true});
  const hold=await s.reached('hold');
  await s.rpc('setManualBlock',{blocked:false});
  expect(hold.signal?.aborted).toBe(false);
  finish.resolve();
  expect(await s.settle()).toMatchObject({held:false,error:null});
  expect(s.actions()).toContain('release');
});

it('never interrupts a running manual pause for a newer policy',async()=>{
  const s=await guard();
  await s.connect();await s.settle();
  const finish=deferred();
  s.answer(async(call,reply)=>{if(call.action==='pause')await finish.promise;return reply();});
  const action=s.rpc('automationAction',{action:'pause'}).catch(()=>undefined);
  const pause=await s.reached('pause');
  await s.rpc('setManualBlock',{blocked:true});
  expect(pause.signal?.aborted).toBe(false);
  finish.resolve();await action;await s.settle();
  expect(s.journal.holds.map(hold=>hold.owner.split(':')[0])).toEqual(['manual','vpn-guard']);
});

it('lets a running recovery finish when the new policy needs no hold',async()=>{
  const s=await guard({hosts:['host-a','host-b'],recoveryPending:true});
  const finish=deferred();
  s.answer(async(call,reply)=>{if(call.action==='resume')await finish.promise;return reply();});
  await s.connect();
  const resume=await s.reached('resume');
  // Neither another machine's block nor an unrelated setting concerns the scheduler.
  await s.rpc('setHostManualBlock',{hostId:'host-b',blocked:true});
  await s.rpc('setMode',{mode:'observe'});
  expect(resume.signal?.aborted).toBe(false);
  finish.resolve();
  expect(await s.settle()).toMatchObject({error:null,held:false,needsReconcile:false});
  expect(s.actions().filter(action=>action==='resume')).toHaveLength(1);
});

it('lets a running recovery finish when the operator asks to resume',async()=>{
  const s=await guard({recoveryPending:true});
  const finish=deferred();
  s.answer(async(call,reply)=>{if(call.action==='resume')await finish.promise;return reply();});
  await s.connect();
  const recovery=await s.reached('resume');
  const resume=s.rpc('automationAction',{action:'resume'});
  // By the time another request is answered, this one has reached Guard.
  await s.status();
  expect(recovery.signal?.aborted).toBe(false);
  finish.resolve();await resume;
  expect(await s.settle()).toMatchObject({error:null,held:false,needsReconcile:false});
});

describe('when a direct scheduler disappears without any policy change',()=>{
  beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});});
  afterEach(()=>{vi.useRealTimers();});
  /** The machine is gone, but its grace period still has a second left. */
  async function almostLost() {
    const s=await guardWithDirectScheduler();
    dispose=async()=>{await s.dispose();};
    s.offline.add('scheduler');await s.cycle();await s.settle();
    s.advance(OBSERVATION_GRACE_MS-1_000);
    return s;
  }

  it('interrupts a running recovery',async()=>{
    const s=await almostLost();
    s.journal.recoveryPending=true;
    s.answer((call,reply)=>call.action==='resume'?untilCancelled(call):reply());
    await s.cycle();await s.reached('resume');
    s.advance(1_001);await s.cycle();
    expect(await s.settle()).toMatchObject({held:true,error:null});
    expect(s.actions().slice(-2)).toEqual(['resume','hold']);
    expect(s.log().filter(line=>/controller_|coordination failed/.test(line))).toEqual([]);
  });

  it('starts no recovery after a release that was already running',async()=>{
    const s=await almostLost();
    await s.rpc('setHostManualBlock',{hostId:'scheduler',blocked:true});await s.settle();
    const saved=deferred();
    const save=s.fake.bb.storage.kv.set.bind(s.fake.bb.storage.kv);
    s.fake.bb.storage.kv.set=async(key,value)=>{if(key==='automation-hold-binding-v1'&&value===null)await saved.promise;return save(key,value);};
    await s.rpc('setHostManualBlock',{hostId:'scheduler',blocked:false});await s.reached('release');
    s.advance(1_001);await s.cycle();
    saved.resolve();
    expect(await s.settle()).toMatchObject({held:true,error:null});
    expect(s.actions().slice(-2)).toEqual(['release','hold']);
  });
});

async function controllerScript(body:string) {
  const directory=await mkdtemp(path.join(tmpdir(),'vpn-guard-controller-'));
  dispose=()=>rm(directory,{recursive:true,force:true});
  const executable=path.join(directory,'oxi-auto');
  const started=path.join(directory,'started');
  await writeFile(executable,`#!/bin/sh\necho $$ > '${started}'\n${body}\n`,{mode:0o755});
  return {executable,started};
}
function running(pid:number) {
  try {process.kill(pid,0);return true;} catch {return false;}
}

/** The real host handler, as the plugin worker runs it. */
const command=(executable:string,action:string,signals:{call?:AbortSignal;worker?:AbortSignal})=>{
  const live=new AbortController().signal;
  const {handlers}=hostEntry as unknown as {handlers:{automation:(input:unknown,context:unknown)=>Promise<unknown>}};
  return handlers.automation({action,executable,instanceId:'test'},{signal:signals.call??live,lifecycle:{signal:signals.worker??live}});
};

it.each(['call','worker'] as const)('stops the controller process when the %s ends',async owner=>{
  const {executable,started}=await controllerScript('exec sleep 30');
  const cancel=new AbortController();
  const outcome=command(executable,'resume',{[owner]:cancel.signal}).catch((error:Error)=>error);
  const pid=await vi.waitFor(async()=>{
    const value=Number(await readFile(started,'utf8'));
    if(!value)throw new Error('The controller has not started');
    return value;
  });
  expect(running(pid)).toBe(true);
  cancel.abort();
  expect(await outcome).toMatchObject({message:'Automation controller call was cancelled. (action=resume, response=empty)'});
  await vi.waitFor(()=>expect(running(pid)).toBe(false));
});

it.each(['hold','pause'])('lets a started %s finish even when its call is cancelled',async action=>{
  const report=JSON.stringify({schema:'oxi-auto/protection-status/1',blocked:true,holds:[],recoveryPending:true,pausedCount:0,activeRuns:[],errors:[],legacyBlocked:false});
  const {executable,started}=await controllerScript(`sleep 0.3\necho '${report}'`);
  const cancel=new AbortController();
  const outcome=command(executable,action,{call:cancel.signal});
  await vi.waitFor(()=>access(started));
  cancel.abort();
  expect(await outcome).toMatchObject({blocked:true,recoveryPending:true});
});

it('does not start the controller for a call that is already cancelled',async()=>{
  const {executable,started}=await controllerScript('exit 0');
  await expect(command(executable,'status',{call:AbortSignal.abort()})).rejects.toThrow();
  await expect(access(started)).rejects.toThrow();
});
