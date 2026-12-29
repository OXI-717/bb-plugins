import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createGuardNetworkCheck,type GuardDiagnostic} from './guard-network.js';
import {serverGuardRead} from './guard-server.js';
import {serverHostReader} from './server-host.js';
import {DIRECT_READ_OUTCOMES} from '../../../shared/direct-read-outcomes.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Both plugins and BB share one event loop, so every call between them waits for its turn twice:
// on the way there and on the way back. TURN is that wait on a busy server.
const TURN=100,HOST='host_poolserver';
type Version='V6'|'V5';
type Change='manual-block'|'guard-stops'|'exit-changes'|'machine-offline'|'machine-removed'|'machine-renamed';
const CHANGES:Change[]=['manual-block','guard-stops','exit-changes','machine-offline','machine-removed','machine-renamed'];

let dataDir='';
beforeEach(()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance','Date']});
  dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'guard-speed-'));
  fs.writeFileSync(path.join(dataDir,'host-id'),HOST);
});
afterEach(()=>{vi.useRealTimers();fs.rmSync(dataDir,{recursive:true,force:true});});
const hop=()=>new Promise<void>(resolve=>setTimeout(resolve,TURN));
/** Time passes in small steps. Between them everything that is ready to go on does so. */
async function until(done:()=>boolean,step=10,limit=9000){
  for(let at=0;at<limit&&!done();at+=step){
    await vi.advanceTimersByTimeAsync(step);
    await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
  }
  expect(done()).toBe(true);
}

/** `readMs`: how long BB takes to look the machine up, besides the way there and back. */
async function setup(version:Version,readMs=0){
  const world={change:undefined as Change|undefined};
  const events:GuardDiagnostic[]=[];
  const reads={machine:0,guard:0};
  const machine=async()=>{
    reads.machine++;await hop();
    if(readMs)await new Promise(resolve=>setTimeout(resolve,readMs));
    const change=world.change;
    const answer={id:HOST,status:change==='machine-offline'?'disconnected':'connected',lifecycle:{phase:'active'}};
    await hop();
    if(change==='machine-removed')throw Object.assign(Error('gone'),{status:404,code:'host_not_found'});
    return answer;
  };
  /** Guard's own order: its policy, for V5 the machine, and the policy once more. */
  const guard=async(version:Version)=>{
    reads.guard++;await hop();
    const base={schema:`bb-vpn-guard/network-decision/${version==='V6'?6:5}`,hostId:HOST,...(version==='V6'?{elapsedMs:0}:{})};
    const stopped=()=>world.change==='guard-stops';
    const refused=()=>world.change==='manual-block'?{...base,allowed:false,temporary:false,reason:'manual_block'}:
      // The machine is no longer direct and has no VPN.
      world.change==='exit-changes'?{...base,allowed:false,temporary:false,reason:'vpn_unavailable'}:undefined;
    let answer:unknown=refused(),failed=stopped();
    if(!failed&&!answer&&version==='V5'){
      const found=await machine().then(value=>value.status==='connected'?undefined:'host_unavailable',()=>'removed');
      failed=stopped();
      answer=refused()??(found==='removed'?{...base,allowed:false,temporary:false,reason:'vpn_unavailable'}:
        found?{...base,allowed:false,temporary:true,reason:found}:undefined);
    }
    await hop();
    if(failed)throw Object.assign(Error('not running'),{status:503,code:'plugin_not_running'});
    return answer??{...base,allowed:true,temporary:false,reason:'direct'};
  };
  const reader=serverHostReader({config:async()=>fs.readFileSync(path.join(dataDir,'host-id'),'utf8'),host:()=>machine(),dataDir:()=>dataDir,lifetime:new AbortController().signal});
  const check=createGuardNetworkCheck(serverGuardRead({serverHost:(signal,note)=>reader.connected(signal,note),
    decision:()=>guard(version)}),undefined,event=>events.push(event));
  /** One check. The change happens `at` milliseconds after its start. */
  const run=async(change?:Change,at=0,provider:'codex'|'claude'='codex')=>{
    const started=performance.now();
    const timer=change?setTimeout(()=>{
      world.change=change;
      if(change==='machine-renamed')fs.writeFileSync(path.join(dataDir,'host-id'),'host_other');
    },at):undefined;
    const result={outcome:'pending',ms:NaN};
    const done=(outcome:string)=>{result.outcome=outcome;result.ms=performance.now()-started;};
    void check(provider).then(value=>done(value??'allowed'),error=>done(error.code));
    await until(()=>result.outcome!=='pending');
    clearTimeout(timer);
    return result;
  };
  const restore=()=>{world.change=undefined;fs.writeFileSync(path.join(dataDir,'host-id'),HOST);};
  // The first check also learns the machine.
  await run();restore();events.length=0;reads.machine=reads.guard=0;
  return {run,restore,events,reads};
}

it.each(['codex','claude'] as const)('checks %s in two calls one after the other instead of three',async provider=>{
  const before=await setup('V5');
  expect(await before.run(undefined,0,provider)).toEqual({outcome:'direct',ms:6*TURN});
  expect(before.reads).toEqual({machine:2,guard:1});
  const after=await setup('V6');
  expect(await after.run(undefined,0,provider)).toEqual({outcome:'direct',ms:4*TURN});
  expect(after.reads).toEqual({machine:1,guard:1});
  expect(after.events).toMatchObject([{outcome:'direct',guardMs:0,stageMs:{'guard-rpc':2*TURN,'server-host-recheck':2*TURN}}]);
});

it.each(CHANGES.flatMap(change=>[0,1000].map(readMs=>[change,readMs] as const)))('notices no later than before: %s (machine read %i ms)',async(change,readMs)=>{
  /** The longest time between the change and a permission that did not see it. */
  const unseen=async(version:Version)=>{
    const f=await setup(version,readMs),length=(await f.run()).ms;
    let longest=0,refusedAll=true;
    for(let at=0;at<length;at+=readMs?TURN*2:TURN/2){
      const {outcome,ms}=await f.run(change,at+5);
      if(outcome==='direct')longest=Math.max(longest,ms-at-5);else expect(outcome).toMatch(/^VPN_GUARD_/);
      // Nothing of that permission is left: the next check sees the change, whenever it happened.
      refusedAll&&=(await f.run()).outcome.startsWith('VPN_GUARD_');
      f.restore();
      // After a refusal V5 looks the machine up first, which makes the next check longer. Start each point alike.
      expect((await f.run()).outcome).toMatch(/direct|VPN_GUARD_UNAVAILABLE/);expect(await f.run()).toEqual({outcome:'direct',ms:length});
    }
    expect(refusedAll).toBe(true);
    return longest;
  };
  const before=await unseen('V5'),after=await unseen('V6');
  expect(after).toBeLessThanOrEqual(before);
  // The way back of the answer and the read of the machine after it. A machine: only its way back.
  expect(after).toBeLessThanOrEqual(change.startsWith('machine')?TURN:3*TURN+readMs);
});

it.each([
  ['manual-block','VPN_GUARD_BLOCKED'],['exit-changes','VPN_GUARD_BLOCKED'],['guard-stops','VPN_GUARD_UNAVAILABLE'],
  ['machine-removed','VPN_GUARD_BLOCKED'],['machine-offline','VPN_GUARD_UNAVAILABLE'],['machine-renamed','VPN_GUARD_UNAVAILABLE'],
] as const)('refuses %s with the same code whoever reads the machine: %s',async(change,code)=>{
  for(const version of ['V5','V6'] as const)expect((await (await setup(version)).run(change,1)).outcome).toBe(code);
});

it.each(DIRECT_READ_OUTCOMES)('answers V6 by the table both plugins share: $name',async({read,answer})=>{
  let asked=(hostId:string):Promise<unknown>=>Promise.resolve({id:hostId,status:'connected',lifecycle:{phase:'active'}});
  const reader=serverHostReader({config:async()=>HOST,host:hostId=>asked(hostId),dataDir:()=>dataDir,lifetime:new AbortController().signal});
  const decision=vi.fn(async()=>({schema:'bb-vpn-guard/network-decision/6',hostId:HOST,elapsedMs:0,allowed:true,temporary:false,reason:'direct'}));
  const ask=serverGuardRead({serverHost:(signal,note)=>reader.connected(signal,note),decision});
  const answers:unknown[]=[];
  const check=createGuardNetworkCheck(async(...args)=>{const value=await ask(...args);answers.push(value);return value;});
  await check('codex');answers.length=0;decision.mockClear();
  asked=read;
  let outcome='';
  void check('codex').then(()=>{outcome='direct';},error=>{outcome=error.code;});
  await until(()=>outcome!=='');
  expect(answers[0]).toEqual({schema:'bb-vpn-guard/network-decision/6',hostId:HOST,elapsedMs:0,...answer});
  expect(outcome).toBe(answer.allowed?'direct':answer.temporary?'VPN_GUARD_UNAVAILABLE':'VPN_GUARD_BLOCKED');
  // Only a check without an answer is repeated, and Guard is the first to be asked again.
  const repeated=answer.reason==='timeout'||answer.reason==='check_failed';
  expect(decision).toHaveBeenCalledTimes(repeated?2:1);
});
