import { cliCommand,defineCli,type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { MaintenanceLease, setterOf, type Lease } from './lease.js';
export default async function plugin(bb:BbPluginApi){
  const lease=new MaintenanceLease(async(value,setBy)=>{
    // First the setter: without the lease it says nothing.
    await bb.storage.kv.set('pause-set-by',value&&setBy?{owner:value.owner,createdAt:value.createdAt,setBy}:null);
    await bb.storage.kv.set('pause',value);
  });
  await lease.initialize(await bb.storage.kv.get('pause'),await bb.storage.kv.get('pause-set-by'));
  bb.experimental_hooks.on('message.dispatch',()=>{
    const current=lease.status();
    return current?{action:'wait',reason:'Обновление пула: сессии на паузе, сообщения ждут в очереди.',sendAt:current.expiresAt}:{action:'proceed'};
  });
  const render=(value:object|null)=>({lease:value,scope:'all-hosts-all-projects',schemaVersion:1});
  /** The owner UUID releases the pause, so only the caller who presented it at the acquisition gets it back. */
  const output=()=>{
    const current=lease.status();
    return render(current&&{createdAt:current.createdAt,expiresAt:current.expiresAt,setBy:lease.setBy()});
  };
  const acquired=(value:Lease)=>render({...value,setBy:lease.owns(value.owner)?lease.setBy():null});
  const owner={owner:{type:'string' as const,required:true,description:'UUID of the maintenance operation'},json:{type:'boolean' as const,description:'Emit JSON'}};
  bb.cli.register(defineCli({name:'pool-maintenance',summary:'Queue session messages during bounded pool maintenance',commands:{
    status:cliCommand({summary:'Show who set the pause, when and until when',options:{owner:{type:'string',description:'UUID of the maintenance operation; adds whether it holds the pause'},json:{type:'boolean',description:'Emit JSON'}},async run(input){
      const own=input.options.owner;
      return {exitCode:0,stdout:JSON.stringify(own===undefined?output():{...output(),owned:lease.owns(z.uuid().parse(own))})};
    }}),
    acquire:cliCommand({summary:'Pause dispatch on all hosts for at most 30 minutes',options:owner,async run(input,ctx){return {exitCode:0,stdout:JSON.stringify(acquired(await lease.acquire(z.uuid().parse(input.options.owner),false,setterOf(ctx))))};}}),
    'acquire-drain':cliCommand({summary:'Hold dispatch while waiting for idle providers for at most 60 minutes',options:owner,async run(input,ctx){return {exitCode:0,stdout:JSON.stringify(acquired(await lease.acquire(z.uuid().parse(input.options.owner),true,setterOf(ctx))))};}}),
    release:cliCommand({summary:'Release only this operation pause and continue queued messages',options:owner,async run(input){await lease.release(z.uuid().parse(input.options.owner));await bb.experimental_hooks.recheck('message.dispatch');return {exitCode:0,stdout:JSON.stringify(output())};}})
  }}));
}
