import {openDatabase} from './database.ts';
import {createReconciler} from './reconcile.ts';
import {z} from 'zod';
import {ConfigurationChangedError,createRecovery,failureKind,failureLabels} from './recovery.ts';
import {createFailureLog} from './failure-log.ts';
import {randomUUID,createHash} from 'node:crypto';
import type {BbPluginApi,ExperimentalPluginWebSocket} from '@get-bb/plugin-sdk';
import {hostContract,hostSignals,requestSchema} from './contract.ts';
import {classifyRequest,proxyScope,routingIds,type Inventory} from './policy.ts';
import {allowsAgentRead,parseServers,publicServer,type RemoteConfig} from './configuration.ts';
import {assertExclusive,entityPath,PrimaryCollisionError} from './ownership.ts';
import {createAgentReads,registerAgentReads,RemoteHttpError,ReadError} from './agent-read.ts';
import {registerAgentActions} from './agent-actions.ts';
import {createBindings,registerBindingTools} from './bindings.ts';
import {createWatcher} from './watcher.ts';
import {allowsDirectRead} from './request-origin.ts';
import {registerImageRoutes} from './image-routes.ts';
import {handoffRpc} from './handoff-contract.ts';
import {createHandoffs} from './handoff-service.ts';

export default function plugin(bb:BbPluginApi){
 const db=openDatabase(bb);
 const settings=bb.settings.define({
  enabled:{type:'boolean',label:'Enable federation',default:false},
  servers:{type:'string',label:'Servers (JSON array; see plugin README)',default:''},
  // Preserve existing installations. A nonempty servers array takes precedence.
  label:{type:'string',label:'Legacy server label',default:'Remote BB'},
  projectId:{type:'string',label:'Legacy remote project ID',default:''},
  bridgeHostId:{type:'string',label:'Legacy bridge machine ID',default:''},
  sshTarget:{type:'string',label:'Legacy SSH target',default:''},
  remotePort:{type:'number',label:'Legacy remote API port',default:38886},
  allowWrites:{type:'boolean',label:'Ignored legacy remote writes setting',default:false},
  requireApproval:{type:'boolean',label:'Require approval for every remote action',default:false},
  allowAgentReads:{type:'boolean',label:'Legacy agent list/read permission',default:false},
 });
 let writePolicy = new AbortController();
 settings.onChange(()=>{
  writePolicy.abort();
  writePolicy = new AbortController();
 });
 const host=bb.hosts.experimental_client({contract:hostContract,experimental_signals:hostSignals});
 type Snapshot={key:string,at:number,inventory:Inventory,project:any};
 type Client={socket:ExperimentalPluginWebSocket,config:RemoteConfig,ready:boolean,closed:boolean,queue:string[],lastSeen:number,timelineSubscriptions:Set<string>};
 const caches=new Map<string,Snapshot>(),loading=new Map<string,Promise<Snapshot>>(),clients=new Map<string,Client>();
 const verifiedOwners=new Map<string,string>();let verifiedTopology='';
 const absentPrimary=new Set<string>();
 const failures:Array<{at:number,serverId:string,method:string,path:string,error:string}>=[];
 const failureLog=createFailureLog();
 function noteRecovered(serverId:string){const notice=failureLog.recordRecovery(serverId);if(notice&&typeof bb.log.info==='function')bb.log.info(notice);}
 async function configurations(){const s=await settings.get();return {enabled:s.enabled,servers:parseServers(s.servers,s)};}
 async function selected(serverId:string){const all=await configurations();if(!all.enabled)throw Error('Federation disabled');const c=all.servers.find(c=>c.serverId===serverId);if(!c)throw Error('Unknown or disabled remote');return c;}
 const keyOf=(c:RemoteConfig)=>JSON.stringify(c);
 const monitors=new Map<string,{key:string,c:RemoteConfig,recovery:ReturnType<typeof createRecovery>}>();
 let stopped=false;
 function monitor(c:RemoteConfig){
  let entry=monitors.get(c.serverId);if(entry?.key===keyOf(c))return entry.recovery;
  entry?.recovery.dispose();
  const recovery=createRecovery({
   probe:async signal=>{
    let bridge;try{bridge=await bb.sdk.hosts.get({hostId:c.bridgeHostId});}catch{throw Error('federation:bridge_offline');}
    if(bridge.status!=='connected')throw Error('federation:bridge_offline');
    const r=await host.call('request',{sshTarget:c.sshTarget,port:c.remotePort,method:'GET',path:'/api/v1/projects/'+c.projectId,body:null},{hostId:c.bridgeHostId,signal,timeoutMs:30000});
    if(r.status!==200)throw Error('federation:remote_bb_unavailable');
    try{if(JSON.parse(Buffer.from(r.bodyBase64,'base64').toString()).id!==c.projectId)throw Error();}catch{throw Error('federation:remote_bb_unavailable');}
   },
   notify:async()=>{const call=bb.sdk.plugins.callRpc as (input:any)=>Promise<{channels:string[]}>;const r=await call({pluginId:'push-notifications',method:'notifications.send',input:{title:'OXI Federation: connection unavailable',body:'Automatic recovery is running. Check Federation connection status.'},outputSchema:z.object({ok:z.literal(true),channels:z.array(z.string())}),signal:AbortSignal.timeout(10000)});if(!r.channels.length)throw Error('No notification channel');},
   onRecovered:()=>noteRecovered(c.serverId),
  });monitors.set(c.serverId,{key:keyOf(c),c,recovery});return recovery;
 }
 async function assertCurrent(c:RemoteConfig){try{if(stopped||keyOf(await selected(c.serverId))!==keyOf(c))throw Error();}catch{throw new ConfigurationChangedError('Federation configuration changed');}}
 async function upstream(c:RemoteConfig,method:string,path:string,body:string|null=null,externalSignal?:AbortSignal){if(stopped||keyOf(await selected(c.serverId))!==keyOf(c))throw Error('Federation configuration changed');return monitor(c).run(method,async signal=>{externalSignal?.throwIfAborted();await assertCurrent(c);return host.call('request',{sshTarget:c.sshTarget,port:c.remotePort,...requestSchema.parse({method,path,body})},{hostId:c.bridgeHostId,signal:externalSignal?AbortSignal.any([signal,externalSignal]):signal,timeoutMs:30000});});}
 const reconciler=createReconciler((hostId,keys,signal)=>host.call('reconcile',{keys},{hostId,signal,timeoutMs:5000}));
 let configTimer:ReturnType<typeof setTimeout>|null=null,connectionTopology='';
 async function refreshConnections(){
  try{const all=await configurations();if(stopped)return;
   const active=all.enabled?all.servers:[];
   const topology=JSON.stringify(active);if(topology===connectionTopology)return;connectionTopology=topology;
   const bridges=new Set([...monitors.values()].map(e=>e.c.bridgeHostId));
   for(const [id,e]of monitors)if(!active.some(c=>c.serverId===id&&keyOf(c)===e.key)){e.recovery.dispose();monitors.delete(id);failureLog.forget(id);}
   for(const hostId of bridges)reconciler.update(hostId,active.filter(c=>c.bridgeHostId===hostId).map(c=>c.sshTarget+':'+c.remotePort));
   if(stopped)return;
   for(const c of active){const r=monitor(c);if(r.state.status==='connecting')void r.check().catch(()=>{});}
  }catch{}finally{if(!stopped)configTimer=setTimeout(refreshConnections,5000);}
 }
 configTimer=setTimeout(refreshConnections,0);
 bb.http.route('GET','/connections',ctx=>ctx.json({servers:[...monitors].map(([serverId,e])=>({serverId,...e.recovery.state}))}));
 async function json(c:RemoteConfig,path:string,signal?:AbortSignal){const r=await upstream(c,'GET',path,null,signal);if(r.status>=300)throw new RemoteHttpError(r.status,path);return JSON.parse(Buffer.from(r.bodyBase64,'base64').toString('utf8'));}
 async function primaryExists(id:string){
  try{
   if(id.startsWith('thr_'))await bb.sdk.threads.get({threadId:id});
   else if(id.startsWith('proj_'))await bb.sdk.projects.get({projectId:id});
   else if(id.startsWith('host_'))await bb.sdk.hosts.get({hostId:id});
   else if(id.startsWith('env_'))await bb.sdk.environments.get({environmentId:id});
   else throw Error('Invalid entity ID');
   return true;
  }catch(e){if((e as {status?:number})?.status===404)return false;throw e;}
 }
 async function exclusive(c:RemoteConfig,ids:string[],checkPeers=true,refresh=false){
  const all=await configurations(),topology=createHash('sha256').update(JSON.stringify(all.servers.map(({serverId,projectId,bridgeHostId,sshTarget,remotePort})=>({serverId,projectId,bridgeHostId,sshTarget,remotePort})).sort((a,b)=>a.serverId.localeCompare(b.serverId)))).digest('hex');
  if(topology!==verifiedTopology){verifiedOwners.clear();verifiedTopology=topology;}
  for(const id of new Set(ids)){
   // Primary is checked on every addressed operation, even after remote ownership is cached.
   if(await primaryExists(id))throw new PrimaryCollisionError(id);
   const saved=await bb.storage.kv.get<{topology:string,serverId:string}>(`owner:${id}`);
   if(saved?.topology===topology&&!verifiedOwners.has(id))verifiedOwners.set(id,saved.serverId);
   const known=verifiedOwners.get(id);if(known&&known!==c.serverId)throw Error(`Identifier collision between remotes: ${id}`);
   if(!checkPeers||(!refresh&&known===c.serverId))continue;
   await assertExclusive([id],async()=>false,all.servers.filter(other=>other.serverId!==c.serverId).map(other=>async entityId=>{
    const r=await upstream(other,'GET',entityPath(entityId));if(r.status===404)return false;if(r.status>=200&&r.status<300)return true;throw Error(`Cannot verify new ownership on ${other.serverId}`);
   }));
   // Recheck after async work: concurrent requests must not claim the same ID.
   const concurrent=verifiedOwners.get(id);if(concurrent&&concurrent!==c.serverId)throw Error('Concurrent ownership collision');
   if(verifiedTopology!==topology)throw Error('Configuration changed during ownership check');
   verifiedOwners.set(id,c.serverId);
   await bb.storage.kv.set(`owner:${id}`,{topology,serverId:c.serverId});
  }
 }
 async function isPrimaryForInventory(id:string){
  if(!/^(thr|proj|host|env)_[a-z0-9]+$/.test(id))throw Error('Invalid remote entity ID');
  if(absentPrimary.has(id))return false;
  const exists=await primaryExists(id);if(!exists)absentPrimary.add(id);return exists;
 }
 async function inventory(c:RemoteConfig,fresh=false):Promise<Snapshot>{
  const key=keyOf(c),cached=caches.get(c.serverId);
  if(!fresh&&cached?.key===key&&Date.now()-cached.at<10000)return cached;
  // A fresh list request never joins an older in-flight read.
  if(!fresh&&loading.has(key))return loading.get(key)!;
  const task=(async()=>{
   const data=await json(c,'/api/v1/sidebar-bootstrap');let project=data.projects?.find((p:any)=>p.id===c.projectId);if(!project)throw Error('Remote project not found');
   if(await isPrimaryForInventory(c.projectId))throw Error('Remote project exists on primary');
   const threads=[];for(const t of project.threads??[]){
    let local=false;for(const id of [t.id,t.projectId,t.environmentId,t.environmentHostId].filter(Boolean))if(await isPrimaryForInventory(id)){local=true;break;}
    if(!local)threads.push(t);
   }
   const sources=[];for(const source of project.sources??[])if(!source.hostId||!await isPrimaryForInventory(source.hostId))sources.push(source);
   project={...project,threads,sources};
   const i:Inventory={projectId:c.projectId,threads:new Set(),hosts:new Set(),environments:new Set()};
   for(const source of project.sources??[])if(source.hostId)i.hosts.add(source.hostId);
   for(const t of project.threads??[]){i.threads.add(t.id);if(t.environmentId)i.environments.add(t.environmentId);if(t.environmentHostId)i.hosts.add(t.environmentHostId);}
   const result={key,at:Date.now(),inventory:i,project};caches.set(c.serverId,result);return result;
  })();loading.set(key,task);try{return await task;}finally{if(loading.get(key)===task)loading.delete(key);}
 }
 async function verifyUnknown(c:RemoteConfig,i:Inventory,ids:string[]){
  await exclusive(c,ids);
  for(const id of ids){
   if(id.startsWith('thr_')&&!i.threads.has(id)){const t=await json(c,entityPath(id));if(t.id!==id||t.projectId!==c.projectId)throw Error('Thread outside configured project');i.threads.add(id);if(t.environmentId)i.environments.add(t.environmentId);}
   if(id.startsWith('env_')&&!i.environments.has(id)){const e=await json(c,entityPath(id));if(e.id!==id||e.projectId!==c.projectId)throw Error('Environment outside configured project');i.environments.add(id);if(e.hostId)i.hosts.add(e.hostId);}
  }
 }
 const reads=createAgentReads({configurations,exclusive,get:json});
 const bindings=createBindings(bb,db,{configurations,reads,exclusive});
 registerBindingTools(bb,bindings);
 registerAgentReads(bb,reads,[
  'federation_attach','federation_detach','federation_list_attached','federation_send','federation_stop',
 ]);
 const watcher=createWatcher(bb,bindings,(c,path,signal)=>upstream(c,'GET',path,null,signal));
 async function uiOwner(threadId:string,projectId:string){
  const owner=await bindings.validateOwner({threadId,projectId});
  // The SDK resolves only primary threads. The UI slot's IDs are selectors,
  // never authority to mutate a remote or a virtual sidebar entry.
  const all=await configurations();
  const servers=all.enabled?all.servers.filter(c=>allowsAgentRead(c,'read')):[];
  return {owner,servers};
 }
 const uiBody=z.object({ownerThreadId:z.string().regex(/^thr_[a-z0-9]+$/),ownerProjectId:z.string().regex(/^proj_[a-z0-9]+$/),serverId:z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),projectId:z.string().regex(/^proj_[a-z0-9]+$/),threadId:z.string().regex(/^thr_[a-z0-9]+$/),alias:z.string().trim().min(1).max(80).optional(),bindingEpoch:z.string().uuid().optional()}).strict();
 async function mutation(ctx:any,kind:'attach'|'detach'){
  const contentType=ctx.req.header('content-type')??'';
  if(!/^application\/json(?:\s*;|\s*$)/i.test(contentType))return ctx.json({error:'JSON required'},415);
  const length=Number(ctx.req.header('content-length')??0);
  if(length>2048)return ctx.json({error:'Request too large'},413);
  let input;try{const raw=await ctx.req.text();if(raw.length>2048)throw Error();input=uiBody.parse(JSON.parse(raw));}catch{return ctx.json({error:'Invalid request'},400);}
  try{
   const {servers}=await uiOwner(input.ownerThreadId,input.ownerProjectId);
   if(!servers.some(c=>c.serverId===input.serverId&&c.projectId===input.projectId))return ctx.json({error:'Remote scope unavailable'},403);
   const context={threadId:input.ownerThreadId,projectId:input.ownerProjectId};
   const target={serverId:input.serverId,projectId:input.projectId,threadId:input.threadId};
   const result=kind==='attach'?await bindings.attach({...target,...(input.alias?{alias:input.alias}:{})},context):await bindings.detachUi(target,context,input.bindingEpoch);
   return ctx.json(result);
  }catch(e){return ctx.json({error:e instanceof ReadError?e.message:'Binding unavailable or owner invalid'},e instanceof ReadError?403:503);}
 }
 bb.http.route('POST','/attach',ctx=>mutation(ctx,'attach'),{auth:'local'});
 bb.http.route('POST','/detach',ctx=>mutation(ctx,'detach'),{auth:'local'});
 bb.http.route('GET','/candidates',async ctx=>{
  const ownerThreadId=ctx.req.query('ownerThreadId')??'',ownerProjectId=ctx.req.query('ownerProjectId')??'';
  const serverId=ctx.req.query('serverId')??'',offset=Number(ctx.req.query('offset')??0);
  const search=(ctx.req.query('q')??'').trim().toLocaleLowerCase();
  if(!Number.isInteger(offset)||offset<0||offset>1000000||search.length>80)return ctx.json({error:'Invalid page'},400);
  try{
   const {servers}=await uiOwner(ownerThreadId,ownerProjectId);
   const choices=servers.filter(c=>allowsAgentRead(c,'list')).map(c=>({serverId:c.serverId,projectId:c.projectId,label:c.label}));
   if(!serverId)return ctx.json({servers:choices,threads:[],nextOffset:null});
   const choice=choices.find(c=>c.serverId===serverId),connection=servers.find(c=>c.serverId===serverId&&c.projectId===choice?.projectId);
   if(!choice||!connection)return ctx.json({error:'Remote scope unavailable'},403);
   let cursor=offset,more=false,limitReached=false,found:Array<{id:string,title:string|null,status:string|null}>=[];
   // Search at most four bounded pages per request. The cursor remains the
   // remote offset, so an incomplete search can continue without replay.
   for(let pageNumber=0;pageNumber<(search?4:1);pageNumber++){
    const page=await reads.list({serverId,projectId:choice.projectId,offset:cursor,limit:25,archived:false});
    found.push(...page.threads.filter(t=>!search||`${t.title??''} ${t.id}`.toLocaleLowerCase().includes(search)));
    cursor=page.nextOffset;more=page.mayHaveMore;
    if(more&&cursor>1000000){limitReached=true;break;}
    if(!more||found.length>=25)break;
   }
   const now=await uiOwner(ownerThreadId,ownerProjectId);
   const current=now.servers.find(c=>c.serverId===serverId&&c.projectId===choice.projectId);
   if(!current||!allowsAgentRead(current,'list')||keyOf(current)!==keyOf(connection))return ctx.json({error:'Remote scope changed'},409);
   const attached=new Set(bindings.own(ownerThreadId).filter(b=>b.ownerProjectId===ownerProjectId).map(b=>`${b.serverId}/${b.projectId}/${b.remoteThreadId}`));
   return ctx.json({servers:choices,threads:found.filter(t=>!attached.has(`${serverId}/${choice.projectId}/${t.id}`)).map(t=>({serverId,projectId:choice.projectId,threadId:t.id,title:t.title,status:t.status})),nextOffset:more&&!limitReached?cursor:null,limitReached});
  }catch(e){return ctx.json({error:e instanceof ReadError?e.message:'Candidates unavailable'},e instanceof ReadError?403:503);}
 },{auth:'local'});
 bb.http.route('GET','/attached',async ctx=>{
  const threadId=ctx.req.query('threadId');
  const projectId=ctx.req.query('projectId');
  if(!threadId||!projectId)return ctx.json({bindings:[],eligible:false},400);
  try{const {servers}=await uiOwner(threadId,projectId);if(!servers.length)return ctx.json({bindings:[],eligible:false});
   const thread=await bb.sdk.threads.get({threadId});
   const entries=await Promise.all(bindings.own(threadId).filter(b=>b.ownerProjectId===thread.projectId&&servers.some(c=>c.serverId===b.serverId&&c.projectId===b.projectId)).slice(0,100).map(async b=>{
    let title:string|null=null,status:string='unavailable',error:string|null=null;
    try{const result=await reads.status({serverId:b.serverId,projectId:b.projectId,threadId:b.remoteThreadId});title=result.thread.title;status=result.thread.status??'unknown';}catch(e){error=e instanceof ReadError?e.code:'federation_read_unavailable';}
    return {binding:b,row:{serverId:b.serverId,projectId:b.projectId,threadId:b.remoteThreadId,bindingEpoch:b.bindingEpoch,alias:b.alias,capability:b.capability,title,status,error}};
   }));
   const final=await uiOwner(threadId,projectId);
   if(!final.servers.length)return ctx.json({bindings:[],eligible:false});
   const visible=[];
   for(const entry of entries)if(final.servers.some(c=>c.serverId===entry.binding.serverId&&c.projectId===entry.binding.projectId)&&await bindings.matchesConfig(entry.binding))visible.push(entry.row);
   return ctx.json({bindings:visible,eligible:true});
  }catch{return ctx.json({bindings:[],eligible:false},404);}
 });
 bb.http.route('GET','/preview',async ctx=>{
  const serverId=ctx.req.query('serverId'),projectId=ctx.req.query('projectId'),threadId=ctx.req.query('threadId');
  try{const result=await reads.status({serverId,projectId,threadId});
   const escape=(s:unknown)=>String(s??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]!));
   const body=`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Federation preview</title><style>body{font:16px system-ui;background:#10161d;color:#e9eef4;max-width:45rem;margin:3rem auto;padding:1rem}small{color:#9daebd}article{border:1px solid #405263;border-radius:12px;padding:1.3rem;overflow-wrap:anywhere}</style><article><small>Read-only remote thread preview</small><h1>${escape(result.thread.title??result.source.threadId)}</h1><p>${escape(result.source.serverId)} / ${escape(result.source.projectId)} / ${escape(result.source.threadId)}</p><p>Status: ${escape(result.thread.status)}</p></article>`;
   return new Response(body,{headers:{'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",'cache-control':'no-store'}});
  }catch{return ctx.json({error:'Preview unavailable'},404);}
 });
 const handoffs=createHandoffs({selected,exclusive,get:json,load:id=>bb.storage.kv.get(`handoff:${id}`)});
 bb.rpc.register(handoffRpc,{
  handoffSource:(input,ctx)=>handoffs.source(input,ctx?.experimental_caller?.kind==='plugin'),
  handoffTargets:()=>handoffs.targets(),handoffOptions:()=>handoffs.options(),
  handoffBegin:()=>handoffs.begin(),handoffUpload:()=>handoffs.upload(),
  handoffCommit:()=>handoffs.commit(),handoffStatus:input=>handoffs.status(input),
 });
 registerImageRoutes(bb,{selected,exclusive,get:(c,path)=>upstream(c,'GET',path)});
 registerAgentActions(bb,db,{
  select:selected,
  validateOwner:ctx=>bindings.validateOwner(ctx,true),
  attach:async (target,ctx)=>(await bindings.attach(target,ctx,true)).binding,
  writePolicySignal:()=>writePolicy.signal,
  async verifyTarget(c,target,signal,relayThreadId){
   const all=await configurations();
   const ids=[target.projectId,target.threadId,...(relayThreadId?[relayThreadId]:[])];
   await assertExclusive(ids,primaryExists,all.servers.filter(other=>other.serverId!==c.serverId).map(other=>async id=>{
    const result=await upstream(other,'GET',entityPath(id),null,signal);
    if(result.status===404)return false;
    if(result.status===200)return true;
    throw Error('Cannot verify current ownership');
   }));
   const project=await json(c,entityPath(target.projectId),signal);
   if(relayThreadId){
    if(relayThreadId!==c.relayThreadId||relayThreadId===target.threadId)throw Error('Relay outside configured scope');
    const relay=await json(c,entityPath(relayThreadId),signal);
    if(relay.id!==relayThreadId||relay.projectId!==target.projectId||relay.deletedAt!==null||relay.archivedAt!==null)
      throw Error('Relay outside configured scope');
   }
   const thread=await json(c,entityPath(target.threadId),signal);
   if(project.id!==target.projectId||thread.id!==target.threadId||thread.projectId!==target.projectId||
      thread.deletedAt!==null||thread.archivedAt!==null)throw Error('Target outside configured scope');
   signal.throwIfAborted();
   return thread.status;
  },
  send(c,input,signal){
   return host.call('sendMessage',{...input,sshTarget:c.sshTarget,port:c.remotePort},{hostId:c.bridgeHostId,signal,timeoutMs:30000})
     .then(result=>result.delivery);
  },
  stop(c,threadId,signal){
   return host.call('stop',{sshTarget:c.sshTarget,port:c.remotePort,threadId},{hostId:c.bridgeHostId,signal,timeoutMs:30000})
     .then(result=>result.acknowledged);
  },
 });
 bb.http.route('GET','/config',async ctx=>{try{const c=await configurations();return ctx.json({enabled:c.enabled,servers:c.servers.map(publicServer)});}catch{return ctx.json({enabled:false,servers:[],error:'Invalid server settings'},400);}});
 bb.http.route('GET','/diagnostics',ctx=>ctx.json({failures}));
 bb.http.route('GET','/check',async ctx=>{
  const cfg=await configurations();const rows=await Promise.all(cfg.servers.map(async c=>{try{await monitor(c).check();const d=await inventory(c,true);return {serverId:c.serverId,ok:true,projectId:c.projectId,threads:d.inventory.threads.size};}catch(e){return {serverId:c.serverId,ok:false,error:failureLabels[failureKind(e)]};}}));
  return ctx.json({ok:rows.length>0&&rows.every(r=>r.ok),servers:rows});
 });
 bb.http.route('POST','/proxy',async ctx=>{
  const d={at:Date.now(),serverId:'',method:'',path:'',error:''};
  try{
   const raw=await ctx.req.json();const {serverId='default',navigationProjectId,...envelope}=raw;
   const parsed=requestSchema.safeParse(envelope);if(!parsed.success||typeof serverId!=='string')return ctx.json({error:{message:'Invalid federation request'}},400);
   const {method,path,body}=parsed.data;
   const scope=proxyScope(method,path,body);
   if(!scope)return ctx.json({error:{code:'federation_scope',message:'Route unavailable through the federation read proxy.'}},403);
   const c=await selected(serverId);d.serverId=c.serverId;d.method=method;d.path=path.split('?')[0];
   if(!c.permissions.includes(scope))return ctx.json({error:{code:'federation_scope',message:'Remote scope is disabled.'}},403);
   if(!allowsDirectRead(c,ctx.req.raw.headers))return ctx.json({error:{code:'federation_read_denied',message:'Agent reads are not enabled for this server.'}},403);
   const navigation=navigationProjectId!==undefined;
   if(navigation&&(navigationProjectId!==c.projectId||method!=='GET'||!/^\/api\/v1\/threads\/thr_[a-z0-9]+$/.test(path)))
    return ctx.json({error:{message:'Invalid navigation target'}},400);
   const url=new URL(path,'http://remote.invalid');
   const data=await inventory(c,scope==='list');const i=data.inventory;
   await verifyUnknown(c,i,routingIds(path));
   const verdict=classifyRequest(method,path,body,i,c.permissions);
   if(!verdict.ok)return ctx.json({error:{code:'federation_scope',message:verdict.reason}},403);
   await assertCurrent(c);
   if(scope==='list'){
    if(method==='HEAD'){noteRecovered(c.serverId);return new Response(null,{status:200,headers:{'cache-control':'no-store'}});}
    if(url.pathname==='/api/v1/sidebar-bootstrap'){noteRecovered(c.serverId);return ctx.json({sections:[],projects:[data.project],personalProject:null});}
    if(url.pathname==='/api/v1/projects'){noteRecovered(c.serverId);return ctx.json([data.project]);}
    if(url.pathname==='/api/v1/hosts'){const rows=(await json(c,path)).filter((h:any)=>i.hosts.has(h.id));noteRecovered(c.serverId);return ctx.json(rows);}
    url.searchParams.set('projectId',c.projectId);
    const rows=(await json(c,url.pathname+url.search)).filter((e:any)=>e.projectId===c.projectId);
    noteRecovered(c.serverId);
    return ctx.json(rows);
   }
   const r=await upstream(c,method,path);
   if(navigation&&r.status===200)await exclusive(c,[c.projectId,...routingIds(path)],true,true);
   await assertCurrent(c);
   noteRecovered(c.serverId);
   return new Response(method==='HEAD'||[204,205,304].includes(r.status)?null:Buffer.from(r.bodyBase64,'base64'),{status:r.status,headers:{'content-type':r.contentType,'cache-control':'no-store'}});
  }catch(e){if(e instanceof PrimaryCollisionError){const response=ctx.json({error:{code:'federation_primary_owner',message:e.message}},409);response.headers.set('x-bb-federation-primary',e.id);return response;}d.error=failureLabels[failureKind(e)];failures.push(d);if(failures.length>30)failures.shift();const warning=failureLog.recordFailure(d.serverId,d.error);if(warning)bb.log.warn(warning);return ctx.json({error:{code:'federation_unavailable',message:d.error}},503);}
 });
 host.experimental_onSignal('frame',({hostId,payload})=>{
  const client=clients.get(payload.id);if(!client||client.config.bridgeHostId!==hostId||client.closed)return;
  let m:any;try{m=JSON.parse(payload.data);}catch{return;}client.lastSeen=Date.now();
  if(m.type==='thread-timeline'&&client.config.permissions.includes('read')){
   const t=m.target,i=caches.get(client.config.serverId)?.inventory;
   if(t?.kind==='thread-timeline'&&i?.threads.has(t.threadId)&&client.timelineSubscriptions.has(JSON.stringify([t.threadId,t.segmentLimit,t.deferContent]))&&client.socket.readyState===1)client.socket.send(payload.data);
   return;
  }
  if(m.type!=='changed'||!client.config.permissions.includes('list'))return;
  const cached=caches.get(client.config.serverId),i=cached?.inventory;if(!i)return;
  // Unknown IDs never gain ownership from a signal. Refresh the verified project list instead.
  if(m.entity==='thread'&&!i.threads.has(m.id)){
   if(m.metadata?.projectId===i.projectId&&client.socket.readyState===1){cached!.at=0;client.socket.send(JSON.stringify({type:'changed',entity:'project',id:i.projectId,changes:['threads-changed']}));}return;
  }
  const allowed=m.entity==='project'&&m.id===i.projectId||m.entity==='thread'&&i.threads.has(m.id)||m.entity==='environment'&&i.environments.has(m.id)||m.entity==='host'&&i.hosts.has(m.id);
  if(allowed&&client.socket.readyState===1){cached!.at=0;client.socket.send(payload.data);}
 });
 host.experimental_onSignal('closed',({hostId,payload})=>{const c=clients.get(payload.id);if(c&&c.config.bridgeHostId===hostId&&!c.closed)c.socket.close(4001,'Remote unavailable');});
 host.experimental_onWorkerExit(({hostId})=>{for(const c of clients.values())if(c.config.bridgeHostId===hostId)c.socket.close(4001,'Bridge unavailable');});
 const heartbeat=setInterval(()=>{for(const [id,c]of clients){if(!c.ready||c.closed)continue;if(Date.now()-c.lastSeen>45000){c.socket.close(4001,'Remote heartbeat timed out');continue;}
  void selected(c.config.serverId).then(current=>{if(keyOf(current)!==keyOf(c.config))throw Error('Configuration changed');return host.call('send',{id,data:'{"type":"ping"}'},{hostId:c.config.bridgeHostId,timeoutMs:5000});}).then(r=>{if(!r.ok)c.socket.close(4001,'Bridge unavailable');}).catch(()=>c.socket.close(4001,'Bridge unavailable'));
 }},20000);
 async function closeClient(id:string){const c=clients.get(id);if(!c)return;c.closed=true;clients.delete(id);await host.call('disconnect',{id},{hostId:c.config.bridgeHostId}).catch(()=>{});}
 bb.http.experimental_websocket('/remote-ws',context=>{
  const id=randomUUID(),serverId=context.url.searchParams.get('serverId')??'default';let ended=false;const early:string[]=[];
  async function forward(data:string){
   const c=clients.get(id);if(!c||c.closed)return;let m:any;try{m=JSON.parse(data);}catch{return;}
   if(!['subscribe','unsubscribe','ping'].includes(m?.type))return;
   await assertCurrent(c.config);
   if(m.type==='ping')data=JSON.stringify({type:'ping'});
   if(m.type!=='ping'){
    const t=m.target,i=caches.get(serverId)?.inventory;if(!i||!t)return;
    if(c.config.permissions.includes('read')&&['thread-detail','thread-timeline'].includes(t.kind)&&!i.threads.has(t.threadId)){if(!/^thr_[a-z0-9]+$/.test(t.threadId??''))return;await verifyUnknown(c.config,i,[t.threadId]);}
    const selectors:Record<string,string>={'thread-detail':'threadId','thread-timeline':'threadId','project-detail':'projectId','environment-detail':'environmentId','host-detail':'hostId'};
    const list=['thread-list','project-list','host-list','environment-list'].includes(t.kind);
    const valid=list?c.config.permissions.includes('list'):c.config.permissions.includes('read')&&(
     ['thread-detail','thread-timeline'].includes(t.kind)&&i.threads.has(t.threadId)||t.kind==='project-detail'&&t.projectId===i.projectId||t.kind==='environment-detail'&&i.environments.has(t.environmentId)||t.kind==='host-detail'&&i.hosts.has(t.hostId));
    if(!valid)return;
    const target:Record<string,unknown>={kind:t.kind};
    if(!list)target[selectors[t.kind]]=t[selectors[t.kind]];
    if(t.kind==='thread-timeline'){
     if(!(t.segmentLimit===null||Number.isInteger(t.segmentLimit)&&t.segmentLimit>0)||typeof t.deferContent!=='boolean')return;
     target.segmentLimit=t.segmentLimit;target.deferContent=t.deferContent;
     if(m.type==='subscribe')c.timelineSubscriptions.add(JSON.stringify([t.threadId,t.segmentLimit,t.deferContent]));else c.timelineSubscriptions.delete(JSON.stringify([t.threadId,t.segmentLimit,t.deferContent]));
    }
    data=JSON.stringify({type:m.type,target});
   }
   if(!c.ready){if(c.queue.length<128)c.queue.push(data);return;}
   await assertCurrent(c.config);
   const result=await host.call('send',{id,data},{hostId:c.config.bridgeHostId});if(!result.ok)throw Error('Remote disconnected');
  }
  return {
   async onOpen(socket){try{const config=await selected(serverId);if(!allowsDirectRead(config,context.headers))throw Error('Agent reads are not enabled for this server.');await inventory(config);if(ended||socket.readyState!==1)return;const c:Client={socket,config,ready:false,closed:false,queue:[],lastSeen:Date.now(),timelineSubscriptions:new Set()};clients.set(id,c);
    for(const data of early.splice(0))await forward(data);await host.call('connect',{id,sshTarget:config.sshTarget,port:config.remotePort},{hostId:config.bridgeHostId});
    if(c.closed||ended||socket.readyState!==1){await host.call('disconnect',{id},{hostId:config.bridgeHostId});await closeClient(id);return;}
    c.ready=true;socket.send('{"type":"fedprobe-remote-ready"}');for(const data of c.queue.splice(0))await forward(data);
   }catch{socket.close(4001,'Remote unavailable');await closeClient(id);}},
   async onMessage(socket,raw){if(ended)return;const data=typeof raw==='string'?raw:new TextDecoder().decode(raw);if(data.length>65536)return;if(!clients.has(id)){if(early.length<128)early.push(data);return;}try{await forward(data);}catch{socket.close(4001,'Remote unavailable');await closeClient(id);}},
   async onClose(){ended=true;early.length=0;await closeClient(id);},
  };
 });
 bb.onDispose(async()=>{stopped=true;writePolicy.abort();watcher.dispose();reconciler.dispose();if(configTimer!==null)clearTimeout(configTimer);for(const e of monitors.values())e.recovery.dispose();monitors.clear();failureLog.clear();clearInterval(heartbeat);for(const [id,c]of clients){c.socket.close(1001,'Federation disabled');await closeClient(id);}});
}
