import {z} from 'zod';
import type {BbPluginApi} from '@get-bb/plugin-sdk';
import {NATIVE_CALLER_ID_PATTERN,type NativePriorityThread,type NativePriorityThreads} from './native-management-wire.js';

type Sdk=Pick<BbPluginApi['sdk'],'threads'|'projects'|'hosts'|'plugins'>;
type Described=Pick<Awaited<ReturnType<Sdk['threads']['list']>>[number],'id'|'title'|'titleFallback'|'projectId'|'providerId'|'createdAt'>;
const TIMEOUT_MS=10_000;
const rolesSchema=z.object({roles:z.record(z.string(),z.string()),threadIds:z.array(z.string())});
const notFoundSchema=z.object({status:z.literal(404),code:z.literal('thread_not_found')});

/** Without these names a row says less, but the threads can still be listed. */
export async function readNames(read:()=>Promise<ReadonlyArray<{id:string;name:string}>>){
  try{return new Map((await read()).map(({id,name})=>[id,name]));}catch{return new Map<string,string>();}
}

/** The threads offered for the priority reserve of one account, named as BB names them now.
 * A chosen thread that BB no longer lists stays in the answer with the reason. */
export async function listPriorityThreads(sdk:Sdk,chosen:readonly string[],
  rule:(projectId:string,hostId:string|null)=>'project'|'machine'|null):Promise<NativePriorityThreads>{
  const signal=AbortSignal.timeout(TIMEOUT_MS);
  // The thread list plugin owns the roles. When it cannot answer, no thread is taken for a conductor.
  const readConductors=async()=>{
    try{
      const {roles,threadIds}=await sdk.plugins.callRpc({pluginId:'oxi-thread-list',method:'listRoles',
        input:{role:'conductor'},outputSchema:rolesSchema,signal});
      return new Set(threadIds.filter(id=>Object.hasOwn(roles,id)&&roles[id]==='conductor'));
    }catch{return null;}
  };
  const [all,projects,machines,marked]=await Promise.all([
    sdk.threads.list({archived:false,signal}),
    readNames(()=>sdk.projects.list({includePersonal:true,signal})),
    readNames(()=>sdk.hosts.list({signal})),
    readConductors(),
  ]);
  const describe=(thread:Described,hostId:string|null,state:NativePriorityThread['state']):NativePriorityThread=>({
    id:thread.id,title:(thread.title??thread.titleFallback)?.trim()||null,project:projects.get(thread.projectId)||null,
    machine:hostId===null?null:machines.get(hostId)||null,createdAt:thread.createdAt,state,
    // Only a thread of this provider gets the token that opens a session of the account.
    blocked:thread.providerId==='acp-agy'?rule(thread.projectId,hostId):'provider',
  });
  const listed=all.filter(thread=>thread.visibility==='visible'&&thread.archivedAt===null&&thread.deletedAt===null&&
    NATIVE_CALLER_ID_PATTERN.test(thread.id)).sort((a,b)=>b.updatedAt-a.updatedAt);
  const offered=new Set(listed.map(thread=>thread.id));
  const others=await Promise.all(chosen.filter(id=>!offered.has(id)).map(async(id):Promise<NativePriorityThread>=>{
    try{
      const thread=await sdk.threads.get({threadId:id,include:'environment',signal});
      if(thread.id!==id)throw Error('Another thread answered');
      const environment='environment' in thread?thread.environment:null;
      return describe(thread,environment?.hostId??null,thread.archivedAt===null?'hidden':'archived');
    }catch(error){
      return {id,title:null,project:null,machine:null,createdAt:null,blocked:null,
        state:notFoundSchema.safeParse(error).success?'not-found':'unknown'};
    }
  }));
  return {threads:[...listed.map(thread=>describe(thread,thread.environmentHostId,'listed')),...others],
    conductors:marked&&listed.filter(thread=>marked.has(thread.id)).map(thread=>thread.id)};
}
