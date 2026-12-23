import {expect,it,vi} from 'vitest';
const commands=vi.hoisted(()=>[] as {action:string;timeout?:number}[]);
vi.mock('node:child_process',()=>({execFile:(_file:unknown,args:string[],options:{timeout?:number},callback:(error:unknown,stdout:string)=>void)=>{
  commands.push({action:args[1]!,timeout:options.timeout});callback(null,'{}');
}}));
import {automationCommand} from './automation-host.js';
import {guardWithController} from './automation-test-host.js';

it('gives every controller command its own limit',async()=>{
  for(const action of ['status','hold','pause','release','resume'])
    await automationCommand({action,executable:'/controller/oxi-auto',instanceId:'test'}).catch(()=>undefined);
  // The controller bounds its own resume at 60 s and a hold at 20 s, then still finishes its last BB calls.
  expect(commands).toEqual([
    {action:'status',timeout:90_000},{action:'hold',timeout:75_000},{action:'pause',timeout:75_000},
    {action:'release',timeout:30_000},{action:'resume',timeout:150_000},
  ]);
});

it('waits for the host a little longer than the command may run',async()=>{
  const s=await guardWithController();
  try {
    await s.connect();await s.settle();
    await s.rpc('setManualBlock',{blocked:true});await s.settle();
    await s.rpc('setManualBlock',{blocked:false});await s.settle();
    await s.rpc('automationAction',{action:'pause'});await s.settle();
    const limits=Object.fromEntries(s.calls.map(call=>[call.action,call.timeoutMs]));
    expect(limits).toEqual({status:95_000,hold:80_000,pause:80_000,release:35_000,resume:155_000});
  } finally {await s.dispose();}
});
