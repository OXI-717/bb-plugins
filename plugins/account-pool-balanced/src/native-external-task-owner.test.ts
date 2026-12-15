import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {Stats} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {NativeExternalTaskCheck} from './native-probe-wire.js';

// An unprivileged test cannot create files that belong to somebody else, so
// these cases rewrite what the file system reports for one path at a time.
const report=vi.hoisted(()=>({directory:null as null|((file:string,entry:Stats)=>Partial<Stats>|null),
  file:null as null|((entry:Stats)=>Partial<Stats>|{isFile:()=>boolean}|null)}));
vi.mock('node:fs/promises',async original=>{
  const real=await original<typeof import('node:fs/promises')>();
  const changed=(entry:Stats,override:object|null)=>override?Object.assign(Object.create(Object.getPrototypeOf(entry)),entry,override) as Stats:entry;
  return {...real,
    lstat:async(file:string)=>{const entry=await real.lstat(file);return changed(entry,report.directory?.(file,entry)??null);},
    open:async(...args:Parameters<typeof real.open>)=>{
      const handle=await real.open(...args);
      return new Proxy(handle,{get:(target,key)=>key==='stat'
        ? async()=>{const entry=await target.stat();return changed(entry,report.file?.(entry)??null);}
        : typeof Reflect.get(target,key)==='function'?(Reflect.get(target,key) as (...values:unknown[])=>unknown).bind(target):Reflect.get(target,key)});
    },
  };
});
const fs=await import('node:fs/promises');
const {createExternalTaskInspector}=await import('./native-external-task.js');

const check:NativeExternalTaskCheck={
  bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',pidNamespace:'pid:[4026531836]',controllerPid:23456,
  unit:'oxi-agy-0123456789abcdef0123456789abcdef.service',
  leaseId:'5f0c1c0e-6d0b-4f43-9a55-0d6a3d1f0a01',sessionId:'9b2e4a67-3c1d-4e8f-8a10-2f4b6c8d0e02',poolScope:'a'.repeat(64),
};
const segments=['var','lib','oxi-agy-native','task-receipts'];
const receipt={version:1,outcome:'bound',unit:check.unit,bootId:check.bootId,controllerPid:check.controllerPid,
  pidNamespace:check.pidNamespace,leaseId:check.leaseId,sessionId:check.sessionId,poolScope:check.poolScope,
  workerIdentity:{invocationId:'fedcba9876543210fedcba9876543210'}};

describe('external task receipt ownership',()=>{
  let root:string;
  let receipts:string;
  const uid=process.getuid!();
  const inspect=()=>createExternalTaskInspector({
    anchor:root,segments,trustedUid:uid,cgroupRoot:path.join(root,'cgroup'),platform:()=>'linux',
    bootId:async()=>check.bootId,pidNamespace:async()=>check.pidNamespace,processGone:()=>true,
    systemctl:async()=>'LoadState=not-found\nActiveState=inactive\nInvocationID=\nMainPID=0\nControlGroup=\n',
  })(check);
  async function write(text:string){
    const file=path.join(receipts,`${check.unit}.json`);
    await fs.writeFile(file,text);
    await fs.chmod(file,0o640);
  }
  beforeEach(async()=>{
    root=await fs.mkdtemp(path.join(tmpdir(),'external-owner-'));
    receipts=path.join(root,...segments);
    await fs.mkdir(receipts,{recursive:true});
    for(let depth=1;depth<segments.length;depth++)await fs.chmod(path.join(root,...segments.slice(0,depth)),0o755);
    await fs.chmod(receipts,0o750);
    await fs.mkdir(path.join(root,'cgroup','system.slice'),{recursive:true});
    await fs.writeFile(path.join(root,'cgroup','cgroup.controllers'),'cpu\n');
    await write(JSON.stringify(receipt));
  });
  afterEach(async()=>{
    report.directory=null;
    report.file=null;
    await fs.rm(root,{recursive:true,force:true});
  });

  it('accepts the unmodified tree',async()=>{
    expect(await inspect()).toEqual({verdict:'stopped'});
  });

  it.each([0,1,2,3,4])('does not trust a path whose component %i has another owner',async depth=>{
    const target=path.join(root,...segments.slice(0,depth));
    report.directory=file=>file===target?{uid:uid+1}:null;
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
  });

  it('does not trust a path component that is not a directory, whatever its mode says',async()=>{
    const target=path.join(root,'var','lib');
    report.directory=(file,entry)=>file===target?{mode:(entry.mode&0o7777)|0o120000}:null;
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
  });

  it('does not trust a receipt directory of a group this process is not in',async()=>{
    report.directory=file=>file===receipts?{gid:2_000_000_000}:null;
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
  });

  it.each([
    ['another owner',{uid:uid+1}],
    ['another group',{gid:2_000_000_000}],
    ['a second hard link',{nlink:2}],
    ['a type other than a regular file',{isFile:()=>false}],
  ])('does not trust a receipt file with %s',async(_name,override)=>{
    report.file=()=>override;
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
  });

  it('bounds the receipt at 2048 bytes exactly',async()=>{
    const sized=(bytes:number)=>{
      const base=JSON.stringify({...receipt,padding:''});
      return JSON.stringify({...receipt,padding:'x'.repeat(bytes-base.length)});
    };
    await write(sized(2048));
    expect(await inspect()).toEqual({verdict:'stopped'});
    await write(sized(2049));
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
    // A file that grows between the size check and the read is not accepted either.
    await write(sized(2048));
    report.file=entry=>({size:entry.size-1});
    expect(await inspect()).toEqual({verdict:'kept',reason:'receipt-untrusted'});
  });
});
