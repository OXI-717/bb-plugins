import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {chmod,link,mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createExternalTaskInspector,inspectExternalTask} from './native-external-task.js';
import type {NativeExternalTaskCheck} from './native-probe-wire.js';

// Synthetic identifiers only. Receipts live in a temporary tree whose trusted
// owner is the test user; the production inspector keeps uid 0 and the fixed path.
const check:NativeExternalTaskCheck={
  bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',
  pidNamespace:'pid:[4026531836]',
  controllerPid:23456,
  unit:'oxi-agy-0123456789abcdef0123456789abcdef.service',
  leaseId:'5f0c1c0e-6d0b-4f43-9a55-0d6a3d1f0a01',
  sessionId:'9b2e4a67-3c1d-4e8f-8a10-2f4b6c8d0e02',
  poolScope:'a'.repeat(64),
};
const invocation='fedcba9876543210fedcba9876543210';
const otherInvocation='0123456789abcdef0123456789abcdef';
const otherBoot='7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const otherId='11111111-2222-4333-8444-555555555555';
const segments=['var','lib','oxi-agy-native','task-receipts'];
// Property order and empty values as the service manager prints them.
const missingUnit='LoadState=not-found\nActiveState=inactive\nInvocationID=\nMainPID=0\nControlGroup=\n';
const unitShow=(active:string,invocationId=invocation,mainPid='0',group=`/system.slice/${check.unit}`)=>
  `LoadState=loaded\nActiveState=${active}\nMainPID=${mainPid}\nControlGroup=${group}\nInvocationID=${invocationId}\n`;
const receipt=(overrides:Record<string,unknown>={})=>({
  version:1,outcome:'bound',unit:check.unit,bootId:check.bootId,controllerPid:check.controllerPid,
  pidNamespace:check.pidNamespace,leaseId:check.leaseId,sessionId:check.sessionId,poolScope:check.poolScope,
  workerIdentity:{invocationId:invocation},...overrides,
});

describe('external task launch receipt',()=>{
  let root:string;
  let receipts:string;
  let cgroups:string;
  let host:{boot:string;namespace:string;controllerGone:boolean;unit:string|Error;platform:NodeJS.Platform;uid:number};
  const file=(unit=check.unit)=>path.join(receipts,`${unit}.json`);
  const inspector=(receiptSegments=segments)=>createExternalTaskInspector({
    anchor:root,segments:receiptSegments,trustedUid:host.uid,cgroupRoot:cgroups,platform:()=>host.platform,
    bootId:async()=>host.boot,pidNamespace:async()=>host.namespace,processGone:()=>host.controllerGone,
    systemctl:async()=>{if(host.unit instanceof Error)throw host.unit;return host.unit;},
  });
  const inspect=(input:NativeExternalTaskCheck=check)=>inspector()(input);
  async function write(value:unknown,mode=0o640,name=file()){
    await writeFile(name,typeof value==='string'?value:JSON.stringify(value));
    await chmod(name,mode);
  }
  beforeEach(async()=>{
    root=await mkdtemp(path.join(tmpdir(),'external-task-'));
    receipts=path.join(root,...segments);
    cgroups=path.join(root,'cgroup');
    await mkdir(receipts,{recursive:true});
    for(let depth=1;depth<segments.length;depth++)await chmod(path.join(root,...segments.slice(0,depth)),0o755);
    await chmod(receipts,0o750);
    await mkdir(path.join(cgroups,'system.slice'),{recursive:true});
    await writeFile(path.join(cgroups,'cgroup.controllers'),'cpu memory\n');
    host={boot:check.bootId,namespace:check.pidNamespace,controllerGone:true,unit:missingUnit,platform:'linux',uid:process.getuid!()};
  });
  afterEach(async()=>{
    await chmod(receipts,0o750).catch(()=>{});
    await rm(root,{recursive:true,force:true});
  });

  it('releases only a receipt-bound launch whose controller, unit and cgroup are gone',async()=>{
    await write(receipt());
    expect(await inspect()).toEqual({verdict:'stopped'});
    // A stopped unit that is still loaded keeps its last invocation and an empty cgroup.
    host.unit=unitShow('inactive');
    await mkdir(path.join(cgroups,'system.slice',check.unit));
    await writeFile(path.join(cgroups,'system.slice',check.unit,'cgroup.events'),'populated 0\nfrozen 0\n');
    expect(await inspect()).toEqual({verdict:'stopped'});
    host.unit=unitShow('failed');
    expect(await inspect()).toEqual({verdict:'stopped'});
  });

  it('never treats a header claim or a missing unit as evidence',async()=>{
    // Controller gone, unit not found, cgroup absent: everything a random,
    // never started unit would also show. Without a receipt the lease is kept.
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-missing'});
    // A claimed boot that differs from the host is not a reboot without a receipt.
    expect(await inspect({...check,bootId:otherBoot})).toEqual({verdict:'kept',reason:'receipt-missing'});
    // A receipt of another unit does not cover this claim.
    const other='oxi-agy-ffffffffffffffffffffffffffffffff.service';
    await write(receipt({unit:other}),0o640,file(other));
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-missing'});
  });

  it('accepts a verified boot change and rejects an unverified one',async()=>{
    await write(receipt());
    host.boot=otherBoot;
    host.controllerGone=false;
    host.unit=unitShow('active');
    expect(await inspect()).toEqual({verdict:'rebooted'});
    // The header names a boot the receipt does not confirm.
    expect(await inspect({...check,bootId:otherBoot})).toEqual({verdict:'kept',reason:'receipt-mismatch'});
    // A boot identifier without dashes is the same boot.
    await write(receipt({bootId:check.bootId.replaceAll('-','')}));
    expect(await inspect()).toEqual({verdict:'rebooted'});
    host.boot=check.bootId;
    host.controllerGone=true;
    host.unit=missingUnit;
    expect(await inspect()).toEqual({verdict:'stopped'});
  });

  it.each([
    ['another lease',{leaseId:otherId}],
    ['another session',{sessionId:otherId}],
    ['another pool scope',{poolScope:'b'.repeat(64)}],
    ['another controller',{controllerPid:23457}],
    ['another PID namespace',{pidNamespace:'pid:[4026531999]'}],
    ['another unit inside the file',{unit:'oxi-agy-ffffffffffffffffffffffffffffffff.service'}],
    ['another boot',{bootId:otherBoot}],
  ])('keeps a lease whose receipt names %s',async(_name,overrides)=>{
    await write(receipt(overrides));
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-mismatch'});
  });

  it.each([
    ['a final outcome instead of the launch binding',receipt({outcome:'session-closed'})],
    ['another version',receipt({version:2})],
    ['a zero invocation',receipt({workerIdentity:{invocationId:'0'.repeat(32)}})],
    ['an uppercase invocation',receipt({workerIdentity:{invocationId:invocation.toUpperCase()}})],
    ['a missing worker identity',receipt({workerIdentity:undefined})],
    ['a numeric lease',receipt({leaseId:7})],
    ['a string controller',receipt({controllerPid:String(check.controllerPid)})],
    ['an array',[receipt()]],
    ['broken JSON','{"version":1,'],
    ['an empty file',''],
    ['an oversized file',JSON.stringify(receipt({padding:'x'.repeat(2048)}))],
  ])('does not trust a receipt with %s',async(_name,value)=>{
    await write(value);
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
  });

  it('ignores unknown receipt fields',async()=>{
    await write(receipt({requestId:otherId,workerIdentity:{invocationId:invocation,pid:4242,uid:1500}}));
    expect(await inspect()).toEqual({verdict:'stopped'});
  });

  it.each([0o644,0o660,0o664,0o641,0o4640])('does not trust a receipt with mode %o',async mode=>{
    await write(receipt(),mode);
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
  });

  it.each([0o755,0o770,0o700,0o751,0o1750])('does not trust a receipt directory with mode %o',async mode=>{
    await write(receipt());
    await chmod(receipts,mode);
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
  });

  it('does not trust a receipt that is not owned by the trusted user',async()=>{
    await write(receipt());
    // The production inspector trusts uid 0 only; this tree belongs to the test user.
    host.uid=process.getuid!()+1;
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
  });

  it('refuses substituted files and directories',async()=>{
    const real=path.join(root,'elsewhere.json');
    await write(receipt(),0o640,real);
    await symlink(real,file());
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
    await rm(file());
    await link(real,file());
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
    await rm(file());
    await mkdir(file());
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
    await rm(file(),{recursive:true});

    // A parent that someone else could rewrite, or that is only a link.
    await write(receipt());
    const parent=path.join(root,'var','lib','oxi-agy-native');
    await chmod(parent,0o775);
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
    await chmod(parent,0o757);
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
    await chmod(parent,0o755);
    expect(await inspect()).toEqual({verdict:'stopped'});
    await symlink(parent,path.join(root,'var','lib','moved'));
    expect(await inspector(['var','lib','moved','task-receipts'])(check)).toEqual({verdict:'kept',reason:'receipt-untrusted'});
  });

  it('reports an absent receipt directory as unavailable',async()=>{
    await rm(receipts,{recursive:true});
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-unavailable'});
  });

  it.each([
    ['a live controller',()=>{host.controllerGone=false;},'controller-alive'],
    ['another PID namespace on the host',()=>{host.namespace='pid:[4026531999]';},'namespace-mismatch'],
    ['an active unit',()=>{host.unit=unitShow('active',invocation,'4242');},'unit-active'],
    ['an activating unit',()=>{host.unit=unitShow('activating');},'unit-active'],
    ['a deactivating unit',()=>{host.unit=unitShow('deactivating');},'unit-active'],
    ['an inactive unit with a main process',()=>{host.unit=unitShow('inactive',invocation,'4242');},'unit-active'],
    ['a restarted unit',()=>{host.unit=unitShow('active',otherInvocation,'4242');},'unit-substituted'],
    ['a restarted and stopped unit',()=>{host.unit=unitShow('inactive',otherInvocation);},'unit-substituted'],
    ['a loaded unit that never ran',()=>{host.unit=unitShow('inactive','','0','');},'unit-substituted'],
    ['a loaded unit with an empty invocation in the expected cgroup',()=>{host.unit=unitShow('failed','');},'unit-substituted'],
    ['a missing unit that reports an invocation',()=>{host.unit=missingUnit.replace('InvocationID=',`InvocationID=${invocation}`);},'unit-substituted'],
    ['a reply without the invocation property',()=>{host.unit='LoadState=not-found\nActiveState=inactive\nMainPID=0\nControlGroup=\n';},'host-check-failed'],
    ['a reply without the cgroup property',()=>{host.unit='LoadState=not-found\nActiveState=inactive\nInvocationID=\nMainPID=0\n';},'host-check-failed'],
    ['an empty reply',()=>{host.unit='';},'host-check-failed'],
    ['a unit in another cgroup',()=>{host.unit=unitShow('inactive',invocation,'0','/user.slice/other.service');},'unit-substituted'],
    ['an unknown load state',()=>{host.unit='LoadState=masked\nActiveState=inactive\nMainPID=0\nControlGroup=\nInvocationID=\n';},'host-check-failed'],
    ['an unavailable service manager',()=>{host.unit=new Error('offline');},'host-check-failed'],
    ['another platform',()=>{host.platform='darwin';},'unsupported-host'],
  ] as const)('keeps a lease with %s',async(_name,arrange,reason)=>{
    await write(receipt());
    arrange();
    expect(await inspect()).toEqual({verdict:'kept',reason});
  });

  it('keeps a lease while the unit cgroup is populated or unreadable',async()=>{
    await write(receipt());
    const group=path.join(cgroups,'system.slice',check.unit);
    await mkdir(group);
    expect(await inspect()).toEqual({verdict:'kept',reason:'host-check-failed'});
    await writeFile(path.join(group,'cgroup.events'),'populated 1\nfrozen 0\n');
    expect(await inspect()).toEqual({verdict:'kept',reason:'cgroup-populated'});
    await writeFile(path.join(group,'cgroup.events'),'frozen 0\n');
    expect(await inspect()).toEqual({verdict:'kept',reason:'cgroup-populated'});
    await rm(path.join(cgroups,'cgroup.controllers'));
    await writeFile(path.join(group,'cgroup.events'),'populated 0\n');
    expect(await inspect()).toEqual({verdict:'kept',reason:'host-check-failed'});
  });

  it('keeps the fixed production path and owner out of caller control',async()=>{
    // The exported inspector accepts the check only: no path, owner or probe.
    expect(inspectExternalTask.length).toBe(1);
    expect((await inspectExternalTask(check)).verdict).toBe('kept');
  });
});
