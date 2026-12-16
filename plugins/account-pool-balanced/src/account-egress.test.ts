import http from 'node:http';
import {randomBytes} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import {AccountEgress,EgressUnavailable,egressProfileSchema} from './account-egress.js';
import type {PoolKvStorage} from './core-storage.js';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222';
const profile={id:'node-one',version:1,label:'Test exit',node:'node-one',hostIds:['host-one'],transport:'ssh-connect' as const,endpoint:'http://127.0.0.1:19081',dns:'remote' as const,ipv4:true as const,ipv6:false as const,failure:'closed' as const,expectedExit:['192.0.2.1'],assurance:'proxy-enforced' as const};
function storage():PoolKvStorage{
 const m=new Map<string,unknown>();return {get:async k=>structuredClone(m.get(k)),set:async(k,v)=>{m.set(k,structuredClone(v));},delete:async k=>{m.delete(k);},list:async()=>[...m.keys()]};
}
const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();for(const close of cleanup.splice(0).reverse())await close();});
it('requires immutable configured versions and a real account; preserves account flags',async()=>{
 const e=new AccountEgress(storage(),async()=>'host-one',async id=>id===a);cleanup.push(()=>e.close());
 await e.initialize();await e.configure(profile);await e.bind(a,{id:profile.id,version:1});
 await expect(e.bind(b,{id:profile.id,version:1})).rejects.toThrow('Account unavailable');
 await expect(e.configure({...profile,endpoint:'http://127.0.0.1:19082'})).rejects.toThrow('immutable');
 await expect(e.bind(a,{id:profile.id,version:2})).rejects.toThrow('first');
 expect((await e.acquire(b)).assigned).toBe(false);
 for(const endpoint of ['http://proxy.example:80','http://user:pass@127.0.0.1:80','https://127.0.0.1:80','http://127.0.0.1:80/bypass'])expect(egressProfileSchema.safeParse({...profile,endpoint}).success).toBe(false);
});
it('pins account and version across edits and server restart without changing process proxy',async()=>{
 const kv=storage(),e=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>e.close());
 await e.configure(profile);await e.bind(a,{id:profile.id,version:1});
 const initial=await e.acquire(a,'trusted-session');
 const transient=await e.acquire(a), ordinary=await e.acquire(b);
 await e.configure({...profile,version:2,endpoint:'http://127.0.0.1:19082'});await e.bind(a,{id:profile.id,version:2});
 expect((await e.acquire(a,'trusted-session')).profile?.version).toBe(1);
 expect(()=>initial.assertCurrent!()).not.toThrow();
 expect(()=>transient.assertCurrent!()).toThrow(EgressUnavailable);
 expect((await e.acquire(a,'new-session')).profile?.version).toBe(2);
 expect((await e.acquire(b,'trusted-session')).assigned).toBe(false);
 await e.bind(b,{id:profile.id,version:1});
 expect(()=>ordinary.assertCurrent!()).toThrow(EgressUnavailable);
 const restarted=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>restarted.close());await restarted.initialize();
 expect((await restarted.acquire(a,'trusted-session')).profile?.version).toBe(1);
 const observed=vi.fn(async(_input:unknown,init?:RequestInit)=>{expect((init as any).dispatcher).toBeDefined();expect(init?.redirect).toBe('error');return Response.json({ok:true});});
 vi.stubGlobal('fetch',observed);
 vi.stubEnv('NO_PROXY','*');vi.stubEnv('HTTPS_PROXY','http://127.0.0.1:1');
 await initial.fetch(false)!('https://model.example/v1');expect(observed).toHaveBeenCalledOnce();
 expect(process.env.HTTPS_PROXY).toBe('http://127.0.0.1:1');
});
it('persists display names per version without changing routing or saved pins', async () => {
  const kv = storage();
  const egress = new AccountEgress(kv, async () => 'host-one', async () => true);
  cleanup.push(() => egress.close());
  const ref = {id: profile.id, version: 1};
  await egress.configure(profile);
  await egress.configure({...profile, version: 2});
  await egress.bind(a, ref);
  await egress.acquire(a, 'existing-conversation');
  const before = egress.snapshot();

  await egress.setDisplayName(ref, 'full-node-name');
  await expect(egress.setDisplayName({...ref, version: 3}, 'unknown')).rejects.toThrow('not found');
  expect((await egress.acquire(a, 'existing-conversation')).profile).toEqual(profile);
  expect(egress.snapshot()).toEqual(before);

  const restarted = new AccountEgress(kv, async () => 'host-one', async () => true);
  cleanup.push(() => restarted.close());
  await restarted.initialize();
  expect(restarted.displaySnapshot()).toEqual({...before, displayNames: {'node-one:1': 'full-node-name'}});
});
it('uses current bindings for warm unassigned conversations',async()=>{
 const kv=storage(),e=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>e.close());
 expect((await e.acquire(a,'already-warm')).assigned).toBe(false);
 await e.configure(profile);await e.bind(a,{id:profile.id,version:1});
 expect((await e.acquire(a,'already-warm')).assigned).toBe(true);
 expect((await e.acquire(a,'started-after-binding')).profile?.version).toBe(1);
 const restarted=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>restarted.close());await restarted.initialize();
 expect((await restarted.acquire(a,'already-warm')).assigned).toBe(true);
 expect((await restarted.acquire(b,'already-warm')).assigned).toBe(false);
 await restarted.bind(b,{id:profile.id,version:1});
 expect((await restarted.acquire(b,'already-warm')).assigned).toBe(true);
 expect((await restarted.acquire(b,'new-after-b-binding')).assigned).toBe(true);
 expect((await restarted.acquire(a,'new-after-b-binding')).assigned).toBe(true);
});
it('rejects unsupported server hosts and IPv6 destinations',async()=>{
 const e=new AccountEgress(storage(),async()=>'host-two',async()=>true);cleanup.push(()=>e.close());
 await e.configure(profile);await e.bind(a,{id:profile.id,version:1});await expect(e.acquire(a)).rejects.toBeInstanceOf(EgressUnavailable);
});
it('refuses new route decisions at capacity without evicting a warm unassigned route',async()=>{
 const kv=storage(),pins=Object.fromEntries(Array.from({length:4095},(_,i)=>['assigned-'+i,{accountId:a,ref:{id:profile.id,version:1}}]));
 await kv.set('account-egress-v1',{schema:1,profiles:[profile],bindings:{[a]:{id:profile.id,version:1}},pins,unassigned:{warm:[a]}});
 const e=new AccountEgress(kv,async()=>'host-one',async id=>id===a);cleanup.push(()=>e.close());await e.initialize();
 expect((await e.acquire(a,'warm')).assigned).toBe(true);
 expect((await e.acquire(a,'assigned-0')).assigned).toBe(true);
 expect((await e.acquire(a,'new')).assigned).toBe(true);expect(e.snapshot().pins.new).toBeUndefined();
 expect((await e.acquire(b,'unrelated-provider')).assigned).toBe(false);
 expect((await e.acquire(a,'warm')).assigned).toBe(true);
});
it('keeps ordinary traffic working at historical capacity in real SDK storage and refuses new assignments',async()=>{
 const host=createFakePluginHost({pluginId:'account-pool-balanced'}),kv=host.bb.storage.kv;
 cleanup.push(()=>host.harness.lifecycle.dispose());
 await kv.set('account-egress-v1',{schema:1,profiles:[],bindings:{},pins:{},unassigned:Object.fromEntries(Array.from({length:4096},(_,i)=>['s'+i.toString(36),[a]]))});
 const e=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>e.close());await e.initialize();
 expect((await e.acquire(a,'new-ordinary')).assigned).toBe(false);
 await e.configure(profile);
 await expect(e.bind(a,{id:profile.id,version:1})).rejects.toThrow('tracking capacity');
 const restarted=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>restarted.close());await restarted.initialize();
 expect((await restarted.acquire(a,'new-after-restart')).assigned).toBe(false);
 await expect(restarted.bind(a,{id:profile.id,version:1})).rejects.toThrow('tracking capacity');
});
it('bounds real KV bytes without making unassigned traffic a storage quota or giving assigned traffic direct fallback',async()=>{
 const host=createFakePluginHost({pluginId:'account-pool-balanced'}),kv=host.bb.storage.kv;
 cleanup.push(()=>host.harness.lifecycle.dispose());
 const e=new AccountEgress(kv,async()=>'host-one',async()=>true);cleanup.push(()=>e.close());
 await e.configure(profile);await e.bind(b,{id:profile.id,version:1});await e.acquire(b,'warm-assigned');
 for(let i=0;i<130;i++)expect((await e.acquire(a,randomBytes(1530).toString('base64'))).assigned).toBe(false);
 expect(Buffer.byteLength(JSON.stringify(await kv.get('account-egress-v1')))).toBeLessThan(256*1024);
 expect(e.snapshot().assignmentBlocked).toBe(true);
 expect((await e.acquire(a,'ordinary-after-byte-cap')).assigned).toBe(false);
 expect((await e.acquire(b,'warm-assigned')).assigned).toBe(true);
 expect((await e.acquire(b,'y'.repeat(2040))).assigned).toBe(true);expect(e.snapshot().pins['y'.repeat(2040)]).toBeUndefined();
 await expect(e.bind(a,{id:profile.id,version:1})).rejects.toThrow('tracking capacity');
});
it('sends CONNECT to the assigned socket despite NO_PROXY; socket failure never reaches the origin',async()=>{
 let connects=0,direct=0;
 const origin=http.createServer((_q,r)=>{direct++;r.end('direct');});
 await new Promise<void>(r=>origin.listen(0,'127.0.0.1',r));cleanup.push(()=>new Promise<void>(r=>origin.close(()=>r())));
 const proxy=http.createServer();proxy.on('connect',(_request,socket)=>{connects++;socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');});
 await new Promise<void>(r=>proxy.listen(0,'127.0.0.1',r));
 const port=(proxy.address() as any).port,originPort=(origin.address() as any).port;
 const e=new AccountEgress(storage(),async()=>'host-one',async()=>true);cleanup.push(()=>e.close());
 await e.configure({...profile,endpoint:`http://127.0.0.1:${port}`});await e.bind(a,{id:profile.id,version:1});
 const route=await e.acquire(a);vi.stubEnv('NO_PROXY','*');
 await expect(route.fetch(false)!(`https://127.0.0.1:${originPort}/`)).rejects.toBeInstanceOf(EgressUnavailable);
 expect(connects).toBe(1);expect(direct).toBe(0);
 await new Promise<void>(r=>proxy.close(()=>r()));
 await expect(route.fetch(false)!(`https://127.0.0.1:${originPort}/`)).rejects.toBeInstanceOf(EgressUnavailable);
 expect(connects).toBe(1);expect(direct).toBe(0);
});
it('revalidates the server host for warm sessions and refuses IPv6 before dispatch',async()=>{
 let host='host-one';
 const e=new AccountEgress(storage(),async()=>host,async()=>true);cleanup.push(()=>e.close());
 await e.configure(profile);await e.bind(a,{id:profile.id,version:1});
 const route=await e.acquire(a,'session');const outgoing=vi.spyOn(globalThis,'fetch');
 await expect(route.fetch(false)!('https://[::1]/')).rejects.toBeInstanceOf(EgressUnavailable);
 host='host-two';await expect(e.acquire(a,'session')).rejects.toBeInstanceOf(EgressUnavailable);
 await expect(route.fetch(false)!('https://model.example/')).rejects.toBeInstanceOf(EgressUnavailable);
 expect(outgoing).not.toHaveBeenCalled();
});
it('reports which accounts keep a conversation on its recorded route decision',async()=>{
 const e=new AccountEgress(storage(),async()=>'host-one',async()=>true);cleanup.push(()=>e.close());
 await e.initialize();await e.configure(profile);await e.bind(a,{id:profile.id,version:1});
 // No conversation, or one nothing is recorded for yet: either decision is still open.
 expect(e.compatible(a,null)).toBe(true);expect(e.compatible(a,'new')).toBe(true);expect(e.compatible(b,'new')).toBe(true);
 // Pinned to an assigned account: only that account.
 await e.acquire(a,'pinned');
 expect(e.compatible(a,'pinned')).toBe(true);expect(e.compatible(b,'pinned')).toBe(false);
 // Recorded without a profile: never an account that has one.
 await e.acquire(b,'plain');
 expect(e.compatible(b,'plain')).toBe(true);expect(e.compatible(a,'plain')).toBe(true);
 // Unbinding changes new decisions only; it makes the account plain for a plain conversation.
 await e.bind(a,null);expect(e.compatible(a,'plain')).toBe(true);expect(e.compatible(b,'pinned')).toBe(false);
});
it('prunes expired and removed decisions without changing the persisted schema',async()=>{
 const kv=storage();const clock=40*86400000;const seen=new Map([['expired',1],['warm',clock]]);
 const e=new AccountEgress(kv,async()=>'host-one',async id=>id===a,undefined,()=>clock,undefined,key=>seen.get(key)??null,async key=>key==='expired'?1:null);
 cleanup.push(()=>e.close());
 await kv.set('account-egress-v1',{schema:1,profiles:[profile],bindings:{},pins:{expired:{accountId:a,ref:{id:profile.id,version:1}},warm:{accountId:a,ref:{id:profile.id,version:1}}},unassigned:{removed:[b],unknown:[a]},assignmentBlocked:true});
 await e.initialize();
 expect(Object.keys(e.snapshot().pins)).toEqual(['warm']);expect(e.snapshot().unassigned).toEqual({unknown:[a]});expect(e.snapshot().assignmentBlocked).toBe(false);
 expect(e.capacity()).toMatchObject({decisions:2,maxDecisions:4096});
});
it('retains unknown-age and recently used routes without evidence of termination',async()=>{
 const kv=storage();let clock=40*86400000;
 await kv.set('account-egress-v1',{schema:1,profiles:[],bindings:{},pins:{},unassigned:{idle:[a],active:[a]},assignmentBlocked:false});
 const e=new AccountEgress(kv,async()=>'host-one',async()=>true,undefined,()=>clock);cleanup.push(()=>e.close());await e.initialize();
 clock+=29*86400000;await e.acquire(a,'active');
 clock+=2*86400000;await e.cleanup();
 expect(e.snapshot().unassigned).toEqual({idle:[a],active:[a]});
});

it('releases memory bookkeeping after the last account decision disappears',async()=>{
 const kv=storage();let present=true,clock=40*86400000;
 const e=new AccountEgress(kv,async()=>'host-one',async()=>present,undefined,()=>clock);cleanup.push(()=>e.close());
 await e.initialize();await e.configure(profile);await e.bind(a,{id:profile.id,version:1});await e.acquire(a,'gone');
 clock+=3600001;await e.cleanup();expect(e.capacity()).toMatchObject({trackedKeys:1,cachedRoutes:1});
 present=false;clock+=3600001;await e.cleanup();
 expect(e.capacity()).toMatchObject({decisions:0,trackedKeys:0,cachedRoutes:0});
 clock+=3600001;await e.cleanup();expect(e.capacity()).toMatchObject({trackedKeys:0,cachedRoutes:0});
});

it('recovers a byte-full legacy registry without losing route decisions across restart',async()=>{
 const host=createFakePluginHost({pluginId:'account-pool-balanced'}),kv=host.bb.storage.kv;
 cleanup.push(()=>host.harness.lifecycle.dispose());
 const ref={id:profile.id,version:1};
 const key=(i:number,thread:boolean)=>JSON.stringify(thread?['fixture','project','thread-'+i,'codex']:['codex','fixture','session-'+i]);
 const pins=Object.fromEntries(Array.from({length:361},(_,i)=>[key(i,i<243),{accountId:a,ref}]));
 const ids=[a,b,'33333333-3333-4333-8333-333333333333','44444444-4444-4444-8444-444444444444'];
 const unassigned=Object.fromEntries(Array.from({length:1003},(_,i)=>
   [key(400+i,i<983),ids.slice(0,i<529?1:i<852?2:i<977?3:4)]));
 const state={schema:1,profiles:[profile],bindings:{[a]:ref},pins,unassigned,assignmentBlocked:true};
 const size=()=>Buffer.byteLength(JSON.stringify(state));
 function padKeys(map:Record<string,unknown>,target:number){
   const keys=Object.keys(map);
   let remaining=target-Buffer.byteLength(JSON.stringify(map));
   for(const [i,k] of keys.entries()){
     const pad=Math.floor(remaining/(keys.length-i));
     remaining-=pad;
     const parts=JSON.parse(k);
     parts[1]+='x'.repeat(pad);
     map[JSON.stringify(parts)]=map[k];
     delete map[k];
   }
   expect(Buffer.byteLength(JSON.stringify(map))).toBe(target);
 }
 padKeys(pins,103413);
 padKeys(unassigned,245757-size()+Buffer.byteLength(JSON.stringify(unassigned)));
 expect(size()).toBe(245757);
 await kv.set('account-egress-v1',state);
 const load=async()=>{
   const e=new AccountEgress(kv,async()=>'host-one',async()=>true);
   cleanup.push(()=>e.close());await e.initialize();return e;
 };
 const e=await load();
 expect(e.snapshot()).toEqual({...state,assignmentBlocked:false});
 expect(e.capacity().decisions).toBe(2015);
 expect(e.capacity().bytes).toBeLessThan(128*1024);
 const saved=await kv.get('account-egress-v1');
 expect(saved).toEqual({...state,assignmentBlocked:false,pins:expect.stringMatching(/^z1:/),unassigned:expect.stringMatching(/^z1:/)});
 expect(e.pinnedAccount(Object.keys(pins)[0]!)).toBe(a);
 await e.bind(b,ref);
 await e.acquire(b,'fresh');
 await e.acquire(b,Object.keys(unassigned)[0]);
 const next=await load();
 expect(next.snapshot()).toEqual({...state,assignmentBlocked:false,bindings:{[a]:ref,[b]:ref},
   pins:{...pins,fresh:{accountId:b,ref}}});
 expect(next.capacity().bytes).toBe(Buffer.byteLength(JSON.stringify(await kv.get('account-egress-v1'))));
});

it('retains old live routes, protective decisions and recent deletions',async()=>{
 const kv=storage(),now=40*86400000;
 const pin={accountId:a,ref:{id:profile.id,version:1}};
 const state={schema:1,profiles:[profile],bindings:{[a]:pin.ref},pins:{archived:pin,manual:pin,recent:pin},
   unassigned:{active:[a],unknown:[b]},assignmentBlocked:false};
 await kv.set('account-egress-v1',state);
 const e=new AccountEgress(kv,async()=>'host-one',async()=>true,undefined,()=>now,undefined,
   key=>key==='unknown'?null:1,async key=>key==='recent'?now-1:null);
 cleanup.push(()=>e.close());await e.initialize();
 expect(e.snapshot()).toEqual(state);
});

it('fails closed without overwriting corrupt, oversized or mixed compact records',async()=>{
 const kv=storage();
 const pack=(json:string)=>'z1:'+deflateSync(json).toString('base64');
 const empty=pack('{}');
 for(const unassigned of [{},'z2:broken',empty+'!',pack('{"duplicate":[],"duplicate":[]}'),pack(' '.repeat(1024*1024)+'{}'),
    pack(JSON.stringify(Object.fromEntries(Array.from({length:2049},(_,i)=>[i,[a,b]]))))]){
   const stored={schema:1,profiles:[],bindings:{},pins:empty,unassigned,assignmentBlocked:true};
   await kv.set('account-egress-v1',stored);
   const e=new AccountEgress(kv,async()=>'host-one',async()=>true);
   await expect(e.initialize()).rejects.toThrow('Invalid egress registry');
   expect(await kv.get('account-egress-v1')).toEqual(stored);
   await e.close();
 }
});
