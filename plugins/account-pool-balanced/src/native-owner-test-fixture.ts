import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createFakePluginHost,makeHostResponse,makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {createAccountPoolPlugin} from './server.js';
import {QUOTA_MIGRATIONS} from './store.js';

/** The real plugin on the SDK's fake host, with synthetic identities only.
 * RPC calls enter through the registered handlers with the caller context the
 * BB server would attach, so the boundary under test is the shipped one. */
export const CLIENT={experimental_caller:{kind:'client'}} as const;
export const EXECUTOR={id:'executor-one',accountId:'subscription-one',hostId:'host-one',label:'Example Google',
  callerIds:['host-one'],catalogCallerIds:['host-one'],projectIds:['project-one'],enabled:true,autopilotAllowed:false};
export const SECOND_EXECUTOR={id:'executor-two',accountId:'subscription-two',hostId:'host-two',label:'Second Google',
  callerIds:['host-two'],projectIds:['project-one'],enabled:true,autopilotAllowed:false};

export interface FixtureThread {id:string;title:string|null;titleFallback?:string;projectId?:string;providerId?:string;
  hostId?:string|null;createdAt?:number;updatedAt?:number;archivedAt?:number;visibility?:'visible'|'hidden'}
/** BB's answers about threads as its server gives them: archived and hidden ones are
 * outside the list, a deleted one is a 404. Null for the conductors: no role source. */
export function answerThreads(sdk:{stub(path:string,answer:(...args:never[])=>unknown):void},threads:FixtureThread[],conductors:string[]|null=null){
  const whole=({hostId='host-one',...thread}:FixtureThread)=>({
    ...makeThreadResponse({projectId:'project-one',providerId:'acp-agy',createdAt:Date.UTC(2026,0,1,12),...thread}),environmentHostId:hostId});
  sdk.stub('threads.list',async(query:{archived?:boolean;includeHidden?:boolean}={})=>threads.map(whole).filter(thread=>
    (query.archived!==false||thread.archivedAt===null)&&(query.includeHidden===true||thread.visibility==='visible')));
  sdk.stub('threads.queue.list',async()=>[]);
  sdk.stub('threads.get',async({threadId}:{threadId:string})=>{
    const found=threads.find(thread=>thread.id===threadId);
    if(!found)throw Object.assign(new Error('Thread not found'),{status:404,code:'thread_not_found'});
    const {environmentHostId,...thread}=whole(found);
    return {...thread,environment:environmentHostId===null?null:{hostId:environmentHostId}};
  });
  sdk.stub('projects.list',async()=>[{id:'project-one',name:'Example project'},{id:'project-two',name:'Second project'}]);
  sdk.stub('plugins.callRpc',async({pluginId,method,input,outputSchema}:{pluginId:string;method:string;input:unknown;outputSchema:{parse(value:unknown):unknown}})=>{
    if(conductors===null||pluginId!=='oxi-thread-list'||method!=='listRoles'||JSON.stringify(input)!=='{"role":"conductor"}')throw Error('Plugin is not installed');
    return outputSchema.parse({roles:Object.fromEntries(conductors.map(id=>[id,'conductor'])),threadIds:conductors});
  });
}

export async function startNativeOwnerPool(executors:object[]=[EXECUTOR,SECOND_EXECUTOR],stored:{slots?:unknown;state?:unknown;quota?:unknown;exits?:unknown;
  /** What the plugin's process on a machine answers. */
  machine?:(method:string,input:unknown,call:{hostId:string})=>Promise<unknown>}={}){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'pool-native-owner-'));
  let clock=Date.now();
  const machines=[makeHostResponse({id:'host-one',name:'One'}),makeHostResponse({id:'host-two',name:'Two'})];
  const host=createFakePluginHost({pluginId:'account-pool',dataDir,
    sdk:{system:{config:async()=>({primaryHostId:'host-one'})},projects:{list:async()=>[{id:'project-one',name:'Example project'}]},hosts:{list:async()=>machines,get:async({hostId})=>{
      const machine=machines.find(candidate=>candidate.id===hostId);
      if(!machine)throw Error('Host not enrolled');
      return machine;
    }}}});
  const registrations:Record<string,(input:unknown,context?:unknown)=>unknown>={};
  type Schema={parse(value:unknown):unknown};
  const contracts:Record<string,{input:Schema;output:Schema}>={};
  /** The plugin as BB starts it, also after a reload: `call` then reaches the new one. */
  const plugin=(bb:typeof host.bb)=>{
    const register=bb.rpc.register.bind(bb.rpc);
    bb.rpc.register=((contract:typeof contracts,handlers:typeof registrations,options?:unknown)=>{
      Object.assign(registrations,handlers);
      Object.assign(contracts,contract);
      return (register as (...args:unknown[])=>unknown)(contract,handlers,options);
    }) as typeof bb.rpc.register;
    return createAccountPoolPlugin({fetch:async()=>{throw Error('Unexpected upstream request');},now:()=>clock})(bb);
  };
  if(stored.slots!==undefined)await host.bb.storage.kv.set('native-agy-slots-v1',stored.slots as never);
  if(stored.state!==undefined)await host.bb.storage.kv.set('native-agy-sessions-v1',stored.state as never);
  if(stored.exits!==undefined)await host.bb.storage.kv.set('native-egress-v1',stored.exits as never);
  if(stored.quota!==undefined){
    const db=host.bb.storage.database();
    host.bb.storage.migrate(db,QUOTA_MIGRATIONS);
    db.prepare('INSERT INTO pool_native_quota_state (id, state_json) VALUES (1, ?)').run(JSON.stringify(stored.quota));
  }
  if(stored.machine)host.bb.hosts.experimental_client=(()=>({call:stored.machine})) as never;
  await plugin(host.bb);
  /** The host after the last reload. */
  let live:Pick<typeof host,'harness'>=host;
  const runCli=host.harness.behavior.runCli;
  for(const executor of executors){
    const configured=await runCli(['native','configure',JSON.stringify(executor)]);
    if(configured.exitCode!==0)throw Error('Fixture executor was refused');
  }
  if((await runCli(['native','mode','managed'])).exitCode!==0)throw Error('Fixture mode was refused');
  // No default for the context: an absent one must reach the boundary as absent.
  // As the BB server dispatches: contract input, handler with the caller context,
  // contract output, then JSON as it travels to the client.
  const call=async(method:string,input:unknown,context:unknown)=>{
    const handler=registrations[method],contract=contracts[method];
    if(!handler||!contract)throw Error(`RPC ${method} is not registered`);
    const result=await handler(contract.input.parse(input===undefined?null:JSON.parse(JSON.stringify(input))),context);
    return JSON.parse(JSON.stringify(contract.output.parse(result))) as unknown;
  };
  return {
    host,registrations,call,runCli,plugin,now:()=>clock,reloaded:(next:typeof live)=>{live=next;},
    /** Calls as the settings page does: a BB client, JSON in and out. */
    client:(method:string,input:unknown)=>call(method,input,CLIENT),
    advance:(ms:number)=>{clock+=ms;},
    logs:()=>host.harness.inspection.logEntries,
    /** Admits one thread task the way the official launcher does. */
    async admit(scope={hostId:'host-one',projectId:'project-one',threadId:'thread-one'},executorId=EXECUTOR.id){
      const {behavior}=live.harness,env=await behavior.resolveProviderEnv('acp-agy',scope);
      const token=env.find(entry=>entry.name==='OXI_AGY_NATIVE_TOKEN')!.value as string;
      const send=async(body:object,headers:object={})=>behavior.fetchHttp('POST','/native/agy',{
        headers:{'x-bb-account-pool-token':token,...headers},body:JSON.stringify(body)});
      const response=await send({action:'acquire',executorId,sessionId:randomUUID()});
      const lease=await response.json() as {leaseId:string;state:string};
      return {token,leaseId:lease.leaseId,state:lease.state,poll:(headers?:object)=>send({action:'poll',leaseId:lease.leaseId},headers),
        /** The process has ended. */
        end:()=>send({action:'release',leaseId:lease.leaseId,stopped:true})};
    },
    async dispose(){
      await host.harness.lifecycle.dispose();
      await fs.rm(dataDir,{recursive:true,force:true});
    },
  };
}
export type NativeOwnerPool=Awaited<ReturnType<typeof startNativeOwnerPool>>;
