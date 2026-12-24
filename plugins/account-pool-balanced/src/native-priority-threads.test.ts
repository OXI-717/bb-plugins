import {expect,it,vi} from 'vitest';
import {makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {listPriorityThreads} from './native-priority-threads.js';

type Sdk=Parameters<typeof listPriorityThreads>[0];
const thread=(id:string,fields:object={})=>({...makeThreadResponse({id,title:'Title of '+id,projectId:'project-one',providerId:'acp-agy'}),environmentHostId:'host-one',...fields});
const conductorList=(ids:string[],roles:Record<string,string>=Object.fromEntries(ids.map(id=>[id,'conductor'])))=>({roles,threadIds:ids});
function sdk(over:{list?:()=>unknown;get?:(id:string)=>unknown;projects?:()=>unknown;hosts?:()=>unknown;roles?:()=>unknown}={}){
  const calls={list:vi.fn(async(_:unknown)=>over.list?.()??[]),roles:vi.fn(async({outputSchema}:{outputSchema:{parse(value:unknown):unknown}})=>
    outputSchema.parse(await (over.roles??(()=>conductorList([])))()))};
  return {calls,sdk:{
    threads:{list:calls.list,get:async({threadId}:{threadId:string})=>over.get!(threadId)},
    projects:{list:async()=>(over.projects??(()=>[{id:'project-one',name:'Example project'}]))()},
    hosts:{list:async()=>(over.hosts??(()=>[{id:'host-one',name:'One'}]))()},
    plugins:{callRpc:calls.roles},
  } as unknown as Sdk};
}
const anyone=()=>null;

it('offers live visible threads by name, the latest first',async()=>{
  const fake=sdk({list:()=>[thread('old',{updatedAt:1,createdAt:5}),thread('new',{updatedAt:3,title:null,titleFallback:' First words '}),
    thread('nameless',{updatedAt:2,title:null,projectId:'project-none',environmentHostId:'host-none'}),
    thread('archived',{archivedAt:1}),thread('hidden',{visibility:'hidden'}),thread('deleted',{deletedAt:1}),thread('not an identifier')]});
  const {threads}=await listPriorityThreads(fake.sdk,[],anyone);
  expect(threads.map(({id,title,project,machine,state})=>[id,title,project,machine,state])).toEqual([
    ['new','First words','Example project','One','listed'],
    // Names that BB does not give stay empty. Their identifiers must not fill in.
    ['nameless',null,null,null,'listed'],
    ['old','Title of old','Example project','One','listed'],
  ]);
  expect(threads.at(-1)!.createdAt).toBe(5);
  expect(fake.calls.list).toHaveBeenCalledExactlyOnceWith({archived:false,signal:expect.any(AbortSignal)});
});

it('says which rule keeps a thread from the account',async()=>{
  const rule=vi.fn((projectId:string,hostId:string|null)=>projectId==='project-two'?'project' as const:hostId==='host-two'?'machine' as const:null);
  const {threads}=await listPriorityThreads(sdk({list:()=>[thread('fits'),thread('project',{projectId:'project-two'}),
    thread('machine',{environmentHostId:'host-two'}),thread('starting',{environmentHostId:null}),thread('provider',{providerId:'codex'})]}).sdk,[],rule);
  expect(Object.fromEntries(threads.map(({id,blocked})=>[id,blocked]))).toEqual({fits:null,project:'project',machine:'machine',starting:null,provider:'provider'});
  expect(rule).toHaveBeenCalledWith('project-one',null);
});

it('keeps every chosen thread that BB no longer lists and says what is known about it',async()=>{
  const answers:Record<string,()=>unknown>={
    archived:()=>thread('archived',{archivedAt:1,environment:{hostId:'host-one'}}),
    hidden:()=>thread('hidden',{visibility:'hidden',environment:null}),
    gone:()=>{throw Object.assign(Error('gone'),{status:404,code:'thread_not_found'});},
    route:()=>{throw Object.assign(Error('no such route'),{status:404,code:'not_found'});},
    broken:()=>{throw Object.assign(Error('down'),{status:503});},
    swapped:()=>thread('another'),
  };
  const {threads}=await listPriorityThreads(sdk({list:()=>[thread('live')],get:id=>answers[id]!()}).sdk,['live',...Object.keys(answers)],anyone);
  const unknown={title:null,project:null,machine:null,createdAt:null,blocked:null};
  expect(threads.map(({id,state})=>[id,state])).toEqual([['live','listed'],['archived','archived'],['hidden','hidden'],['gone','not-found'],
    // Only BB's own answer about the thread says that it is gone.
    ['route','unknown'],['broken','unknown'],['swapped','unknown']]);
  expect(threads[1]).toMatchObject({title:'Title of archived',project:'Example project',machine:'One'});
  expect(threads[2]).toMatchObject({title:'Title of hidden',machine:null});
  for(const row of threads.slice(3))expect(row).toMatchObject(unknown);
});

it('takes conductors from the role source alone, and only live ones',async()=>{
  const list=()=>[thread('marked',{title:'Ordinary name'}),thread('named',{title:'Conductor'}),thread('orchestrator'),thread('toString')];
  const read=(roles:()=>unknown)=>listPriorityThreads(sdk({list,roles}).sdk,[],anyone).then(({threads,conductors})=>{
    expect(threads).toHaveLength(4);
    return conductors;
  });
  const fake=sdk({list,roles:()=>conductorList(['marked','archived'])});
  expect((await listPriorityThreads(fake.sdk,[],anyone)).conductors).toEqual(['marked']);
  expect(fake.calls.roles).toHaveBeenCalledExactlyOnceWith({pluginId:'oxi-thread-list',method:'listRoles',input:{role:'conductor'},
    outputSchema:expect.anything(),signal:expect.any(AbortSignal)});
  // A source that ignores the filter names the role of each thread, and only that counts.
  expect(await read(()=>conductorList(['marked','orchestrator','toString'],{marked:'conductor',orchestrator:'orchestrator'}))).toEqual(['marked']);
  expect(await read(()=>conductorList([]))).toEqual([]);
  // Null is not an empty list: the page then offers the manual choice only.
  expect(await read(()=>{throw Error('Plugin is not installed');})).toBeNull();
  expect(await read(()=>({conductors:['marked']}))).toBeNull();
});

it('still offers the threads when their projects or machines cannot be named, but not without the list itself',async()=>{
  const down=()=>{throw Error('down');};
  const {threads,conductors}=await listPriorityThreads(sdk({list:()=>[thread('live')],projects:down,hosts:down,roles:()=>conductorList(['live'])}).sdk,[],anyone);
  expect(threads).toMatchObject([{id:'live',title:'Title of live',project:null,machine:null,state:'listed'}]);
  expect(conductors).toEqual(['live']);
  await expect(listPriorityThreads(sdk({list:down}).sdk,['live'],anyone)).rejects.toThrow('down');
});
