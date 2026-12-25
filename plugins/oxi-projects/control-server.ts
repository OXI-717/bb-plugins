import type {BbPluginApi} from '@get-bb/plugin-sdk';
import {controlContract,type Reading,type Target,type Snapshot} from './control-contract.js';
import {copy} from './copy.js';
import {memoryContract} from './memory-contract.js';

export function setupControl(bb:BbPluginApi, assertProject:(id:string)=>Promise<unknown>,
  rules:(id:string)=>Promise<Reading>, requireMemory:()=>Promise<void>) {
  const running=new Map<string,Promise<Snapshot>>();
  function key(t:Target){return `control/${encodeURIComponent(t.projectId)}/${t.action}`;}
  async function cached(t:Target):Promise<Snapshot>{
    return (await bb.storage.kv.get<Snapshot>(key(t))) ?? {unavailable:false,last:null};
  }
  async function memory(projectId:string):Promise<Reading>{
    await requireMemory();
    const state=await bb.sdk.plugins.callRpc({pluginId:'oxi-memory',method:'memoryInspect',input:{projectId},outputSchema:memoryContract.memoryInspect.output});
    if(state.projectId!==projectId || state.status!=='linked'||state.access!=='available'||!state.read) throw Error('Память недоступна');
    return {state:'ok',summary:copy.ru.server.memoryConfirmed,revision:state.mappingRevision};
  }
  async function refresh(t:Target){
    let result:Snapshot;
    try {
      const reading=await (t.action==='rules'?rules(t.projectId):memory(t.projectId));
      result={unavailable:false,last:{at:Date.now(),reading}};
    } catch { result={unavailable:true,last:(await cached(t)).last}; }
    await bb.storage.kv.set(key(t),result);
    return result;
  }
  bb.rpc.register(controlContract,{
    controlStatus:async t=>{await assertProject(t.projectId);return cached(t);},
    controlCheck:async t=>{
      await assertProject(t.projectId);
      const id=key(t), pending=running.get(id);
      if(pending)return pending;
      const task=refresh(t).finally(()=>running.delete(id));
      running.set(id,task);
      return task;
    }
  });
}
