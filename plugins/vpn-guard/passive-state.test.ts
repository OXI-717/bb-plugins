import {expect,it,vi} from 'vitest';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {readPassiveState,selectVpnEvidence,type Reader} from './passive-state.js';
import {readRemoteEvidence} from './remote-evidence.js';
import {readVpnEvidence} from './trusted-read.js';
import {evaluateVpnEvidence} from './vpn-evidence.js';
import {vpnProof} from './vpn-test-fixture.js';
import type {VpnEvidence} from './passive-state.js';
const ip='100.80.1.2';
function fixture(overrides:{iface?:string;external?:string;bound?:string;core?:boolean;exit?:boolean;online?:boolean;backend?:string;raw?:string}={}){
 const calls:[string,string[]][]=[];
 const read:Reader=async(file,args)=>{
  calls.push([file,args]);
  if(file==='/sbin/route')return 'interface: '+(args.at(-1)==='default'?(overrides.iface??'utun5'):(overrides.external??overrides.iface??'utun5'));
  if(file==='/sbin/ifconfig')return 'inet '+(overrides.bound??ip)+' --> '+ip;
  if(file==='/bin/ps')return overrides.core?' 1234 Wed Nov 11 12:00:00 2026 /Applications/Example.app/Contents/resources/bin/xray':'';
  return overrides.raw??JSON.stringify({BackendState:overrides.backend??'Running',Self:{TailscaleIPs:[ip]},ExitNodeStatus:overrides.exit===false?null:{ID:'example-exit',Online:overrides.online??true}});
 };
 return {read,calls};
}
it('accepts a stable Tailscale exit route using only status commands',async()=>{
 const {read,calls}=fixture();
 expect(await readPassiveState(read,'darwin',()=>1000)).toEqual({state:'connected',assurance:'system_ipv4',source:'tailscale',reason:'ok',updatedAt:1000,probeAt:null});
 expect(calls.length).toBe(10);
 expect(calls.every(([file,args])=>['/sbin/route','/sbin/ifconfig','/bin/ps','/Applications/Tailscale.app/Contents/MacOS/Tailscale'].includes(file)&&!args.some(arg=>['up','down','set','connect','disconnect'].includes(arg)))).toBe(true);
});
it('accepts INCY without a Tailscale installation',async()=>{
 const {read,calls}=fixture({iface:'utun244',core:true,raw:'invalid'});
 expect(await readPassiveState(read,'darwin')).toMatchObject({state:'connected',source:'incy'});
 expect(calls.map(([file])=>file)).toEqual(['/sbin/route','/sbin/route','/bin/ps','/sbin/route','/sbin/route','/bin/ps']);
});
it('requires a complete OS route read before allowing passive evidence',async()=>{
 const {read,calls}=fixture({iface:'utun244',core:true});
 const broken:Reader=async(file,args)=>{
  if(file==='/sbin/route'&&args.at(-1)==='1.1.1.1')throw Error('route unavailable');
  return read(file,args);
 };
 expect(await readPassiveState(broken,'darwin')).toMatchObject({state:'unknown'});
 expect(calls.some(([file])=>file.includes('Tailscale'))).toBe(false);
});
it.each([{exit:false},{online:false},{backend:'Stopped'},{iface:'en0'},{external:'en0'},{bound:'100.80.1.3'},{raw:'bad json'},{iface:'utun244',raw:'null'}])('denies unconfirmed or ambiguous VPN state %#',async options=>{
 expect(await readPassiveState(fixture(options).read,'darwin')).toMatchObject({state:'unknown',assurance:'invalid'});
});
it('rejects route changes during observation',async()=>{
 let n=0;const a=fixture().read,b=fixture({iface:'en0'}).read;
 expect(await readPassiveState((f,args)=>(++n<=5?a:b)(f,args),'darwin')).toMatchObject({state:'unknown'});
});
it('does not run macOS commands on other platforms or expose errors',async()=>{
 const {read,calls}=fixture();expect(await readPassiveState(read,'linux')).toMatchObject({state:'unknown'});expect(calls).toEqual([]);
 expect(JSON.stringify(await readPassiveState(async()=>{throw Error('sensitive');},'darwin'))).not.toContain('sensitive');
});
const now=1_800_000_000_000;
const proof=vpnProof(now);

it('returns a fresh verified file proof without reading the passive route',async()=>{
 const stored=evaluateVpnEvidence(proof,now);
 expect(stored).toMatchObject({state:'connected',assurance:'verified_ipv4'});
 const read=vi.fn(async()=>await readPassiveState(fixture().read,'darwin',()=>now));
 const evidence=await selectVpnEvidence('fixture-state',stored,read);
 expect(read).not.toHaveBeenCalled();
 expect(evidence).toBe(stored);
});

it.each([
 ['disconnected',evaluateVpnEvidence({...proof,state:'disconnected',reason:'no_route'},now)],
 ['failed probe',evaluateVpnEvidence({...proof,state:'disconnected',reason:'probe_failed',
   last_probe_attempt:{ts:proof.updated_unix,ok:false}},now)],
 ['invalid',evaluateVpnEvidence(null,now)],
 ['stale file',evaluateVpnEvidence(proof,now+91_000)],
 ['stale probe',evaluateVpnEvidence({...proof,traffic_probe_unix:proof.updated_unix-391},now)],
 ['unverified',{state:'connected',assurance:'unverified',reason:'ok',updatedAt:now,probeAt:null} as VpnEvidence],
] as const)('retains the passive fallback and prefers a separate exit route for %s',async(_name,stored)=>{
 const root=await mkdtemp(path.join(tmpdir(),'vpn-passive-'));
 try{
  const file=path.join(root,'state');
  await writeFile(file,'{}');
  const read=vi.fn(async()=>await readPassiveState(fixture({iface:'en0'}).read,'darwin',()=>now));
  expect(await selectVpnEvidence(file,stored,read)).toBe(stored);
  const fallback=await readPassiveState(fixture().read,'darwin',()=>now);
  expect(fallback).toMatchObject({source:'tailscale',state:'connected'});
  read.mockResolvedValueOnce(fallback);
  expect(await selectVpnEvidence(file,stored,read)).toBe(fallback);
  expect(read).toHaveBeenCalledTimes(2);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('uses passive evidence if the trusted file is absent',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'vpn-passive-'));
 try{
  const file=path.join(root,'missing');
  const stored=await readVpnEvidence(file,()=>now);
  expect(stored).toMatchObject({state:'unknown',assurance:'invalid'});
  const read=vi.fn(async()=>await readPassiveState(fixture().read,'darwin',()=>now));
  expect(await selectVpnEvidence(file,stored,read)).toMatchObject({source:'tailscale',state:'connected'});
  expect(read).toHaveBeenCalledOnce();
 }finally{await rm(root,{recursive:true,force:true});}
});

it('preserves existing INCY proof, and falls back only for a missing file',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'vpn-passive-'));
 try{
  const file=path.join(root,'state');
  const stored:VpnEvidence={state:'unknown',assurance:'invalid',reason:'probe_failed',updatedAt:null,probeAt:null};
  const passive=await readPassiveState(fixture({iface:'utun244',core:true}).read,'darwin');
  expect(await selectVpnEvidence(file,stored,async()=>passive)).toEqual(passive);
  await writeFile(file,'{}');
  expect(await selectVpnEvidence(file,stored,async()=>passive)).toEqual(stored);
  const ts=await readPassiveState(fixture().read,'darwin');
  expect(await selectVpnEvidence(file,stored,async()=>ts)).toEqual(ts);
 }finally{await rm(root,{recursive:true,force:true});}
});
it('validates passive state freshness and identity on server receipt',async()=>{
 const good=await readPassiveState(fixture().read,'darwin');
 const check=(e:VpnEvidence)=>readRemoteEvidence(async()=>({state:'connected',evidence:e}),()=>{});
 expect(await check(good)).toMatchObject({state:'connected'});
 for(const bad of [{updatedAt:Date.now()-11000},{updatedAt:Date.now()+10000},{source:undefined},{probeAt:Date.now()}]){
  expect(await check({...good,...bad})).toMatchObject({state:'unknown'});
 }
});

it('does not mistake an intentional INCY DNS bypass for VPN loss',async()=>{
 expect(await readPassiveState(fixture({iface:'utun244',external:'en0',core:true}).read,'darwin')).toMatchObject({state:'connected',source:'incy'});
});

it('recognizes INCY with an embedded core',async()=>{
 const {read}=fixture({iface:'utun244',external:'en0',core:true});
 expect(await readPassiveState((file,args)=>file==='/bin/ps'?Promise.resolve(' 1234 Wed Nov 11 12:00:00 2026 /Applications/incy.app/Contents/MacOS/incy'):read(file,args),'darwin')).toMatchObject({state:'connected',source:'incy'});
});
