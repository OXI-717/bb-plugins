import type {BbPluginApi} from '@get-bb/plugin-sdk';
import {copy} from './copy.js';
import {catalogContract,catalogHostContract,compare,type PanelEntry} from './catalog-contract.js';

export function setupCatalog(bb:BbPluginApi,readPanel:()=>Promise<PanelEntry[]>,requireEnabled:()=>Promise<void>=async()=>{}){
 const settings=bb.settings.define({catalogHost:{type:'string',label:'List comparison host (autopilot.conf and checkouts)',default:''}});
 const client=bb.hosts.experimental_client({contract:catalogHostContract});const abort=new AbortController();bb.onDispose(()=>abort.abort());
 async function check(){
  await requireEnabled();
  const {catalogHost}=await settings.get();
  if(!catalogHost)throw Error(copy.ru.server.noCatalogHost+'bb plugin config oxi-projects set catalogHost <host_id>');
  const all=(await bb.sdk.projects.list({includePersonal:false})).filter(p=>p.kind==='standard');
  const bbProjects=all.map(p=>({id:p.id,name:p.name,sources:p.sources.filter(s=>s.hostId===catalogHost).map(s=>({path:s.path}))}));
  const local=await client.call('catalogLocal',{sourcePaths:bbProjects.flatMap(p=>p.sources.map(s=>s.path))},{hostId:catalogHost,timeoutMs:45000,signal:AbortSignal.any([abort.signal,AbortSignal.timeout(40000)])});
  return {findings:compare(local,await readPanel(),bbProjects),checkedAt:Date.now()};
 }
 async function jiraEnv(path:string,prefix:string|undefined){
  const {catalogHost}=await settings.get();
  if(!catalogHost)throw Error(copy.ru.server.noCatalogHost+'bb plugin config oxi-projects set catalogHost <host_id>');
  return client.call('jiraEnv',{path,prefix},{hostId:catalogHost,timeoutMs:20000,signal:AbortSignal.any([abort.signal,AbortSignal.timeout(15000)])});
 }
 bb.rpc.register(catalogContract,{catalogCheck:async({projectId})=>{const report=await check();return projectId?{...report,findings:report.findings.filter(f=>f.projectIds.includes(projectId))}:report;}});
 async function rules(projectId:string){
  const {catalogHost}=await settings.get();
  const project=await bb.sdk.projects.get({projectId});
  const path=rulesSource(project,projectId,catalogHost);
  return client.call('rulesInspect',{path},{hostId:catalogHost,timeoutMs:30000,signal:abort.signal});
 }
 return {check,jiraEnv,rules};
}

export function rulesSource(project:{id:string;sources:readonly {hostId:string;path:string}[]},projectId:string,catalogHost:string){
  const sources=project.sources.filter(s=>s.hostId===catalogHost);
  if(!catalogHost || project.id!==projectId || sources.length!==1)throw Error(copy.ru.server.oneSource);
  return sources[0]!.path;
}
