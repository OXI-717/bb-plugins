import { afterEach,describe,expect,it,vi } from 'vitest';
import { createFakePluginHost,makeMessageDispatchHookContext } from '@get-bb/plugin-sdk/testing';
import plugin from './server.js';
import { MaintenanceLease } from './lease.js';
const A='00000000-0000-4000-8000-000000000001',B='00000000-0000-4000-8000-000000000002';
afterEach(()=>vi.restoreAllMocks());
describe('bounded owner pause',()=>{
  it('serializes competing acquisition, forbids foreign release and never extends a repeated acquire',async()=>{
    const store=vi.fn(async()=>{});const lease=new MaintenanceLease(store,()=>1000);
    const results=await Promise.allSettled([lease.acquire(A),lease.acquire(B)]);
    expect(results.map(x=>x.status)).toEqual(['fulfilled','rejected']);
    await expect(lease.release(B)).rejects.toThrow('another operation');
    expect(await lease.acquire(A)).toEqual({owner:A,createdAt:1000,expiresAt:1801000});
    expect(store).toHaveBeenCalledTimes(1);
  });
  it('uses one clock observation for the persisted duration',async()=>{
    let now=1000;let saved:unknown;
    const lease=new MaintenanceLease(async value=>{saved=value;},()=>now++);
    await lease.acquire(A);
    const restarted=new MaintenanceLease(async()=>{},()=>1005);
    await restarted.initialize(saved);expect(restarted.status()?.owner).toBe(A);
  });
  it('failed persistence does not activate pause',async()=>{
    const lease=new MaintenanceLease(async()=>{throw Error('storage failure');});
    await expect(lease.acquire(A)).rejects.toThrow('storage failure');expect(lease.status()).toBeNull();
  });
  it('expires across restart and old owner cannot release a newer lease',async()=>{
    let now=1000;let stored:unknown;
    const save=async(x:unknown)=>{stored=x;};const lease=new MaintenanceLease(save,()=>now);
    await lease.acquire(A);const restart=new MaintenanceLease(save,()=>now);await restart.initialize(stored);
    expect(restart.status()?.owner).toBe(A);now=1801001;expect(restart.status()).toBeNull();
    await restart.acquire(B);await expect(restart.release(A)).rejects.toThrow('another operation');expect(restart.status()?.owner).toBe(B);
    now=3601002;const expired=new MaintenanceLease(save,()=>now);await expired.initialize(stored);expect(expired.status()).toBeNull();expect(stored).toBeNull();
  });
  it('rejects malformed and unbounded persisted state',async()=>{
    const lease=new MaintenanceLease(async()=>{});
    await expect(lease.initialize({owner:A,createdAt:0,expiresAt:1e15})).rejects.toThrow();
  });
});
describe('BB dispatch queue integration',()=>{
  it('holds every dispatch including joins/retries on every host, persists reload, releases with recheck',async()=>{
    let {bb,harness}=createFakePluginHost({pluginId:'pool-maintenance'});
    try{
      await plugin(bb);
      const call=(args:string[])=>harness.behavior.runCli(args);
      expect((await call(['acquire','--owner',A,'--json'])).exitCode).toBe(0);
      const hook=harness.registrations.hooks['message.dispatch'];expect(hook).not.toBeNull();
      for(const attempt of ['start-turn','join-turn'] as const){
        const decision=await hook!(makeMessageDispatchHookContext({attempt}));
        expect(decision).toMatchObject({action:'wait',sendAt:expect.any(Number)});
        expect(JSON.stringify(decision)).not.toContain('reject');
      }
      ({bb,harness}=await harness.lifecycle.reload(plugin));
      expect(await harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext())).toMatchObject({action:'wait'});
      expect((await call(['release','--owner',B,'--json'])).exitCode).not.toBe(0);
      const released=await call(['release','--owner',A,'--json']);expect(released.exitCode,JSON.stringify(released)).toBe(0);
      expect(await harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext())).toEqual({action:'proceed'});
      expect(harness.inspection.recheckCount).toBe(1);
      expect(harness.inspection.sdk.calls).toEqual([]);
    }finally{await harness.lifecycle.dispose();}
  });
  it('persists a bounded extended drain without renewing an existing pause', async () => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let {bb, harness} = createFakePluginHost({pluginId: 'pool-maintenance'});
    try {
      await plugin(bb);
      const acquire = (owner: string) => harness.behavior.runCli(['acquire-drain', '--owner', owner, '--json']);
      expect((await acquire(A)).exitCode).toBe(0);
      expect(await harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext()))
        .toMatchObject({action: 'wait', sendAt: 3601000});
      now += 1000;
      expect((await acquire(A)).exitCode).toBe(0);
      expect((await acquire(B)).exitCode).not.toBe(0);
      ({bb, harness} = await harness.lifecycle.reload(plugin));
      expect(await harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext()))
        .toMatchObject({action: 'wait', sendAt: 3601000});
      now = 3601001;
      expect(await harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext()))
        .toEqual({action: 'proceed'});
    } finally {
      await harness.lifecycle.dispose();
    }
  });
  it('clock expiry clears dispatch decision without a watchdog or model call',async()=>{
    let now=1000;vi.spyOn(Date,'now').mockImplementation(()=>now);
    let {bb,harness}=createFakePluginHost({pluginId:'pool-maintenance'});
    try{
      await plugin(bb);await harness.behavior.runCli(['acquire','--owner',A,'--json']);
      now=1801001;
      expect(await harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext())).toEqual({action:'proceed'});
    }finally{await harness.lifecycle.dispose();}
  });
});
describe('who set the pause',()=>{
  const start=async()=>{
    const {bb,harness}=createFakePluginHost({pluginId:'pool-maintenance'});await plugin(bb);
    const call=async(args:string[],context={})=>{const result=await harness.behavior.runCli([...args,'--json'],context);return {...result,value:result.exitCode===0?JSON.parse(result.stdout):null};};
    return {bb,harness,call};
  };
  it.each([
    ['a thread',{threadId:'thr_synthetic',projectId:'proj_synthetic',cwd:'/synthetic'},{kind:'thread',threadId:'thr_synthetic',projectId:'proj_synthetic'}],
    ['a command outside a thread',{},{kind:'cli'}],
    ['a client with an unusable thread name',{threadId:'x\n"y'},{kind:'cli'}],
  ])('shows %s and hides the owner UUID, also after a reload',async(_name,context,setBy)=>{
    vi.spyOn(Date,'now').mockReturnValue(1000);
    const {harness,call}=await start();let current=harness;
    try{
      const acquired=await call(['acquire','--owner',A],context);
      expect(acquired.value).toEqual({lease:{owner:A,createdAt:1000,expiresAt:1801000,setBy},scope:'all-hosts-all-projects',schemaVersion:1});
      const expected={lease:{createdAt:1000,expiresAt:1801000,setBy},scope:'all-hosts-all-projects',schemaVersion:1};
      expect((await call(['status'])).value).toEqual(expected);
      current=(await harness.lifecycle.reload(plugin)).harness;
      const status=await current.behavior.runCli(['status','--json']);
      expect(JSON.parse(status.stdout)).toEqual(expected);
      expect(status.stdout).not.toContain(A);
      // A refusal does not name the UUID either.
      expect(JSON.stringify(await current.behavior.runCli(['acquire','--owner',B,'--json']))).not.toContain(A);
      expect(JSON.stringify(await current.behavior.runCli(['release','--owner',B,'--json']))).not.toContain(A);
    }finally{await current.lifecycle.dispose();}
  });
  it('keeps the first setter and the end when the owner repeats the acquisition from elsewhere',async()=>{
    let now=1000;vi.spyOn(Date,'now').mockImplementation(()=>now);
    const {harness,call}=await start();
    try{
      await call(['acquire-drain','--owner',A],{threadId:'thr_first'});now=2000;
      expect((await call(['acquire','--owner',A],{threadId:'thr_second'})).value.lease).toEqual({owner:A,createdAt:1000,expiresAt:3601000,setBy:{kind:'thread',threadId:'thr_first'}});
    }finally{await harness.lifecycle.dispose();}
  });
  it('tells the holder of a UUID whether it holds the pause',async()=>{
    const {harness,call}=await start();
    try{
      expect((await call(['status','--owner',A])).value).toMatchObject({lease:null,owned:false});
      await call(['acquire','--owner',A]);
      expect((await call(['status','--owner',A])).value.owned).toBe(true);
      const other=await call(['status','--owner',B]);
      expect(other.value.owned).toBe(false);expect(other.stdout).not.toContain(A);
      expect((await call(['status','--owner','guess'])).exitCode).not.toBe(0);
      expect((await call(['release','--owner',A])).value).toEqual({lease:null,scope:'all-hosts-all-projects',schemaVersion:1});
    }finally{await harness.lifecycle.dispose();}
  });
  it('takes over the pause of an earlier version and stores one that it can read',async()=>{
    vi.spyOn(Date,'now').mockReturnValue(2000);
    const {bb,harness}=createFakePluginHost({pluginId:'pool-maintenance'});
    try{
      await bb.storage.kv.set('pause',{owner:A,createdAt:1000,expiresAt:1801000});
      // The setter of some other pause does not count.
      await bb.storage.kv.set('pause-set-by',{owner:B,createdAt:1000,setBy:{kind:'cli'}});
      await plugin(bb);
      expect(JSON.parse((await harness.behavior.runCli(['status','--json'])).stdout).lease).toEqual({createdAt:1000,expiresAt:1801000,setBy:null});
      expect((await harness.behavior.runCli(['release','--owner',A,'--json'])).exitCode).toBe(0);
      await harness.behavior.runCli(['acquire','--owner',B,'--json'],{threadId:'thr_synthetic'});
      expect(await bb.storage.kv.get('pause')).toEqual({owner:B,createdAt:2000,expiresAt:1802000});
    }finally{await harness.lifecycle.dispose();}
  });
});
