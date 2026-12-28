import {nativeCatalogProcessSchema,nativeExternalTaskCheckSchema,nativeExternalTaskVerdictSchema,nativeLinuxTaskProcessSchema,nativeProbeLaunchSchema,nativeProbeResultSchema} from './native-probe-wire.js';
import {nativeQuotaAnswerSchema,nativeQuotaRequestSchema} from './native-quota-wire.js';
import {defineRpcContract} from '@get-bb/plugin-sdk';
import {z} from 'zod';
import {access} from 'node:fs/promises';
import {homedir,platform} from 'node:os';
import path from 'node:path';
import {providerSchema} from './contracts.js';
import {BrowserLaunchError,closedSignInHosts,extractBrowserLaunchErrorCode,ianaTimezone,openAccountBrowser,listBrowserProfiles,resolveAccount,safeBrowserUrl,type BrowserProfileInfo,type OpenAccountBrowserResult} from './browser-profiles.js';
import {readVpnEvidence} from './vpn-policy.js';
import {browserExitMethods,exitKeySchema} from './browser-exit-wire.js';
import {googleUltraHostMethods} from './google-ultra-wire.js';
import {POOL_SERVER,type BrowserExitTunnels} from './browser-exit-tunnels.js';
import {EgressUnavailable,type BrowserExit} from './account-egress.js';

const accountSchema=z.object({id:z.string().uuid(),provider:providerSchema,label:z.string().min(1).max(512),email:z.string().email().max(512).nullable()}).strict();
export type BrowserAccount=z.infer<typeof accountSchema>;
const accountsSchema=z.array(accountSchema).max(256).refine(a=>new Set(a.map(x=>x.id)).size===a.length);
const urlSchema=z.string().max(8192).refine(s=>{try{safeBrowserUrl(s);return true;}catch{return false;}});
const openInput=z.object({accounts:accountsSchema,routedAccountIds:z.array(z.string().uuid()).max(256).optional(),accountId:z.string().uuid(),url:urlSchema.optional(),proxyUrl:z.string().max(4096).optional(),
 /** An exit on the pool server; its tunnel to this machine is already up. */
 exitKey:exitKeySchema.optional(),timezone:z.string().refine(value=>ianaTimezone(value)!==null).optional()}).strict()
 .refine(i=>i.exitKey===undefined||(i.proxyUrl===undefined&&i.timezone!==undefined));
const listInput=z.object({accounts:accountsSchema,routedAccountIds:z.array(z.string().uuid()).max(256).optional()}).strict();
const rowSchema=z.object({accountId:z.string(),provider:z.string(),label:z.string(),email:z.string().nullable(),profileName:z.string(),profileDirectory:z.string(),profileDir:z.string(),exists:z.boolean(),updatedAt:z.number().nullable()}).strict();
export const browserHostContract=defineRpcContract({
 nativeProbeCapabilities:{input:z.object({executorId:z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)}).strict(),output:z.object({protocol:z.union([z.literal(0),z.literal(1)])}).strict()},
 nativeProbe:{input:nativeProbeLaunchSchema,output:nativeProbeResultSchema},
 nativeQuota:{input:nativeQuotaRequestSchema,output:nativeQuotaAnswerSchema},
 linuxTaskProcessStatus:{input:nativeLinuxTaskProcessSchema,output:z.object({stopped:z.boolean()}).strict()},
 catalogProcessStatus:{input:nativeCatalogProcessSchema,output:z.object({stopped:z.boolean()}).strict()},
 externalTaskStatus:{input:nativeExternalTaskCheckSchema,output:nativeExternalTaskVerdictSchema},
 grokHome:{input:z.object({}).strict(),output:z.object({path:z.string().min(1).max(4096)}).strict()},
 open:{input:openInput,output:z.object({opened:z.literal(true)}).strict()},
 list:{input:listInput,output:z.array(rowSchema).max(256)},
 ...browserExitMethods,
 ...googleUltraHostMethods,
});
type OpenInput=z.infer<typeof openInput>;
export type BrowserRoute=Pick<OpenInput,'proxyUrl'|'exitKey'|'timezone'>;
export interface BrowserRouterOptions {
 getHostId:()=>string|null;
 routedAccountIds?:()=>string[];
 exitForAccount?:(id:string)=>Promise<BrowserExit|undefined>;
 /** Checks an exit that only the server can reach and returns its timezone. */
 exitTimezone?:(account:BrowserAccount,exit:BrowserExit)=>Promise<string>;
 tunnels?:Pick<BrowserExitTunnels,'ensure'|'release'>;
 listHosts:()=>Promise<readonly {id:string,status:string}[]>;
 accounts:()=>Promise<readonly BrowserAccount[]>;
 callHost:(method:'open'|'list',input:OpenInput|z.infer<typeof listInput>,hostId:string)=>Promise<unknown>;
 localOpen:(query:string,url:string|undefined,route:BrowserRoute)=>Promise<OpenAccountBrowserResult>;
 localList:()=>Promise<BrowserProfileInfo[]>;
}
const NOT_OPENED='Браузер не открыт: другим маршрутом он не запускается.';
/** Why an assigned exit cannot serve a browser, and what to do. Null for causes that have nothing to do with the exit. */
function exitFailureMessage(error:unknown,serverExit:boolean):string|null{
 if(error instanceof EgressUnavailable)switch(error.diagnostic.reason){
  case 'profile_missing':return `${NOT_OPENED} Назначенного профиля выхода больше нет в реестре. Выберите выход заново в разделе «Доступ и маршрут».`;
  case 'host_mismatch':return `${NOT_OPENED} Назначенный выход не разрешён для машины, на которой сейчас работает Pooler. Выберите в разделе «Доступ и маршрут» выход, который её поддерживает.`;
  case 'secret_storage_missing':case 'secret_unreadable':case 'secret_mismatch':
   return `${NOT_OPENED} Не удалось прочитать сохранённый адрес прокси с паролем. Введите его заново в разделе «Доступ и маршрут».`;
  default:return null;
 }
 switch(extractBrowserLaunchErrorCode(error)){
  case 'exit_timezone_ambiguous':
   return `${NOT_OPENED} Выход работает, но в его стране несколько часовых поясов, и Pooler не выбирает наугад. Укажите пояс командой «bb pool egress timezone <profile-id> <version> <пояс>», например Europe/Madrid, и откройте браузер снова.`;
  case 'exit_geo_unavailable':
   return serverExit?`${NOT_OPENED} Не удалось узнать часовой пояс выхода: службы геолокации и адрес провайдера не дали ответа. Повторите позже или укажите пояс командой «bb pool egress timezone <profile-id> <version> <пояс>».`:null;
  case 'exit_hosts_closed':
   return `${NOT_OPENED} Выход не пропускает адреса, без которых вход не работает: ${closedSignInHosts(error).join(', ')}. Откройте их на узле выхода (порт 443) и повторите.`;
  case 'exit_refused':
   return `${NOT_OPENED} Выход отвечает, но не пропускает даже адреса провайдера этого аккаунта. Проверьте список разрешённых доменов на узле выхода.`;
  case 'proxy_unreachable':case 'proxy_connect_timeout':
   return serverExit?`${NOT_OPENED} SSH-туннель к выходу не отвечает на сервере Pooler. Проверьте, что туннель запущен и узел выхода доступен, и повторите.`:null;
  case 'exit_tunnel_unavailable':
   return `${NOT_OPENED} Машина с браузером не приняла соединение с выходом на сервере Pooler. Проверьте, что она в сети и BB на ней работает, и повторите.`;
  case 'close_browser_first':
   return 'Браузер этого аккаунта уже открыт с прежним выходом или часовым поясом. Полностью закройте его (на Mac — Cmd+Q) и откройте снова.';
  default:return null;
 }
}
function remoteOpenFailureMessage(error:unknown,context:{routed:boolean;signIn:boolean}):string{
 const code=extractBrowserLaunchErrorCode(error);
 switch(code){
  case 'proxy_connect_timeout':
   return 'Account browser did not open: the assigned account proxy timed out while connecting from the Mac. Check that the proxy is reachable from the Mac and retry.';
  case 'proxy_unreachable':
   return 'Account browser did not open: the assigned account proxy is unreachable from the Mac. Check the proxy settings and connectivity on the Mac and retry.';
  case 'proxy_auth_failed':
   return 'Account browser did not open: the assigned account proxy rejected authentication (407). Check the proxy credentials and retry.';
  case 'exit_geo_unavailable':
   return context.routed
    ? 'Account browser did not open: the exit timezone lookup services did not return a valid timezone through the assigned proxy. Retry shortly or check proxy egress.'
    : 'Account browser did not open: could not determine the exit IP timezone. Check VPN and network connectivity on the Mac and retry.';
  case 'vpn_unverified':
   return 'Account browser did not open: verified Mac VPN (verified_ipv4) is required. Check VPN on the Mac and retry.';
  case 'helium_running':
   return context.signIn
    ? 'Sign-in browser did not open: Helium is already running without a live transport supervisor. Close Helium once on the Mac, then click sign-in again.'
    : 'Account browser did not open: Helium is already running without a live transport supervisor. Close Helium once on the Mac and retry.';
  case 'helium_missing':
   return 'Account browser did not open: Helium browser is not installed on the selected Mac host.';
  case 'proxy_required':
   return 'Account browser did not open: an assigned account proxy is required for this routed account.';
  case 'registry_missing':
   return 'Account browser did not open: the retained Mac browser profile registry is missing.';
  case 'unsupported_host_os':
   return 'Account browser did not open: the selected browser host is not macOS.';
  case 'profile_store_busy':
   return 'Account browser did not open: the Mac browser profile store is busy. Retry shortly.';
  case 'browser_exited':
   return 'Account browser did not open: Helium exited during launch on the Mac. Retry or check Helium on the Mac.';
  default:
   return context.signIn
    ? 'Remote sign-in browser did not confirm launch. Check the Mac before retrying. On first sign-in, close Helium once to prepare the new profile, then click sign-in again.'
    : 'Remote account browser did not confirm launch. Check the Mac before retrying.';
 }
}
export function createBrowserRouter(options:BrowserRouterOptions){
 const inventory=async()=>accountsSchema.parse((await options.accounts()).map(({id,provider,label,email})=>({id,provider,label,email})));
 async function target(id:string){
  if(!(await options.listHosts()).some(h=>h.id===id&&h.status==='connected'))throw Error('Account browser host is unavailable; no local fallback.');
  if(options.getHostId()!==id)throw Error('Account browser host changed; retry after checking configuration.');
 }
 return {
  async openAgyLogin(url:string):Promise<{opened:true}>{
   const id=options.getHostId();
   if(id===null)throw Error('Select the Mac account browser host before signing in.');
   const parsed=new URL(url);
   if(parsed.origin!=='https://accounts.google.com'||parsed.pathname!=='/o/oauth2/v2/auth'||parsed.username||parsed.password||parsed.hash)throw Error('Invalid Google authorization URL');
   // A stable onboarding profile is separate from every imported account profile.
   const onboarding:BrowserAccount={id:'01f92891-506b-4b5c-b164-035d69bf8288',provider:'agy',label:'Antigravity sign-in',email:null};
   const accounts=await inventory();
   if(accounts.some(a=>a.id===onboarding.id))throw Error('Onboarding profile identity collision');
   const input=openInput.parse({accounts:[...accounts,onboarding],...(options.routedAccountIds?{routedAccountIds:options.routedAccountIds()}:{}),accountId:onboarding.id,url});
   await target(id);
   try{return browserHostContract.open.output.parse(await options.callHost('open',input,id));}
   catch(error){throw Error(remoteOpenFailureMessage(error,{routed:false,signIn:true}));}
  },
  async open(query:string,url?:string):Promise<{opened:true;local?:OpenAccountBrowserResult}>{
   const id=options.getHostId();
   const accounts=await inventory();const account=resolveAccount(accounts,query);
   const explained=(error:unknown,serverExit:boolean)=>{const message=exitFailureMessage(error,serverExit);return message===null?error:Error(message);};
   const exit=await options.exitForAccount?.(account.id).catch(error=>{throw explained(error,false);});
   const viaServer=exit?.serverKey!==undefined;
   if(id!==null)await target(id);
   const routedAccountIds=options.routedAccountIds?.();
   const open=async(route:BrowserRoute)=>id===null?{opened:true as const,local:await options.localOpen(account.id,url,route)}
    :browserHostContract.open.output.parse(await options.callHost('open',
     openInput.parse({accounts,...(routedAccountIds?{routedAccountIds}:{}),accountId:account.id,...(url===undefined?{}:{url}),...route}),id));
   const failed=(error:unknown)=>id===null?explained(error,viaServer)
    :Error(exitFailureMessage(error,viaServer)??remoteOpenFailureMessage(error,{routed:Boolean(exit),signIn:false}));
   if(exit?.serverKey===undefined){
    try{return await open(exit?{proxyUrl:exit.proxyUrl,...(exit.timezone?{timezone:exit.timezone}:{})}:{});}
    catch(error){throw failed(error);}
   }
   // The browser never gets the address itself, also beside the server: the tunnel checks the assignment for every connection.
   const {tunnels,exitTimezone}=options,key=exit.serverKey,hostId=id??POOL_SERVER;
   if(!tunnels||!exitTimezone)throw failed(new BrowserLaunchError('exit_tunnel_unavailable','No tunnel to the exit.'));
   let created=false;
   try{
    const tunnel=await tunnels.ensure({accountId:account.id,hostId,key,timezone:()=>exitTimezone(account,exit)});
    created=tunnel.created;
    return await open({exitKey:key,timezone:tunnel.timezone});
   }catch(error){
    if(created)await tunnels.release(account.id,hostId);
    throw failed(error);
   }
  },
  async list():Promise<BrowserProfileInfo[]>{
   const id=options.getHostId();if(id===null)return options.localList();
   const routedAccountIds=options.routedAccountIds?.();
   const input={accounts:await inventory(),...(routedAccountIds?{routedAccountIds}:{})};await target(id);
   try{return browserHostContract.list.output.parse(await options.callHost('list',input,id));}
   catch{throw Error('Remote account browser inventory is unavailable.');}
  },
 };
}
// Remote mode deliberately reuses the retained Mac registry. Never rebuild it from
// server-side rows: that could point existing accounts at new, empty profiles.
export function createMacBrowserHandlers(deps:{
 platform:()=>string;dataDir:()=>string;
 registryExists:(dir:string)=>Promise<boolean>;
 readEvidence:()=>Promise<{state:string,assurance:string}>;
 open:(options:Parameters<typeof openAccountBrowser>[0])=>Promise<unknown>;
 list:(options:Parameters<typeof listBrowserProfiles>[0])=>Promise<BrowserProfileInfo[]>;
}={
 platform,dataDir:()=>path.join(homedir(),'.bb'),
 registryExists:async dir=>{try{await access(path.join(dir,'plugins','account-pool-balanced','browser-profiles','registry.json'));return true;}catch{return false;}},
 readEvidence:()=>readVpnEvidence(path.join(homedir(),'.local','state','vpnks','vpn-state.json'),Date.now()),
 open:openAccountBrowser,list:listBrowserProfiles,
},exitSocket:(key:string)=>string|undefined=()=>undefined){
 async function local(){
  if(deps.platform()!=='darwin')throw new BrowserLaunchError('unsupported_host_os','Remote account browser requires the selected Mac host.');
  const dir=deps.dataDir();
  if(!await deps.registryExists(dir))throw new BrowserLaunchError('registry_missing','Retained Mac account browser registry is missing; prepare it before server migration.');
  return dir;
 }
 return {
  async open(raw:OpenInput,signal?:AbortSignal):Promise<{opened:true}>{
   signal?.throwIfAborted();
   const input=openInput.parse(raw);resolveAccount(input.accounts,input.accountId);
   const dataDir=await local();const evidence=await deps.readEvidence();
   if(evidence.state!=='connected'||evidence.assurance!=='verified_ipv4')throw new BrowserLaunchError('vpn_unverified','Verified Mac VPN is required for the shared account browser.');
   signal?.throwIfAborted();
   const {exitKey:key,timezone}=input;
   let exit:Parameters<typeof openAccountBrowser>[0]['exit'];
   if(key!==undefined){
    const socketPath=exitSocket(key);
    if(!socketPath||!timezone)throw new BrowserLaunchError('exit_tunnel_unavailable','The tunnel to the exit is not up.');
    exit={key,socketPath,timezone};
   }
   await deps.open({accounts:input.accounts,routedAccountIds:input.routedAccountIds,query:input.accountId,url:input.url,proxyUrl:input.proxyUrl,
    ...(exit?{exit}:timezone?{timezone}:{}),dataDir,pluginId:'account-pool-balanced'});
   return {opened:true};
  },
  async list(raw:z.infer<typeof listInput>){
   const input=listInput.parse(raw);const dataDir=await local();
   return deps.list({accounts:input.accounts,routedAccountIds:input.routedAccountIds,dataDir,pluginId:'account-pool-balanced'});
  },
 };
}
