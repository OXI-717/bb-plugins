import {guardFixture} from '../ui-fixture.js';
import {statusSchema} from '../contract.js';

const params=new URLSearchParams(location.search);
const status=guardFixture();
const scenario=params.get('scenario');
if(scenario==='host-block'){
 status.hostIds.push('demo-laptop');status.manualBlockHostIds=['demo-laptop'];
 status.hosts.push({...status.hosts[0]!,id:'demo-laptop',name:'Demo laptop'});
}
if(scenario==='unknown'){
  status.hosts[0]!.vpn='unknown';status.hosts[0]!.available=false;
  status.hosts[0]!.evidence={state:'unknown',assurance:'invalid',reason:'probe_stale',updatedAt:null,probeAt:null};
}
if(scenario==='recovery'||scenario==='unknown'){
  status.ownedDisabledPlugins=['provider-codex'];
  status.suspendNativePluginsGlobally=true;
}
if(scenario==='stops'){status.stoppedThreadIds=['demo-thread-a','demo-thread-b','demo-thread-with-a-long-identifier-for-layout'];status.stopHistory=status.stoppedThreadIds.map(threadId=>({threadId,hostId:'demo-server',at:Date.now(),reason:'manual_block'}));}
if(scenario==='events'){
 status.coordinateAutomations=true;status.automationControllerPath='/controller/oxi-auto';
 status.automations.busy=true;status.automations.needsReconcile=true;
 status.automations.retryAt=Date.now()+5000;
 status.events=[{at:Date.now()-10000,kind:'vpn_blocked',hostId:'demo-server',reason:'host_rpc_failed'},
  {at:Date.now()-5000,kind:'native_paused',pluginId:'provider-codex'},
  {at:Date.now(),kind:'automation_failed',reason:'controller_unavailable'}];
}
if(scenario==='controller'){
 status.coordinateAutomations=true;status.automationControllerPath='/controller/oxi-auto';
 status.automations.busy=true;status.automations.needsReconcile=true;
 status.automations.error='Error: Automation controller refused the action. (action=resume, code=snapshot_changed)';
 status.automations.status={schema:'oxi-auto/protection-status/1',blocked:true,holds:[],restoreRevision:'a'.repeat(64),recoveryPending:true,pausedCount:1,activeRuns:[],errors:[],legacyBlocked:false,
  pendingRestore:[{id:'demo-schedule',projectId:'demo-project',name:'Demo schedule',phase:'paused'}]};
}
if(params.has('long'))status.hosts[0]!.name='Demo machine with a deliberately long name for layout verification';
statusSchema.parse(status);
const rpc={async call(method:string,input?:any){
  if(scenario==='error'&&method==='status')throw new Error('Synthetic host unavailable');
  if(scenario==='loading'&&method==='status')return new Promise<never>(()=>{});
  switch(method){
    case 'resumeThread':return {accepted:true};
    case 'status':break;
    case 'setMode':status.mode=input.mode;break;
    case 'setHostManualBlock':status.manualBlockHostIds=input.blocked?[...status.manualBlockHostIds,input.hostId]:status.manualBlockHostIds.filter(id=>id!==input.hostId);break;
    case 'setManualBlock':status.manualBlock=input.blocked;break;
    case 'setGlobalSuspension':status.suspendNativePluginsGlobally=input.enabled;break;
    case 'restoreOwned':if(status.manualBlock||status.hosts.some(host=>host.selected&&host.vpn!=='connected'))throw new Error('Selected machines must be connected before restoring native plugins.');status.ownedDisabledPlugins=[];break;
    case 'setHosts':status.hostIds=input.hostIds;status.hosts.forEach(host=>host.selected=status.hostIds.includes(host.id));break;
    default:throw new Error('Preview does not implement this action.');
  }
  return structuredClone(status);
}};
export function useRpc<T>(){return rpc;}
export function definePluginApp(factory:unknown){return factory;}

export function useBbNavigate(){return {toThread:(id:string)=>{console.info('Preview navigation',id);}};}

const sdk={threads:{get:async({threadId}:{threadId:string})=>{if(threadId==='demo-thread-b')throw Error('Preview unavailable');return {status:'idle',updatedAt:0,queuedMessageCount:0,title:threadId==='demo-thread-a'?'Проверка защиты VPN':'Long thread title for checking layout, wrapping and navigation in a narrow panel'};}}};
export function useSdk(){return sdk;}
