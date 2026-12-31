import {releasedService} from './released-service.js';
import {errorCategory,fileEvidenceIsFresh,invalidRpcOutput,probeEvidenceIsFresh,readRemoteEvidence,type HostState} from './remote-evidence.js';
import {admissionCatalog,catalogMetrics} from './admission-catalog.js';
import {SharedReadTimeoutError} from './shared-flight.js';
import {linkSignals,withSignals} from './linked-signal.js';
import {machineReads} from './machine-read.js';
import {lateLog,type LateStep} from './late-log.js';
import {randomUUID} from 'node:crypto';
import {AUTOMATION_FAILURE_CONFIRM_MS,AUTOMATION_IDLE_MAX_MS,AUTOMATION_RETRY_MS,automationCallLimitMs,automationIdleDelay,automationReplySchema,automationRetryDelay,automationYields,type AutomationAction,type AutomationStatus} from './automation-contract.js';
import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { admissionAllowed, admissionHardDenial, admissionTemporaryDenial, admissionTimingsSchema, configurationSchema, directUnconfirmed, hostContract, rpcContract, stopObservationSchema, stopReasonSchema } from './contract.js';
import { abortableDelay } from './delay.js';
import {eventJournal,journalOf,type GuardEvent} from './event-journal.js';
import {changeText,authorText} from './change-copy.js';
import {changeSchema,cliAuthor,GUARD,readChanges,rpcAuthor,trimChanges,weakenings,type Author,type Weakening} from './protection-changes.js';
import {pollLog} from './poll-log.js';
import {automaticStopRecovery} from './auto-recovery.js';
import { protectedProvider, PROTECTED_PROVIDERS, type VpnState } from './state.js';
import {actsOnRunningWork,observationTracker,type Reading,type Verdict} from './observation.js';

const CONFIG = 'configuration-v2';
const JOURNAL = 'owned-disabled-native-plugins-v2';
const PENDING = 'pending-native-plugin-changes-v2';
const STOPPED = 'stopped-thread-ids-v1';
const STOP_HISTORY = 'stop-observations-v1';
const RECONCILE_INTERVAL_MS=5_000;
const SLOW_ADMISSION_LOG_MS=1000;
const POLL_RPC_MAX_MS=7500;
const POLL_RPC_LOG_INTERVAL_MS=5000;
const EVENTS = 'protection-events-v1';
const CHANGES = 'protection-changes-v1';
const FAILURE_LOGGED = 'automation-failure-logged-v1';
class AutomationPolicyChanged extends Error {constructor(){super('Automation policy changed; retry required');}}
/** A failed controller call that the log already names. `announce` asks for the general retry line as well. */
class ControllerFailure extends Error {constructor(message:string,readonly announce:boolean){super(message);}}
const NATIVE_PLUGINS = ['provider-codex','provider-claude-code'] as const;
const LIMITATIONS = [
  'Send-now bypasses message.dispatch.',
  'Native plugin suspension is global across hosts and requires separate opt-in.',
  'Guard-owned native plugins resume automatically after VPN recovery; BB cannot distinguish a redundant manual disable while they are already paused.',
  'A crash during plugin disable leaves an ambiguous journal entry for manual review, never automatic restoration.',
  'An ambiguous native plugin change holds its provider until explicitly acknowledged after review.',
  'In-flight connections, running scripts, and existing bridge processes are not a proven network block.',
  'All provider IDs are protected except exact Kimi and Z.ai routes; generic ACP engines are protected.',
  'VPN Guard is BB admission control, not a packet firewall.',
];
type Configuration = z.infer<typeof configurationSchema>;
const initialConfiguration: Configuration = {mode:'observe',manualBlock:false,manualBlockHostIds:[],directHostIds:[],hostIds:[],suspendNativePluginsGlobally:false,coordinateAutomations:false,automationControllerPath:null,automationHostId:null};

export default async function plugin(bb: BbPluginApi) {
  const storedInstance=await bb.storage.kv.get<string>('protection-instance-v1');
  const instanceId=storedInstance&&/^[a-zA-Z0-9_-]{1,80}$/.test(storedInstance)?storedInstance:randomUUID();
  if(storedInstance!==instanceId)await bb.storage.kv.set('protection-instance-v1',instanceId);
  let automationStatus:AutomationStatus|null=null;
  // The last failure stays visible while retries run, until one succeeds or the goal changes.
  let automationError:string|null=null;
  /** What a success of the running attempt leaves in `automationError`: any controller answer clears it first. */
  let automationNotice:string|null=null;
  const rawHold=await bb.storage.kv.get('automation-hold-binding-v1');
  const storedHold=z.object({hostId:z.string(),executable:z.string()}).nullable().safeParse(rawHold);
  const bindingCorrupt=rawHold!==null&&rawHold!==undefined&&!storedHold.success;
  if(bindingCorrupt)automationError='Automation ownership journal is malformed; manual review required';
  let automationBinding=storedHold.success?storedHold.data:null;
  let automationDesired:boolean|null=null;
  let automationPolicyVersion=0;
  let automationOperationVersion=0;
  let automationTail:Promise<void>=Promise.resolve();
  let automationTask:Promise<void>|null=null;
  let coordinationRequested=false;
  let automationBusy=false;
  let lastAutomationAttempt:number|null=null;
  let lastAutomationSuccess:number|null=null;
  let automationRetryAt:number|null=null;
  let automationFailures=0;
  /** Routine checks rest until then. Anything that needs the controller does not wait for it. */
  let automationNextStatusAt:number|null=null;
  let holdNeeded=false;
  let pausesWaiting=0;
  let yieldingCall:AbortController|null=null;
  let automationFailed=false;
  let automationFailingSince:number|null=null;
  let lastCoordinatedVersion:number|null=null;
  let disposed=false;
  const lastPollRpcLog={info:-Infinity,warn:-Infinity};
  const lifetime=new AbortController();
  bb.onDispose(()=>{disposed=true;lifetime.abort();coordinationRequested=false;});
  const journal=eventJournal(await bb.storage.kv.get(EVENTS),events=>bb.storage.kv.set(EVENTS,events),()=>{if(!disposed)bb.log.warn('VPN Guard event journal write failed');});
  bb.onDispose(()=>journal.close());
  // Apart from the events: frequent VPN events must not push these entries out.
  const changeLog=journalOf(changeSchema,readChanges(await bb.storage.kv.get(CHANGES)),entries=>bb.storage.kv.set(CHANGES,entries),()=>{if(!disposed)bb.log.warn('Журнал снятия защиты не сохранён / The log of released protection was not saved.');},trimChanges);
  bb.onDispose(()=>changeLog.close());
  const pollLines=pollLog(summary=>bb.log.debug(`VPN Guard poll summary ${JSON.stringify(summary)}`));
  bb.onDispose(()=>pollLines.close());
  automationFailed=journal.snapshot().slice().reverse().find(e=>e.kind==='automation_failed'||e.kind==='automation_recovered')?.kind==='automation_failed';
  /**
   * The controller failure that the log names now. It gets one line however often it is retried, one more if it
   * outlives the confirmation window, and one when it ends. A stored mark lets one from before a restart end too.
   */
  let loggedFailure:{state:string;at:number;confirmed:boolean}|null=await bb.storage.kv.get(FAILURE_LOGGED)===true?{state:'',at:0,confirmed:true}:null;
  /** Machines that the last catalog read listed as not connected. Empty when that read failed: then nothing is known. */
  let offlineMachines:ReadonlySet<string>=new Set();
  let controllerAnswered=false;
  const observedVpn=new Map<string,string>();
  const observations=observationTracker();
  const rpcHealth=new Map<string,string>();
  let nativeProblem:string|null=null;
  function event(value:Omit<GuardEvent,'at'>) {
    if(disposed)return;
    try {void journal.append(value);}catch {bb.log.warn('VPN Guard event rejected');}
  }
  /** Settles when the log is saved. It never fails: the change itself has been made. */
  async function record(by:Author,changes:readonly Weakening[]):Promise<void> {
    for(const change of changes) {
      try {
        bb.log.info(`VPN Guard: ${changeText({...change,by},'ru')}, ${authorText(by,'ru')} / ${changeText({...change,by},'en')}, ${authorText(by,'en')}`);
        await changeLog.append({...change,by});
      } catch {bb.log.warn('Запись о снятии защиты отклонена / An entry about released protection was rejected.');}
    }
  }
  /** Other plugins may read and strengthen protection, but not weaken it. BB itself names the calling plugin. */
  function assertMayWeaken(by:Author,changes:readonly Weakening[]) {
    if(by.kind!=='plugin'||!changes.length)return;
    bb.log.warn(`Плагину ${by.pluginId} отказано в снятии защиты / Plugin ${by.pluginId} was refused to release protection`);
    throw Error('Другой плагин не может снимать или ослаблять защиту / Another plugin cannot release or weaken protection');
  }
  function markFailureLogged(logged:boolean) {
    void bb.storage.kv.set(FAILURE_LOGGED,logged).catch(()=>{if(!disposed)bb.log.warn('VPN Guard failure mark was not saved');});
  }
  /** Logs a failure state once and says whether it was new. `standing` names a failure that a longer outage confirms. */
  function logFailure(state:string,line:string,standing:string|null):boolean {
    const now=Date.now();
    if(loggedFailure?.state===state) {
      if(standing&&!loggedFailure.confirmed&&now-loggedFailure.at>AUTOMATION_FAILURE_CONFIRM_MS) {
        loggedFailure.confirmed=true;
        bb.log.warn(`VPN Guard controller_unavailable stage=confirmed ${standing}`);
      }
      return false;
    }
    if(!loggedFailure)markFailureLogged(true);
    loggedFailure={state,at:now,confirmed:false};bb.log.warn(line);
    return true;
  }
  function logFailureEnd(line:string) {
    if(!loggedFailure)return;
    loggedFailure=null;markFailureLogged(false);bb.log.info(`VPN Guard ${line}`);
  }
  /** The next attempt may start at once, and a new series of failures starts at the quick pace. */
  function resetAutomationRetry() {automationRetryAt=null;automationFailures=0;automationNextStatusAt=null;}
  /** Work that a running call may not cover: a hold, a release or a newer policy. */
  const coordinationUrgent=()=>holdNeeded||automationBinding!==null||automationOperationVersion!==automationPolicyVersion;
  function automationResting() {
    const left=automationNextStatusAt===null?0:automationNextStatusAt-Date.now();
    // A clock that was set back cannot extend the rest.
    return left>0&&left<=AUTOMATION_IDLE_MAX_MS;
  }
  function assertAutomationCurrent() {if(disposed||automationOperationVersion!==automationPolicyVersion)throw new AutomationPolicyChanged();}
  function automationSerial<T>(operation:()=>Promise<T>):Promise<T> {
    const run=automationTail.then(async()=>{
      if(disposed)throw new AutomationPolicyChanged();
      automationBusy=true;automationOperationVersion=automationPolicyVersion;lastAutomationAttempt=Date.now();automationNotice=automationError;controllerAnswered=false;
      try {
        const value=await operation();assertAutomationCurrent();
        lastAutomationSuccess=Date.now();automationRetryAt=null;automationFailures=0;automationFailingSince=null;
        if(automationFailed){automationFailed=false;event({kind:'automation_recovered'});}
        logFailureEnd(controllerAnswered?'controller_available again':'controller_disconnected');
        return value;
      } catch(error) {
        if(!disposed&&automationOperationVersion===automationPolicyVersion&&!(error instanceof AutomationPolicyChanged)) {
          automationError=String(error);automationDesired=null;automationFailures++;
          automationRetryAt=Date.now()+(holdNeeded?AUTOMATION_RETRY_MS:automationRetryDelay(automationFailures));
          // Journal only a failure that outlives the confirmation window; the retry runs regardless.
          const now=Date.now();automationFailingSince??=now;
          if(!automationFailed&&now-automationFailingSince>AUTOMATION_FAILURE_CONFIRM_MS){automationFailed=true;event({kind:'automation_failed',reason:'controller_unavailable'});}
        }
        throw error;
      } finally {automationBusy=false;}
    });
    automationTail=run.then(()=>undefined,()=>undefined);return run;
  }
  function requestCoordination(force=false) {
    if(disposed)return;
    if(!config.coordinateAutomations&&!automationBinding&&!bindingCorrupt){automationDesired=false;logFailureEnd('controller_disconnected');return;}
    if(!force&&automationRetryAt!==null&&Date.now()<automationRetryAt)return;
    const needed=force||coordinationUrgent();
    if(!needed&&automationResting())return;
    if(force||lastCoordinatedVersion!==automationPolicyVersion)automationDesired=null;
    // A routine cycle never queues another check behind the running one.
    if(automationTask){if(needed)coordinationRequested=true;return;}
    automationTask=automationSerial(async()=>{
      coordinationRequested=false;
      const snapshot=await status();assertAutomationCurrent();await coordinate(snapshot);assertAutomationCurrent();
    }).catch(error=>{
      if(disposed)return;
      if(error instanceof AutomationPolicyChanged||automationOperationVersion!==automationPolicyVersion)coordinationRequested=true;
      else {
        coordinationRequested=false;
        const line='VPN Guard automation coordination failed; retry scheduled';
        if(!(error instanceof ControllerFailure))logFailure(`${config.automationHostId}|${config.automationControllerPath}|${String(error)}`,line,'action=coordinate category=incomplete');
        else if(error.announce)bb.log.warn(line);
      }
    }).finally(()=>{automationTask=null;if(coordinationRequested&&!disposed)requestCoordination(true);});
  }

  const host = bb.hosts.experimental_client({contract:hostContract});
  // In-flight sharing only: concurrent checks share one catalog read and one
  // evidence read per host. Completed results and decisions are never kept.
  let hookCalls=0,protectedHookCalls=0,hostsListTimeouts=0,metricsStartedAt=performance.now();
  function flushDispatchMetrics(){
    const now=performance.now();
    const elapsedMs=Math.round(now-metricsStartedAt);
    if(elapsedMs<60_000)return;
    if(hookCalls||hostsListTimeouts)bb.log.debug(`VPN Guard dispatch metrics ${JSON.stringify({handler:'message.dispatch',elapsedMs,hookCalls,protectedHookCalls,hostsListTimeouts})}`);
    metricsStartedAt=now;hookCalls=0;protectedHookCalls=0;hostsListTimeouts=0;
  }
  const catalog=admissionCatalog({list:args=>bb.sdk.hosts.list(args),get:args=>bb.sdk.hosts.get(args)},lifetime.signal,()=>{hostsListTimeouts++;});
  const machineRead=machineReads((hostId,signal)=>host.call('readState',null,{hostId,signal,timeoutMs:10_000}),lifetime.signal,()=>policyVersion);
  const lateChecks=lateLog(check=>bb.log.warn(`VPN Guard late check ${JSON.stringify(check)}`));
  const listHosts=(generation=policyVersion)=>catalog.list(generation);
  const rawConfig=await bb.storage.kv.get<unknown>(CONFIG);
  const loaded=configurationSchema.safeParse(rawConfig);
  if(!loaded.success&&rawConfig&&typeof rawConfig==='object'&&Object.hasOwn(rawConfig,'manualBlockHostIds'))
    throw Error('Invalid saved machine block configuration; manual review required.');
  let config:Configuration=loaded.success ? loaded.data : initialConfiguration;
  if(config.manualBlockHostIds.some(id=>!config.hostIds.includes(id)))
    throw Error('Saved machine block is outside protected scope; manual review required.');
  if ((config.mode==='enforce' || config.manualBlock) && config.hostIds.length===0) config={...config,mode:'observe',manualBlock:false};
  if(config.suspendNativePluginsGlobally || config.directHostIds.some(id=>!config.hostIds.includes(id)))config={...config,directHostIds:[]};
  if(loaded.success)await bb.storage.kv.set(CONFIG,config);
  await record(GUARD,loaded.success?weakenings(loaded.data,config):rawConfig!=null?[{kind:'state_reset'}]:[]);
  const rawOwned=await bb.storage.kv.get<unknown>(JOURNAL),rawPending=await bb.storage.kv.get<unknown>(PENDING);
  const storedOwned=z.array(z.string()).safeParse(rawOwned),storedPending=z.array(z.string()).safeParse(rawPending);
  if((rawOwned!=null&&!storedOwned.success)||(rawPending!=null&&!storedPending.success))await record(GUARD,[{kind:'state_reset'}]);
  const storedStopped=z.array(z.string()).safeParse(await bb.storage.kv.get<unknown>(STOPPED));
  let owned=new Set((storedOwned.success?storedOwned.data:[]).filter(id=>NATIVE_PLUGINS.includes(id as typeof NATIVE_PLUGINS[number])));
  let pending=new Set((storedPending.success?storedPending.data:[]).filter(id=>NATIVE_PLUGINS.includes(id as typeof NATIVE_PLUGINS[number])));
  if([...pending].some(id=>owned.has(id))) {
    pending=new Set([...pending].filter(id=>!owned.has(id)));
    await bb.storage.kv.set(PENDING,[...pending]);
  }
  let stopped=new Set((storedStopped.success?storedStopped.data:[]).slice(-100));
  const storedHistory=z.array(stopObservationSchema).max(100).safeParse(await bb.storage.kv.get(STOP_HISTORY));
  let stopHistory=storedHistory.success?storedHistory.data:[];
  let tail:Promise<void>=Promise.resolve();
  let previousStates=new Map<string,VpnState>();
  let policyVersion=0;
  let policyEpoch=new AbortController();
  let recheckDirty=false;
  const dispatchWaiting=new Set<string>();
  const dispatchReasons=new Map<string,string>();
  const directRetries=new Map<string,ReturnType<typeof setTimeout>|null>();
  function clearDirectRetry(hostId:string){
    const timer=directRetries.get(hostId);
    if(timer!=null)clearTimeout(timer);
    directRetries.delete(hostId);
  }
  function resetDirectRetries(){
    for(const hostId of directRetries.keys())clearDirectRetry(hostId);
  }
  bb.onDispose(resetDirectRetries);
  function advancePolicy(){
    policyVersion++;
    const previous=policyEpoch;
    policyEpoch=new AbortController();
    previous.abort();
    machineRead.policyChanged();
    recheckDirty=true;
    resetDirectRetries();
  }
  function scheduleDirectRetry(hostId:string,generation:number){
    if(disposed||generation!==policyVersion||directRetries.has(hostId))return;
    const timer=setTimeout(()=>{
      if(directRetries.get(hostId)!==timer)return;
      directRetries.set(hostId,null);
      if(disposed||generation!==policyVersion||!dispatchWaiting.has(hostId))return;
      void bb.experimental_hooks.recheck('message.dispatch').catch(()=>{
        if(!disposed)bb.log.debug('VPN Guard fast message.dispatch recheck failed; reconcile will retry');
      });
    },250+Math.floor(Math.random()*251));
    directRetries.set(hostId,timer);
  }

  function serial<T>(operation:()=>Promise<T>):Promise<T> {
    const run=tail.then(operation,operation);
    tail=run.then(()=>undefined,()=>undefined);
    return run;
  }
  async function readHost(hostId:string) {
    const result=await readRemoteEvidence(async timeoutMs=>{
      const deadline=performance.now()+timeoutMs;
      while(true) {
        const generation=policyVersion;
        try {return (await machineRead.run(hostId,{generation,timeoutMs:Math.max(0,deadline-performance.now()),signal:lifetime.signal})).value;}
        // A policy change ended both reads, not the machine. Ask again under the new policy.
        catch(error) {if(disposed||generation===policyVersion||errorCategory(error)!=='cancelled')throw error;}
      }
    },()=>{});
    // Log transitions only: a machine that stays offline must not write a line per cycle.
    const previous=rpcHealth.get(hostId);
    if(!disposed&&previous!==result.rpc.category) {
      rpcHealth.set(hostId,result.rpc.category);
      if(result.rpc.category!=='ok')bb.log.warn(`VPN Guard host ${hostId} status RPC failed: ${result.rpc.category} (${result.rpc.elapsedMs}ms); repeats are not logged until it changes`);
      else if(previous!==undefined)bb.log.info(`VPN Guard host ${hostId} status RPC recovered`);
    }
    return result;
  }
  const trustedState=(result:Awaited<ReturnType<typeof readHost>>):VpnState=>['verified_ipv4','system_ipv4'].includes(result.evidence?.assurance??'')?result.state:'unknown';
  function readingOf(result:Awaited<ReturnType<typeof readHost>>):Reading {
    if(result.rpc.category!=='ok')return {kind:'unobservable',reason:'host_rpc_failed'};
    const state=trustedState(result);
    if(state==='connected')return {kind:'evidence',state,reason:undefined};
    // The machine answered: whatever it reported is evidence, never "unobservable".
    const reason=stopReasonSchema.safeParse(result.evidence?.reason);
    return {kind:'evidence',state,reason:reason.success?reason.data:'invalid_evidence'};
  }
  /** An answer is as recent as the start of the read that brought it, not as the check that asked. */
  const observedFrom=(result:Awaited<ReturnType<typeof readHost>>,askedAt:number)=>result.readAt??askedAt;
  async function vpn(hostId:string,seen?:(category:Awaited<ReturnType<typeof readHost>>['rpc']['category'])=>void):Promise<VpnState> {
    const askedAt=Date.now();
    const result=await readHost(hostId);
    seen?.(result.rpc.category);
    if(config.hostIds.includes(hostId)&&!directHost(hostId))
      observations.record(hostId,'vpn-required',readingOf(result),observedFrom(result,askedAt),Date.now());
    return trustedState(result);
  }
  const manuallyBlocked = (hostId:string) => config.manualBlock || config.manualBlockHostIds.includes(hostId);
  const directHost = (hostId:string) => config.hostIds.includes(hostId) && config.directHostIds.includes(hostId);
  async function directState(hostId:string,deadline:number,metrics:ReturnType<typeof catalogMetrics>,callerSignal?:AbortSignal):Promise<VpnState> {
    const generation=policyVersion;
    const connected=await withSignals([policyEpoch.signal,lifetime.signal,callerSignal],signal=>catalog.directConnected({hostId,generation,signal,deadline,metrics}));
    return connected&&generation===policyVersion&&directHost(hostId)&&!manuallyBlocked(hostId)?'connected':'unknown';
  }
  async function networkState(hostId:string,seen?:Parameters<typeof vpn>[1]):Promise<VpnState> {
    return directHost(hostId)?directState(hostId,performance.now()+2500,catalogMetrics()):vpn(hostId,seen);
  }
  const poolPolicySchema=z.object({vpnGuardEnabled:z.boolean(),vpnPolicyVersion:z.literal(2),vpnOnlyProviders:z.array(z.string())});
  async function poolPolicy(signal=AbortSignal.timeout(1000)) {
    return poolPolicySchema.parse(await bb.sdk.plugins.callRpc({pluginId:'account-pool-balanced',method:'vpnPolicy.get',input:null,outputSchema:poolPolicySchema,signal}));
  }
  async function status() {
    const readAt=Date.now();
    let serverHostId:string|null=null;
    try {serverHostId=(await bb.sdk.system.config()).primaryHostId;} catch {}
    let listed:Awaited<ReturnType<typeof listHosts>>;
    try {listed=await listHosts();offlineMachines=new Set(listed.filter(h=>h.status!=='connected').map(h=>h.id));}
    catch {listed=[];offlineMachines=new Set();}
    const selected=new Set(config.hostIds);
    // Selected machines feed the observation history used for running-work actions.
    const observe=(id:string,networkMode:'direct'|'vpn-required',reading:Reading,from=readAt)=>{observations.record(id,networkMode,reading,from,Date.now());return observations.view(id);};
    const hosts=await Promise.all(listed.map(async h=>{
      const direct=directHost(h.id);
      let result:Awaited<ReturnType<typeof readHost>>|undefined;
      const connected=h.status==='connected';
      if(selected.has(h.id)&&!direct&&connected)result=await readHost(h.id);
      const available=connected&&result?.rpc.category!=='host_unavailable';
      const observed=!selected.has(h.id)?{}:observe(h.id,direct?'direct':'vpn-required',result?readingOf(result):available?{kind:'evidence',state:'connected',reason:undefined}:{kind:'unobservable',reason:'host_catalog_unavailable'},result?observedFrom(result,readAt):readAt);
      return {id:h.id,name:h.name,selected:selected.has(h.id),available,networkMode:direct?'direct' as const:'vpn-required' as const,evidence:result?.evidence??null,rpc:result?.rpc??null,
        vpn:selected.has(h.id)&&!direct?(!result?'unknown':trustedState(result)):null,...observed};
    }));
    for (const id of selected) if(!listed.some(h=>h.id===id)) {
      const networkMode=directHost(id)?'direct' as const:'vpn-required' as const;
      hosts.push({id,name:id,selected:true,available:false,networkMode,vpn:'unknown',evidence:null,rpc:null,...observe(id,networkMode,{kind:'unobservable',reason:'host_catalog_unavailable'})});
    }
    observations.retain(config.hostIds);lateChecks.retain(config.hostIds);machineRead.forget(config.hostIds);
    let pool:{linked:boolean|null,vpnPolicyVersion:2|null,error:string|null}={linked:null,vpnPolicyVersion:null,error:null};
    try {const raw=await poolPolicy();pool={linked:raw.vpnGuardEnabled,vpnPolicyVersion:raw.vpnPolicyVersion,error:null};}catch{pool.error='Pooler linkage unavailable';}
    return {mode:config.mode,manualBlock:config.manualBlock,manualBlockHostIds:config.manualBlockHostIds,serverHostId,hostIds:config.hostIds,directHostIds:config.directHostIds,suspendNativePluginsGlobally:config.suspendNativePluginsGlobally,coordinateAutomations:config.coordinateAutomations,automationControllerPath:config.automationControllerPath,automationHostId:config.automationHostId,
      hosts,protectedProviders:PROTECTED_PROVIDERS,ownedDisabledPlugins:[...owned],ambiguousPluginChanges:[...pending],stoppedThreadIds:[...stopped],stopHistory:[...stopHistory],events:journal.snapshot(),changes:changeLog.snapshot(),limitations:LIMITATIONS,pool,automations:{status:automationStatus,error:automationError,held:automationBinding!==null||bindingCorrupt,needsReconcile:automationDesired===null,busy:automationBusy||automationTask!==null,lastAttemptAt:lastAutomationAttempt,lastSuccessAt:lastAutomationSuccess,retryAt:automationRetryAt}};
  }
  async function saveConfig(next:Configuration,by:Author,changes:readonly Weakening[]) {
    await bb.storage.kv.set(CONFIG,next);
    const previous=config;config=next;automationPolicyVersion++;resetAutomationRetry();automationError=null;
    for(const id of previous.hostIds)if(!next.hostIds.includes(id)){
      dispatchWaiting.delete(id);
      dispatchReasons.delete(id);
    }
    advancePolicy();
    if(previous.manualBlock!==next.manualBlock)event({kind:next.manualBlock?'manual_block_on':'manual_block_off',reason:'manual_block'});
    for(const hostId of new Set([...previous.manualBlockHostIds,...next.manualBlockHostIds])) {
      if(previous.manualBlockHostIds.includes(hostId)!==next.manualBlockHostIds.includes(hostId))
        event({kind:next.manualBlockHostIds.includes(hostId)?'manual_block_on':'manual_block_off',hostId,reason:'manual_block'});
    }
    await record(by,changes);
  }
  async function saveOwned() {await bb.storage.kv.set(JOURNAL,[...owned]);}
  async function savePending() {await bb.storage.kv.set(PENDING,[...pending]);}
  async function suspendNativePlugins(onlyOwned=false):Promise<Error[]> {
    const failures:Error[]=[];
    const {plugins}=await bb.sdk.plugins.list();
    for(const id of NATIVE_PLUGINS) {
      if(onlyOwned&&!owned.has(id)) continue;
      const entry=plugins.find(p=>p.id===id);
      if(!entry?.enabled) continue;
      try {
        pending.add(id);
        advancePolicy();
        await savePending();
        await bb.sdk.plugins.disable({pluginId:id});
        owned.add(id);
        advancePolicy();
        await saveOwned();
        pending.delete(id);
        advancePolicy();
        await savePending();
        nativeProblem=null;event({kind:'native_paused',pluginId:id});
      } catch(error) {if(nativeProblem!==`pause:${id}`){nativeProblem=`pause:${id}`;event({kind:'native_pause_failed',pluginId:id,reason:'operation_failed'});}failures.push(new Error(`${id}: ${String(error)}`));}
    }
    return failures;
  }
  async function assertNativeRecovery(automatic:boolean) {
    if(config.manualBlock) throw new Error("Release the manual block before restoring native plugins.");
    if((automatic&&config.hostIds.length===0)||(await Promise.all(config.hostIds.map(hostId=>networkState(hostId)))).some(state=>state!=='connected')) throw new Error('Selected machines must be connected before restoring native plugins.');
  }
  async function restoreOwned(by:Author,automatic=false) {
    await assertNativeRecovery(automatic);
    const {plugins}=await bb.sdk.plugins.list();
    for(const id of [...owned]) {
      const entry=plugins.find(p=>p.id===id);
      if(!entry) continue; // keep the claim visible if the plugin is missing
      await assertNativeRecovery(automatic);
      if(!entry.enabled) await bb.sdk.plugins.enable({pluginId:id});
      try {await assertNativeRecovery(automatic);}
      catch(error) {
        // Enable can take long enough for VPN to disappear. Retain ownership
        // and restore the paused state; this is not a packet-level guarantee.
        await bb.sdk.plugins.disable({pluginId:id});
        throw error;
      }
      const next=new Set(owned);next.delete(id);
      await bb.storage.kv.set(JOURNAL,[...next]);
      owned=next;
      nativeProblem=null;event({kind:'native_restored',pluginId:id as 'provider-codex'|'provider-claude-code'});
      advancePolicy();
      await record(by,[{kind:'native_restored',pluginId:id}]);
    }
  }
  async function turnIdentity(threadId:string){
    try{
      // In-turn user messages and child notifications are also requests. Read
      // each boundary independently so those messages cannot hide the turn start.
      const [requests,turns,completions]=await Promise.all([
        bb.sdk.threads.events.list({threadId,order:'desc',limit:'1',types:['client/turn/requested']}),
        bb.sdk.threads.events.list({threadId,order:'desc',limit:'1',types:['turn/started']}),
        bb.sdk.threads.events.list({threadId,order:'desc',limit:'1',types:['turn/completed']}),
      ]);
      const request=requests.find(row=>row.type==='client/turn/requested');
      const turn=turns.find(row=>row.type==='turn/started');
      const completed=completions.find(row=>row.type==='turn/completed');
      if(request?.type!=='client/turn/requested'||turn?.scope.kind!=='turn')return null;
      const target=request.data.target;
      const inTurn=request.seq>turn.seq&&(target?.kind==='auto'||target?.kind==='steer')&&target.expectedTurnId===turn.scope.turnId;
      return {requestId:request.data.requestId,turnId:turn.scope.turnId,startedSeq:turn.seq,startedAt:turn.createdAt,requestSeq:request.seq,requestAt:request.createdAt,inTurn,completed};
    }catch{return null;}
  }
  /** Effective basis for running-work actions; admission always reads live state instead. */
  const verdictsNow=()=>{const now=Date.now();return new Map(config.hostIds.map(id=>[id,observations.verdict(id,now)] as const));};
  // A direct machine has no VPN to lose: unobservability never stops its threads.
  const stopsThreads=(hostId:string,verdict:Verdict|undefined)=>config.mode==='enforce'&&!directHost(hostId)&&actsOnRunningWork(verdict);
  async function stopProtected(verdicts:Map<string,Verdict>):Promise<Error[]> {
    const failures:Error[]=[];
    let runningThreads:Awaited<ReturnType<typeof bb.sdk.threads.listRunning>>;
    try {runningThreads=await bb.sdk.threads.listRunning();}
    catch(error) {return [new Error(`threads.listRunning: ${String(error)}`)];}
    for(const running of runningThreads) {
      if(!running.hostId || !config.hostIds.includes(running.hostId) || (!manuallyBlocked(running.hostId) && !stopsThreads(running.hostId,verdicts.get(running.hostId)))) continue;
      try {
        const thread=await bb.sdk.threads.get({threadId:running.id});
        if(!protectedProvider(thread.providerId)) continue;
        const calledAt=Date.now();
        await bb.sdk.threads.stop({threadId:running.id});
        const stoppedAt=Date.now();
        // Only durable intent is recorded in the enforcement lane. Optional
        // event/ownership inspection happens later in the recovery workers.
        const write=resumeClaimTail.then(async()=>{
          const unresolved=new Set(autoRecovery.snapshot().filter(value=>value.state==='pending'||value.state==='uncertain').map(value=>JSON.stringify([value.threadId,value.at])));
          const previous=stopProofs.filter(value=>value.threadId!==running.id);
          const retained=previous.filter(value=>unresolved.has(JSON.stringify([value.threadId,value.at])));
          const recent=previous.filter(value=>!unresolved.has(JSON.stringify([value.threadId,value.at]))).slice(-99);
          const next=[...recent,...retained,{threadId:running.id,at:stoppedAt,calledAt,providerId:thread.providerId,environmentId:thread.environmentId}];
          await bb.storage.kv.set('thread-stop-proofs-v1',next);stopProofs=next;
        });
        resumeClaimTail=write.then(()=>undefined,()=>undefined);await write;
        stopped.add(running.id);
        if(stopped.size>100) stopped=new Set([...stopped].slice(-100));
        await bb.storage.kv.set(STOPPED,[...stopped]);
        const verdict=verdicts.get(running.hostId);
        const reason=manuallyBlocked(running.hostId)?'manual_block':verdict?.kind==='blocked'||verdict?.kind==='expired'?verdict.reason:'invalid_evidence';
        const parsedReason=stopReasonSchema.safeParse(reason);
        const stopRecord=stopObservationSchema.safeParse({threadId:running.id,hostId:running.hostId,at:stoppedAt,reason:parsedReason.success?parsedReason.data:'invalid_evidence'});
        if(stopRecord.success){stopHistory=[...stopHistory,stopRecord.data].slice(-100);await bb.storage.kv.set(STOP_HISTORY,stopHistory);await autoRecovery.remember(running.id,stopRecord.data.at,running.hostId);}else bb.log.warn('VPN Guard stop observation rejected');
        event({kind:'thread_stopped',hostId:running.hostId,threadId:running.id,reason:parsedReason.success?parsedReason.data:'invalid_evidence'});
      } catch(error) {failures.push(new Error(`thread ${running.id}: ${String(error)}`));}
    }
    return failures;
  }
  async function controller(action:AutomationAction,binding:{hostId:string;executable:string},reviewed=false,restoreRevision:string|null=null,schedulesOnly=false) {
    assertAutomationCurrent();
    if(bindingCorrupt)throw Error('Automation ownership journal is malformed; manual review required');
    const yields=automationYields(action);
    // A needed hold or a waiting pause goes first; the interrupted work starts over after it.
    if(yields&&(holdNeeded||pausesWaiting>0))throw new AutomationPolicyChanged();
    let stage:'host_rpc'|'response_validation'='host_rpc';
    const cancel=new AbortController();
    yieldingCall=yields?cancel:null;
    let reply:z.infer<typeof automationReplySchema>;
    try {
      const value=await withSignals([lifetime.signal,cancel.signal],signal=>host.call('automation',{action,instanceId,executable:binding.executable,reviewed,restoreRevision,schedulesOnly},{hostId:binding.hostId,timeoutMs:automationCallLimitMs(action),signal}));
      assertAutomationCurrent();
      stage='response_validation';
      reply=automationReplySchema.parse(value);
    } catch(error) {
      assertAutomationCurrent();
      if(cancel.signal.aborted)throw new AutomationPolicyChanged();
      if(invalidRpcOutput(error))stage='response_validation';
      const failure=stage==='response_validation'?'invalid_response':errorCategory(error);
      // Two sources must agree that the machine is off: a lost call alone can also be a break in the connection.
      const category=failure==='host_unavailable'&&offlineMachines.has(binding.hostId)?'host_offline':failure;
      const details=`action=${action} category=${category}`;
      logFailure(`${binding.hostId}|${binding.executable}|${stage} ${details}`,`VPN Guard controller_unavailable stage=${stage} ${details}`,category==='host_offline'?null:details);
      throw new ControllerFailure(category==='timeout'?`Automation controller timed out. (action=${action})`:'Automation controller unavailable.',false);
    } finally {yieldingCall=null;}
    if(reply.schema==='bb-vpn-guard/automation-refusal/1') {
      const announce=logFailure(`${binding.hostId}|${binding.executable}|refused ${action} ${reply.code}`,
        `VPN Guard controller_refused action=${action} code=${reply.code}`,`action=${action} category=refused.${reply.code}`);
      throw new ControllerFailure(`Automation controller refused the action. (action=${action}, code=${reply.code})`,announce);
    }
    automationStatus=reply;automationNotice=null;controllerAnswered=true;
    return reply;
  }
  async function resumeAutomations(binding:{hostId:string;executable:string},by:Author,automatic:boolean,inspected:AutomationStatus|null=null) {
    // Resume needs a live revision, which release responses do not carry. A status
    // read just before in the same attempt has it; the controller checks the
    // revision again under its lock.
    const report=inspected??await controller('status',binding);
    if(automatic&&(report.holds.length>0||report.legacyBlocked||!report.recoveryPending))return;
    if(!report.restoreRevision)throw Error('Automation recovery snapshot unavailable; retry required');
    if(manuallyBlocked(binding.hostId)||await networkState(binding.hostId)!=='connected')throw Error('Release protection blocks and verify VPN before resuming');
    const restored=await controller('resume',binding,true,report.restoreRevision,automatic);
    if(restored.errors.length||restored.blocked||restored.recoveryPending)throw Error('Automation recovery is incomplete; inspect controller status');
    event({kind:'automation_restored',hostId:binding.hostId});
    await record(by,[{kind:'automation_resumed',hostId:binding.hostId}]);
  }
  function directSchedulerHost(snapshot:Awaited<ReturnType<typeof status>>) {
    return snapshot.hosts.find(h=>h.id===snapshot.serverHostId&&h.selected&&h.networkMode==='direct');
  }
  function controllerHostOf(snapshot:Awaited<ReturnType<typeof status>>) {
    return snapshot.hosts.find(h=>h.id===(snapshot.automationHostId??snapshot.serverHostId));
  }
  function needsHold(snapshot:Awaited<ReturnType<typeof status>>) {
    const controllerHost=controllerHostOf(snapshot);
    // A server-wide scheduler hold belongs to an explicitly direct scheduler,
    // even when a different machine runs the controller. Per-host dispatch and
    // native protection still use the execution host's own network verdict.
    const policyHost=directSchedulerHost(snapshot)??controllerHost;
    // One failed read never places a hold; resume still needs a connected controller.
    const manual=!!policyHost?.selected&&manuallyBlocked(policyHost.id)
      ||!!controllerHost?.selected&&manuallyBlocked(controllerHost.id);
    return config.coordinateAutomations&&(manual||!!policyHost?.selected&&config.mode==='enforce'
      &&actsOnRunningWork(observations.verdict(policyHost.id,Date.now())));
  }
  /** Tracks whether protection needs the hold. A new goal starts at once and without the old failure. */
  function followHold(snapshot:Awaited<ReturnType<typeof status>>) {
    const needed=needsHold(snapshot);
    if(needed!==holdNeeded) {
      holdNeeded=needed;resetAutomationRetry();automationError=null;
      // A needed hold does not wait for a long read, release or recovery.
      if(needed)yieldingCall?.abort();
    }
    return needed;
  }
  async function coordinate(snapshot:Awaited<ReturnType<typeof status>>) {
    assertAutomationCurrent();
    if(bindingCorrupt)throw Error('Automation ownership journal is malformed; manual review required');
    const controllerHostId=snapshot.automationHostId??snapshot.serverHostId;
    const controllerHost=controllerHostOf(snapshot);
    const wants=followHold(snapshot);
    let inspected:AutomationStatus|null=null;
    let rest:number|null=null;
    try {
      if(wants) {
        if(!controllerHostId||!config.automationControllerPath)throw Error('Automation controller host and executable must be configured');
        const binding={hostId:controllerHostId,executable:config.automationControllerPath};
        if(automationBinding&&(automationBinding.hostId!==binding.hostId||automationBinding.executable!==binding.executable))throw Error('Release the previous controller hold before changing its binding');
        const newlyHeld=automationBinding===null;
        if(!automationBinding){await bb.storage.kv.set('automation-hold-binding-v1',binding);automationBinding=binding;}
        // Hold is idempotent and retries failed or newly enabled schedules.
        const report=await controller('hold',binding);
        if(!report.holds.some(h=>h.owner===`vpn-guard:${instanceId}`))throw Error('Automation controller did not confirm the protection hold');
        if(report.errors.length)throw Error('Automation pause is incomplete; inspect controller status');
        if(newlyHeld)event({kind:'automation_hold',hostId:binding.hostId});
        if(report.activeRuns.length)automationNotice='Active automation runs may continue or are unverified';
      } else if(automationBinding) {
        const report=await controller('release',automationBinding);
        if(report.holds.some(h=>h.owner===`vpn-guard:${instanceId}`))throw Error('Automation protection hold was not released; retry required');
        const releasedHost=automationBinding.hostId;
        await bb.storage.kv.set('automation-hold-binding-v1',null);automationBinding=null;
        await record(GUARD,[{kind:'automation_released',hostId:releasedHost}]);
        assertAutomationCurrent();event({kind:'automation_release',hostId:releasedHost});
        if(report.errors.length)automationNotice='Automation recovery is incomplete; inspect controller status';
      } else if(config.coordinateAutomations&&controllerHostId&&config.automationControllerPath) {
        const startedAt=Date.now();
        inspected=await controller('status',{hostId:controllerHostId,executable:config.automationControllerPath});
        const idle=automationIdleDelay(Date.now()-startedAt);
        // A quick check keeps the usual cycle, and a pending recovery is looked at again in the next one.
        if(idle>RECONCILE_INTERVAL_MS&&!inspected.recoveryPending)rest=idle;
      }
      if(!wants&&!automationBinding&&config.coordinateAutomations&&controllerHost?.selected&&!manuallyBlocked(controllerHost.id)&&(controllerHost.networkMode==='direct'?controllerHost.available:controllerHost.vpn==='connected')&&config.automationControllerPath&&automationStatus?.recoveryPending) {
        await resumeAutomations({hostId:controllerHost.id,executable:config.automationControllerPath},GUARD,true,inspected);
      }
      assertAutomationCurrent();automationDesired=wants;lastCoordinatedVersion=automationPolicyVersion;automationError=automationNotice;
      automationNextStatusAt=rest===null?null:Date.now()+rest;
    } catch(error){automationDesired=null;throw error;}
  }
  async function reconcile() {
    flushDispatchMetrics();
    const snapshot=await status();
    // Live readings: native recovery and dispatch rechecks still require a current connected read.
    const states=new Map(snapshot.hosts.filter(h=>h.selected).map(h=>[h.id,h.networkMode==='direct'?(h.available?'connected':'unknown'):h.vpn??'unknown'] as const));
    const verdicts=verdictsNow();
    const failures:Error[]=[];
    for(const observation of snapshot.hosts.filter(h=>h.selected&&h.networkMode!=='direct')) {
      // Unobservability becomes an event only when its grace period expires.
      const verdict=verdicts.get(observation.id);
      // A probe failure under confirmation is not yet an event: short flaps stay out of the journal.
      if(!verdict||verdict.kind==='pending'||verdict.kind==='confirming')continue;
      const state=verdict.kind==='connected'?'connected':verdict.kind==='blocked'?verdict.state:'unknown';
      const reason=verdict.kind==='connected'?undefined:verdict.reason;
      const key=`${state}:${reason??'ok'}`;
      if(observedVpn.get(observation.id)!==key){automationPolicyVersion++;resetAutomationRetry();observedVpn.set(observation.id,key);event({kind:state==='connected'?'vpn_connected':'vpn_blocked',hostId:observation.id,reason});}
    }
    for(const id of observedVpn.keys())if(!config.hostIds.includes(id)||directHost(id))observedVpn.delete(id);
    followHold(snapshot);
    const vpnUnavailable=verdicts.size===0||[...verdicts.values()].some(actsOnRunningWork);
    const blocking=config.manualBlock||(config.mode==='enforce'&&vpnUnavailable);
    if(config.suspendNativePluginsGlobally&&blocking) {
      try {failures.push(...await suspendNativePlugins());}
      catch(error) {failures.push(new Error(`native suspension: ${String(error)}`));}
    } else if(owned.size>0&&(config.manualBlock||vpnUnavailable)) {
      // Disabling the option prevents new ownership, but cannot abandon an
      // interrupted recovery which may have enabled an owned plugin already.
      try {failures.push(...await suspendNativePlugins(true));}
      catch(error) {failures.push(new Error(`native suspension: ${String(error)}`));}
    }
    if(config.manualBlock || config.manualBlockHostIds.length>0 || [...verdicts].some(([id,verdict])=>stopsThreads(id,verdict))) {
      failures.push(...await stopProtected(verdicts));
    }
    if(!config.manualBlock&&states.size>0&&[...states.values()].every(state=>state==='connected')&&owned.size>0) {
      try {await restoreOwned(GUARD,true);}
      catch(error) {if(nativeProblem!=='restore'){nativeProblem='restore';event({kind:'native_restore_failed',reason:String(error).includes('connected')?'vpn_unavailable':'operation_failed'});}failures.push(new Error(`native recovery: ${String(error)}`));}
    }
    requestCoordination();
    const readyForRecheck=[...dispatchWaiting].filter(id=>states.get(id)==='connected'&&!manuallyBlocked(id));
    if(recheckDirty || readyForRecheck.length || [...states].some(([id,state])=>previousStates.get(id)!==state) || previousStates.size!==states.size) {
      try {
        // A queue retry runs the same dispatch hook and can mark the host waiting again.
        for(const id of readyForRecheck)dispatchWaiting.delete(id);
        await bb.experimental_hooks.recheck('message.dispatch');
        previousStates=states;
        recheckDirty=false;
      } catch(error) {
        for(const id of readyForRecheck)dispatchWaiting.add(id);
        failures.push(new Error(`dispatch recheck: ${String(error)}`));
      }
    }
    if(failures.length) throw new AggregateError(failures,`VPN Guard reconcile failed: ${failures.map(error=>error.message).join('; ')}`);
  }
  async function update(next:Configuration,by:Author) {
    if(next.directHostIds.length&&next.suspendNativePluginsGlobally)throw Error('Direct hosts require host-scoped protection; global native suspension would block unrelated machines.');
    if(next.manualBlockHostIds.some(id=>!next.hostIds.includes(id)))throw Error('Release the machine manual block before removing its protection.');
    if(next.directHostIds.some(id=>!next.hostIds.includes(id)))throw Error('Direct host must be selected.');
    if((next.mode==='enforce' || next.manualBlock) && next.hostIds.length===0) throw new Error('Select at least one machine before enforcement.');
    const changes=weakenings(config,next);
    assertMayWeaken(by,changes);
    await saveConfig(next,by,changes);
    await reconcile();
    return status();
  }
  async function setHosts(hostIds:string[],by:Author) {
    const unique=[...new Set(hostIds)];
    if(config.coordinateAutomations&&config.automationHostId&&!unique.includes(config.automationHostId))throw Error('Disconnect the automation controller before removing its host');
    if(unique.some(id=>!config.hostIds.includes(id))) {
      const available=new Set((await bb.sdk.hosts.list()).map(h=>h.id));
      if(unique.some(id=>!available.has(id) && !config.hostIds.includes(id))) throw new Error('A newly selected machine is not enrolled.');
    }
    return update({...config,hostIds:unique,directHostIds:config.directHostIds.filter(id=>unique.includes(id))},by);
  }
  async function setHostManualBlock(hostId:string,blocked:boolean,by:Author) {
    if(blocked&&!config.hostIds.includes(hostId))throw Error('Select the machine before blocking it.');
    const ids=new Set(config.manualBlockHostIds);
    if(blocked)ids.add(hostId);else ids.delete(hostId);
    return update({...config,manualBlockHostIds:[...ids]},by);
  }
  async function setAutomationHost(hostId:string|null,by:Author) {
    if(hostId===config.automationHostId)return status();
    if(automationBinding||automationBusy||automationTask)throw Error('Release the controller hold and wait until it is not busy before changing its host');
    const resolved=hostId??(await bb.sdk.system.config()).primaryHostId;
    const enrolled=await bb.sdk.hosts.list();
    if(!resolved||!config.hostIds.includes(resolved)||!enrolled.some(h=>h.id===resolved))throw Error('Automation host must be selected and enrolled');
    const next={...config,automationHostId:hostId};
    assertMayWeaken(by,weakenings(config,next));
    automationStatus=null;automationError=null;
    return update(next,by);
  }
  async function setDirectHosts(hostIds:string[],by:Author) {
    const unique=[...new Set(hostIds)];
    const enrolled=new Set((await bb.sdk.hosts.list()).map(h=>h.id));
    if(unique.some(id=>!config.hostIds.includes(id)||!enrolled.has(id)))throw Error('Direct host must be selected and enrolled.');
    return update({...config,directHostIds:unique},by);
  }
  async function restoreAll(by:Author) {
    assertMayWeaken(by,[...owned].map(pluginId=>({kind:'native_restored' as const,pluginId})));
    await restoreOwned(by);
    await bb.experimental_hooks.recheck('message.dispatch');
    recheckDirty=false;
    return status();
  }
  async function acknowledgeAmbiguous(pluginId:string,reviewed:boolean,by:Author) {
    if(!reviewed) throw new Error('Review the plugin state before acknowledging this journal entry.');
    if(!pending.has(pluginId)) throw new Error('No ambiguous entry for this plugin.');
    const released:Weakening[]=[{kind:'ambiguous_acknowledged',pluginId}];
    assertMayWeaken(by,released);
    const next=new Set(pending);next.delete(pluginId);
    await bb.storage.kv.set(PENDING,[...next]);
    pending=next;
    advancePolicy();
    await record(by,released);
    await bb.experimental_hooks.recheck('message.dispatch');
    recheckDirty=false;
    return status();
  }
  function nativePluginFor(providerId:string) {
    return providerId==='codex'?'provider-codex':providerId==='claude'||providerId==='claude-code'?'provider-claude-code':'';
  }
  bb.experimental_hooks.on('message.dispatch',async context=>{
    flushDispatchMetrics();
    hookCalls++;
    const provider=context.requestedExecution.providerId;
    if(!protectedProvider(provider))return {action:'proceed'};
    protectedHookCalls++;
    const hostId=context.host?.id;
    const {decision,generation}=await freshAdmission(hostId,provider,'dispatch');
    if(generation!==policyVersion){
      if(hostId&&config.hostIds.includes(hostId))dispatchWaiting.add(hostId);
      return {action:'wait',reason:'VPN Guard: policy changed during dispatch'};
    }
    if(hostId&&config.hostIds.includes(hostId)&&decision.reason!=='cancelled') {
      const previous=dispatchReasons.get(hostId);
      dispatchReasons.set(hostId,decision.reason);
      if(previous!==decision.reason&&(previous!==undefined||!decision.allowed))
        bb.log.info(`VPN Guard dispatch action=${decision.allowed?'proceed':'wait'} reason=${decision.reason}`);
      if(!decision.allowed&&decision.reason!=='manual_block'&&decision.reason!=='restore_required'){
        dispatchWaiting.add(hostId);
        if(directHost(hostId)&&config.mode==='enforce'&&(decision.reason==='host_unavailable'||decision.reason==='timeout'))
          scheduleDirectRetry(hostId,generation);
      } else if(decision.reason==='direct')clearDirectRetry(hostId);
    }
    if(decision.allowed)return {action:'proceed'};
    if(decision.reason==='restore_required')return {action:'wait',reason:'VPN Guard: native plugin change awaits review or restore'};
    if(decision.reason==='manual_block')return {action:'wait',reason:'VPN Guard: manual block on selected host'};
    return {action:'wait',reason:`VPN Guard: ${decision.reason} on selected host`};
  });
  type NetworkVerdict={allowed:boolean;reason:'manual_block'|'vpn_unavailable'|'outside_scope'|'observe'|'connected'|'restore_required'|'direct';
    /** Set only for a direct machine: the check got no answer, or the machine is not connected. */
    unconfirmed?:z.infer<typeof directUnconfirmed>};
  async function networkVerdict(hostId:string,provider:string,versioned:boolean,signal?:AbortSignal,callerReadsMachine=false):Promise<NetworkVerdict> {
    const started=performance.now(),deadline=started+3500;
    const decision=(allowed:boolean,reason:NetworkVerdict['reason']):NetworkVerdict=>({allowed,reason});
    const noteLate=(late:boolean,step:LateStep)=>{
      if(disposed)return;
      if(!late){lateChecks.answered(hostId);return;}
      const read=step==='read_state'?machineRead.facts(hostId):null;
      lateChecks.late(hostId,{handler:'networkDecision',step,beforeEntryMs:null,elapsedMs:Math.round(performance.now()-started),readMs:read?.readMs??null,reads:read?.reads??null});
    };
    while(true) {
      const version=policyVersion;
      if(owned.has(nativePluginFor(provider)) || pending.has(nativePluginFor(provider))) return decision(false,'restore_required');
      if(!config.hostIds.includes(hostId)) return decision(true,'outside_scope');
      if(manuallyBlocked(hostId)) return decision(false,'manual_block');
      if(directHost(hostId)) {
        if(!versioned)return decision(false,'vpn_unavailable');
        // The caller's own read comes later and asks for the same: this machine, connected and active.
        if(callerReadsMachine)return decision(true,'direct');
        const metrics=catalogMetrics();
        if(!signal?.aborted&&performance.now()<deadline){
          const ready=await directState(hostId,deadline,metrics,signal);
          // The next turn reads blocks and scope first, so a late check never hides them.
          if(version!==policyVersion)continue;
          if(ready==='connected'){noteLate(false,'hosts_list');return decision(true,'direct');}
        }
        const unconfirmed=metrics.pointProblem==='refused'?undefined:metrics.pointProblem==='offline'?'host_unavailable':
          metrics.pointProblem==='failed'?'check_failed':'timeout';
        const now=performance.now();
        // The caller left while there was still time. That says nothing about the machine, so it neither
        // counts as a late check nor ends a series of them.
        const canceled=unconfirmed==='timeout'&&signal?.aborted===true&&now<deadline;
        if(!canceled)noteLate(unconfirmed==='timeout','hosts_list');
        if(!disposed)try{bb.log.debug(`VPN Guard direct check ${JSON.stringify({provider,reason:canceled?'canceled':unconfirmed??'refused',
          elapsedMs:roundMs(now-started),deadlineOverrunMs:roundMs(now-deadline),errorCode:metrics.pointErrorCode})}`);}catch{/* Diagnostics cannot change admission. */}
        return {...decision(false,'vpn_unavailable'),...(unconfirmed?{unconfirmed}:{})};
      }
      if(config.mode==='observe') return decision(true,'observe');
      {
        try {
          const pool=await poolPolicy();
          if(provider!=='opencode-go'&&!pool.vpnOnlyProviders.includes(provider))return decision(false,'vpn_unavailable');
        }catch{return decision(false,'vpn_unavailable');}
      }
      let available=false,listed=false,silent=false;
      try {available=(await listHosts(version)).some(h=>h.id===hostId);listed=true;} catch {}
      const state=available?await networkState(hostId,category=>{silent=category==='timeout';}):'unknown';
      if(version!==policyVersion) continue;
      // The caller may have left before the machine answered. For it the check was late.
      if(listed)noteLate(silent||available&&signal?.aborted===true,'read_state');
      return state==='connected'?decision(true,'connected'):decision(false,'vpn_unavailable');
    }
  }
  /** V1 has no `direct`. It never gets that far with one, so this only narrows the type. */
  const legacyV1=({allowed,reason}:NetworkVerdict)=>reason==='direct'?{allowed:false,reason:'vpn_unavailable' as const}:{allowed,reason};
  async function networkDecisionV5({hostId,provider}:z.infer<typeof rpcContract.networkDecisionV5.input>,context:AdmissionContext):Promise<z.infer<typeof rpcContract.networkDecisionV5.output>> {
    const {allowed,reason,unconfirmed}=await networkVerdict(hostId,provider,true,context?.experimental_signal);
    return rpcContract.networkDecisionV5.output.parse({schema:'bb-vpn-guard/network-decision/5',hostId,allowed,temporary:unconfirmed!==undefined,reason:unconfirmed??reason});
  }
  async function networkDecisionV6({hostId,provider}:z.infer<typeof rpcContract.networkDecisionV6.input>,context:AdmissionContext):Promise<z.infer<typeof rpcContract.networkDecisionV6.output>> {
    const started=performance.now(),author=rpcAuthor(context);
    // Nobody else has promised to read the machine, so for them Guard does.
    const pooler=author.kind==='plugin'&&author.pluginId==='account-pool-balanced';
    const {allowed,reason,unconfirmed}=await networkVerdict(hostId,provider,true,context?.experimental_signal,pooler);
    return rpcContract.networkDecisionV6.output.parse({schema:'bb-vpn-guard/network-decision/6',hostId,allowed,temporary:unconfirmed!==undefined,reason:unconfirmed??reason,elapsedMs:roundMs(performance.now()-started)});
  }
  type AdmissionContext=ExperimentalPluginRpcHandlerContext&{readonly experimental_signal?:AbortSignal};
  /** An older BB passes no context. */
  type CallerContext=ExperimentalPluginRpcHandlerContext|undefined;
  async function networkDecisionV3(
    {hostId,provider,checkId}:z.infer<typeof rpcContract.networkDecisionV3.input>,
    context:AdmissionContext,
  ):Promise<z.infer<typeof rpcContract.networkDecisionV3.output>> {
    // Current BB supplies the caller signal even though older SDK types omit it.
    const {decision}=await freshAdmission(hostId,provider,'native',context?.experimental_signal,false,undefined,checkId);
    return {schema:'bb-vpn-guard/network-decision/3',hostId,checkId,...decision};
  }
  async function networkDecisionV4(
    {hostId,provider,checkId}:z.infer<typeof rpcContract.networkDecisionV4.input>,
    context:AdmissionContext,
  ):Promise<z.infer<typeof rpcContract.networkDecisionV4.output>> {
    const {decision,hostConfirmed,timings}=await freshAdmission(hostId,provider,'native',context?.experimental_signal,true,undefined,checkId);
    return {schema:'bb-vpn-guard/network-decision/4',hostId,checkId,...decision,...(hostConfirmed?{hostConfirmed:true as const}:{}),timings};
  }
  async function networkDecisionV4Poll(
    {hostId,provider,checkId,deadlineAt}:z.infer<typeof rpcContract.networkDecisionV4Poll.input>,
    context:AdmissionContext,
  ):Promise<z.infer<typeof rpcContract.networkDecisionV4Poll.output>> {
    if(context.experimental_caller.kind!=='plugin'||context.experimental_caller.pluginId!=='account-pool-balanced')
      throw Error('Native poll admission is reserved for Account Pooler');
    const entered=performance.now();
    const remainingMs=Math.min(POLL_RPC_MAX_MS,Math.max(0,deadlineAt-Date.now()));
    const {decision,hostConfirmed,timings}=await freshAdmission(hostId,provider,'native',context.experimental_signal,true,entered+remainingMs,checkId);
    const queuedMs=POLL_RPC_MAX_MS-remainingMs;
    // Counted polls appear in the periodic summary instead of a line of their own.
    const line=disposed?null:pollLines.record({hostId,allowed:decision.allowed,reason:decision.reason,elapsedMs:timings.totalMs,queuedMs});
    if(line){
      const slow=queuedMs>=SLOW_ADMISSION_LOG_MS||timings.totalMs>=SLOW_ADMISSION_LOG_MS;
      const severity=decision.reason==='cancelled'?null:!decision.allowed?'warn':slow?'info':null;
      const completed=performance.now();
      let level:'debug'|'info'|'warn'='debug';
      if(severity&&completed-lastPollRpcLog[severity]>=POLL_RPC_LOG_INTERVAL_MS){
        lastPollRpcLog[severity]=completed;
        level=severity;
      }
      try{bb.log[level](`VPN Guard poll RPC ${JSON.stringify({checkId,remainingMs,budgetMs:remainingMs,reason:decision.reason,elapsedMs:timings.totalMs,...line})}`);}catch{}
    }
    return {schema:'bb-vpn-guard/network-decision/4',hostId,checkId,...decision,...(hostConfirmed?{hostConfirmed:true as const}:{}),timings};
  }
  const roundMs=(value:number)=>Math.round(Math.max(0,value)*10)/10;
  async function freshAdmission(hostId:string|undefined,provider:string,source:'dispatch'|'native',callerSignal?:AbortSignal,v4=false,pollDeadline?:number,checkId?:string) {
    const allow=(reason:z.infer<typeof admissionAllowed>)=>({allowed:true as const,temporary:false as const,reason});
    const deny=(reason:z.infer<typeof admissionHardDenial>)=>({allowed:false as const,temporary:false as const,reason});
    const temporary=(reason:z.infer<typeof admissionTemporaryDenial>)=>({allowed:false as const,temporary:true as const,reason});

    // V4 skips Pooler's enrollment read on confirmation. All V4 checks
    // can spend that headroom on the live catalog (500 ms left for RPC).
    const initiallyDirect=v4&&!!hostId&&directHost(hostId);
    const started=performance.now();
    const deadline=pollDeadline??started+(v4?4000:2500);
    const budgetMs=Math.max(0,deadline-started);
    const deadlineAbort=new AbortController();
    const {signal,release}=linkSignals(lifetime.signal,deadlineAbort.signal,callerSignal);
    const policyLinks:(()=>void)[]=[];
    /** The check ends with the policy it began under. */
    const underPolicy=()=>{const link=linkSignals(signal,policyEpoch.signal);policyLinks.push(link.release);return link.signal;};
    const expired=()=>deadlineAbort.signal.aborted||performance.now()>=deadline;
    const interrupted=()=>expired()?'timeout' as const:signal.aborted?'cancelled' as const:null;
    const assertActive=()=>{if(interrupted())throw new Error('Admission check ended');};
    const timer=setTimeout(()=>deadlineAbort.abort(new SharedReadTimeoutError()),budgetMs);
    // Compare the actual progress of this plugin's timers with the monotonic
    // clock. This is diagnostic only and never extends an admission.
    const tickMs=250;
    let lastTick=started,maxLag=0,lookupAttempted=false;
    const lagTimer=source==='native'?setInterval(()=>{
      const now=performance.now();
      maxLag=Math.max(maxLag,now-lastTick-tickMs);
      lastTick=now;
    },tickMs):undefined;
    let resolveAbort:()=>void=()=>{};
    const aborted=new Promise<ReturnType<typeof temporary>>(resolve=>{
      resolveAbort=()=>resolve(temporary(expired()?'timeout':'cancelled'));
      signal.addEventListener('abort',resolveAbort,{once:true});
    });

    // Per-iteration facts. They describe only the iteration whose result is returned.
    type Stage='pool_policy'|'hosts_list'|'read_state';
    type Stages={hostConfirmed:boolean;poolPolicyMs:number|null;hostsListMs:number|null;readStateRpcMs:number|null;readStateHostMs:number|null;catalog:ReturnType<typeof catalogMetrics>;readStateJoined:boolean;
      stage:Stage|null;stageStartedAt:number};
    const fresh=():Stages=>({hostConfirmed:false,poolPolicyMs:null,hostsListMs:null,readStateRpcMs:null,readStateHostMs:null,catalog:catalogMetrics(),readStateJoined:false,stage:null,stageStartedAt:0});
    const enter=(iteration:Stages,stage:Stage)=>{iteration.stage=stage;iteration.stageStartedAt=performance.now();return iteration.stageStartedAt;};
    const leave=(iteration:Stages)=>{
      const elapsed=performance.now()-iteration.stageStartedAt;
      // A late promise may resume before the expired timer gets a turn.
      if(!interrupted())iteration.stage=null;
      return elapsed;
    };
    /** How long the answer itself took, however long the check waited for another one before it. */
    const timed=async<T>(ask:()=>Promise<T>)=>{
      const from=performance.now(),value=await ask();
      return {value,ms:performance.now()-from};
    };
    let stages=fresh();
    let evaluatedVersion=policyVersion;
    async function check() {
      while(true) {
        const version=evaluatedVersion=policyVersion;
        const iteration=stages=fresh();
        const remaining=()=>Math.max(1,Math.ceil(deadline-performance.now()));
        const nativeId=nativePluginFor(provider);
        if(owned.has(nativeId)||pending.has(nativeId))return deny('restore_required');
        if(hostId&&config.hostIds.includes(hostId)&&manuallyBlocked(hostId))return deny('manual_block');
        assertActive();
        if(!hostId||!config.hostIds.includes(hostId))return allow('outside_scope');
        const direct=directHost(hostId);
        const iterationSignal=direct||(source==='native'&&provider==='agy')?underPolicy():signal;
        // Reject a direct check whose policy now requires VPN evidence.
        if(initiallyDirect&&!direct)return temporary('epoch_changed');
        if(config.mode==='observe'&&(source==='dispatch'||!direct))return allow('observe');
        let readAt=Date.now();
        const request={hostId,generation:version,signal:iterationSignal,deadline,metrics:iteration.catalog};
        const askMachine=()=>timed(()=>catalog.directConnected(request));
        let machine:ReturnType<typeof askMachine>|undefined;
        if(!direct&&source==='native') {
          enter(iteration,'pool_policy');
          const policy=poolPolicy(iterationSignal).catch(()=>null);
          // Neither question depends on the other, and each costs turns of BB's event loop. They are
          // asked together and judged in the usual order. The VPN is still read last, and only on a
          // machine that is there.
          if(v4&&provider==='agy') {
            machine=askMachine();
            // A refusal by the policy leaves this answer unread.
            void machine.catch(()=>{});
          }
          const pool=await policy;
          iteration.poolPolicyMs=leave(iteration);
          if(version!==policyVersion)continue;
          assertActive();
          if(!pool)return temporary('pool_policy_unavailable');
          if(!pool.vpnGuardEnabled||(provider!=='opencode-go'&&!pool.vpnOnlyProviders.includes(provider)))
            return deny('pool_policy_denied');
        }
        enter(iteration,'hosts_list');
        if(!machine)readAt=Date.now();
        const {value:connected,ms:hostsListMs}=await (machine??(direct||(v4&&provider==='agy')?askMachine():timed(()=>catalog.connected({
          ...request,
          canLookup:()=>{
            if(version!==policyVersion||interrupted())return false;
            if(lookupAttempted)return false;
            lookupAttempted=true;
            return true;
          },
        }))));
        leave(iteration);iteration.hostsListMs=hostsListMs;
        if(version!==policyVersion)continue;
        assertActive();
        const networkMode=direct?'direct':'vpn-required';
        if(!connected) {
          observations.record(hostId,networkMode,{kind:'unobservable',reason:'host_catalog_unavailable'},readAt,Date.now());
          return temporary(iteration.catalog.pointTimedOut?'timeout':'host_unavailable');
        }
        // This check's own catalog read found the host enrolled and connected.
        iteration.hostConfirmed=true;
        if(direct) {
          observations.record(hostId,networkMode,{kind:'evidence',state:'connected',reason:undefined},readAt,Date.now());
          return allow('direct');
        }
        let invalidOutput=false;
        enter(iteration,'read_state');
        const result=await readRemoteEvidence(()=>machineRead.run(hostId,{generation:version,signal:iterationSignal,timeoutMs:remaining(),
          onJoin:()=>{iteration.readStateJoined=true;}})
          .then(shared=>shared.value)
          .catch(error=>{
            invalidOutput=invalidRpcOutput(error);
            throw error;
          }),()=>{});
        iteration.readStateRpcMs=leave(iteration);
        iteration.readStateHostMs=result.hostExecutionMs;
        if(version!==policyVersion)continue;
        assertActive();
        if(result.rpc.category!=='cancelled')
          observations.record(hostId,networkMode,readingOf(result),observedFrom(result,readAt),Date.now());
        switch(result.rpc.category) {
          case 'timeout':return temporary('timeout');
          case 'cancelled':return temporary('cancelled');
          case 'host_unavailable':return temporary('host_unavailable');
          case 'rpc_error':return temporary(invalidOutput?'invalid_evidence':'host_rpc_failed');
        }
        if(trustedState(result)==='connected')return allow('connected');
        const evidence=result.evidence;
        if(!evidence||evidence.state!==result.state)return temporary('invalid_evidence');
        const reason=evidence.reason;
        if(reason==='no_route'||reason==='no_core'||reason==='probe_failed') {
          if(evidence.state!=='disconnected'||evidence.assurance!=='unverified')return temporary('invalid_evidence');
          const now=Date.now();
          if(!fileEvidenceIsFresh(evidence.updatedAt,now))return temporary('file_stale_or_schema');
          if(reason==='probe_failed') {
            if(evidence.failedProbeAt===undefined||evidence.updatedAt===null||evidence.failedProbeAt>evidence.updatedAt)
              return temporary('probe_unverified');
            if(!probeEvidenceIsFresh(evidence.failedProbeAt,now))return temporary('probe_stale');
          }
          return deny(reason);
        }
        const parsed=admissionTemporaryDenial.safeParse(reason);
        return temporary(parsed.success&&stopReasonSchema.safeParse(reason).success?parsed.data:'invalid_evidence');
      }
    }

    const settle=(decision:ReturnType<typeof allow>|ReturnType<typeof deny>|ReturnType<typeof temporary>,completed:boolean)=>{
      // Copy primitives now: a late reply may still update the abandoned iteration.
      // An interrupted check keeps the stages it measured and the one it was waiting on,
      // but never claims a host confirmation.
      const now=performance.now();
      const facts={...stages,catalog:{...stages.catalog}};
      const waiting=completed?null:facts.stage;
      const timings=admissionTimingsSchema.parse({
        totalMs:roundMs(now-started),
        poolPolicyMs:facts.poolPolicyMs===null?null:roundMs(facts.poolPolicyMs),
        hostsListMs:facts.hostsListMs===null?null:roundMs(facts.hostsListMs),
        readStateRpcMs:facts.readStateRpcMs===null?null:roundMs(facts.readStateRpcMs),
        readStateHostMs:facts.readStateHostMs===null?null:roundMs(facts.readStateHostMs),
        hostsListJoined:facts.catalog.hostsListJoined,readStateJoined:facts.readStateJoined,
        ...(completed?{}:{stageAtTimeout:waiting,stageElapsedMs:waiting===null?null:roundMs(now-facts.stageStartedAt)}),
      });
      const handler=source==='dispatch'?'message.dispatch':pollDeadline!==undefined?'networkDecisionV4Poll':v4?'networkDecisionV4':'networkDecisionV3';
      if(hostId&&!disposed) {
        if(decision.reason==='timeout') {
          const step=waiting??(facts.readStateRpcMs!==null?'read_state':facts.hostsListMs!==null?'hosts_list':facts.poolPolicyMs!==null?'pool_policy':'entry');
          const read=step==='read_state'?machineRead.facts(hostId):null;
          lateChecks.late(hostId,{handler,...(checkId?{checkId}:{}),step,
            beforeEntryMs:pollDeadline===undefined?null:Math.round(Math.max(0,POLL_RPC_MAX_MS-budgetMs)),
            elapsedMs:Math.round(now-started),readMs:read?.readMs??null,reads:read?.reads??null});
        }else if(decision.reason!=='cancelled'&&decision.reason!=='epoch_changed')lateChecks.answered(hostId);
      }
      if(timings.totalMs>=SLOW_ADMISSION_LOG_MS&&!disposed){
        // Keep the strict V4 response compatible. Only the local debug log
        // receives scheduling counters and a role, never machine identifiers.
        const {catalogSource,lookupAfterMs,lookupJoined}=facts.catalog;
        const targetRole=hostId&&hostId===config.automationHostId?'controller':
          hostId&&directHost(hostId)?'direct':'other';
        const diagnostic={handler,targetRole,budgetMs,deadlineOverrunMs:roundMs(now-deadline),
          ...(lagTimer===undefined?{}:{maxTimerLagMs:roundMs(Math.max(maxLag,now-lastTick-tickMs))}),catalogSource,
          lookupAfterMs:lookupAfterMs===null?null:roundMs(lookupAfterMs),lookupJoined};
        try{bb.log.debug(`VPN Guard admission timing ${JSON.stringify({source,allowed:decision.allowed,reason:decision.reason,...timings,...diagnostic})}`);}catch{}
      }
      return {decision,hostConfirmed:completed&&facts.hostConfirmed,timings,generation:evaluatedVersion};
    };
    try {
      while(true) {
        const result=await Promise.race([aborted,check()]);
        if(!result.allowed&&!result.temporary&&evaluatedVersion===policyVersion)return settle(result,true);
        const reason=interrupted();
        if(reason)return settle(temporary(reason),false);
        if(evaluatedVersion===policyVersion)return settle(result,true);
      }
    } catch(error) {
      return settle(temporary(interrupted()??(errorCategory(error)==='cancelled'?'cancelled':'invalid_evidence')),false);
    } finally {
      clearTimeout(timer);
      clearInterval(lagTimer);
      signal.removeEventListener('abort',resolveAbort);
      for(const end of [release,...policyLinks])end();
    }
  }
  const resumeClaimSchema=z.array(z.object({threadId:z.string().min(1).max(160),stoppedAt:z.number().int().nonnegative()}));
  const savedResumeClaims=resumeClaimSchema.safeParse((await bb.storage.kv.get('thread-resume-claims-v1'))??[]);
  let resumeClaims=savedResumeClaims.success?savedResumeClaims.data:null;
  const resumeFlights=new Set<string>();
  let resumeClaimTail:Promise<void>=Promise.resolve();
  const savedProofs=z.array(z.object({threadId:z.string().min(1).max(160),at:z.number().int().nonnegative().max(8640000000000000),calledAt:z.number().int().nonnegative().max(8640000000000000),providerId:z.string().min(1).max(160),environmentId:z.string().min(1).max(160).nullable(),requestId:z.string().min(1).max(160).optional(),turnId:z.string().min(1).max(160).optional(),updatedAt:z.number().int().nonnegative().max(8640000000000000).optional()}).strict()).safeParse((await bb.storage.kv.get('thread-stop-proofs-v1'))??[]);
  let stopProofs=savedProofs.success?savedProofs.data:[];
  async function confirmStopProof(threadId:string,at:number){
    const attempt=stopProofs.find(value=>value.threadId===threadId&&value.at===at);
    if(!attempt)throw Error('The stopped turn cannot be verified. Open the thread to continue.');
    if(attempt.requestId&&attempt.turnId&&attempt.updatedAt!==undefined)return attempt;
    const identity=await turnIdentity(threadId);
    const settled=await bb.sdk.threads.get({threadId});
    const ended=identity?.completed;
    if(!identity||!Number.isFinite(identity.startedAt)||identity.startedAt>attempt.calledAt||(identity.requestSeq>=identity.startedSeq&&(!identity.inTurn||!Number.isFinite(identity.requestAt)||identity.requestAt>attempt.calledAt))||ended?.type!=='turn/completed'||ended.data.status!=='interrupted'||
       ended.scope.kind!=='turn'||ended.scope.turnId!==identity.turnId||ended.seq<=Math.max(identity.startedSeq,identity.requestSeq)||ended.createdAt<attempt.calledAt||ended.createdAt>attempt.at||
       settled.status!=='idle'||settled.updatedAt>attempt.at||settled.providerId!==attempt.providerId||settled.environmentId!==attempt.environmentId)throw Error('The stopped turn changed or its interruption cannot be verified.');
    const confirmed={...attempt,requestId:identity.requestId,turnId:identity.turnId,updatedAt:settled.updatedAt};
    const write=resumeClaimTail.then(async()=>{
      const current=stopProofs.find(value=>value.threadId===threadId);
      if(disposed||current?.at!==at)throw Error('The stopped turn changed.');
      const next=stopProofs.map(value=>value.threadId===threadId&&value.at===at?confirmed:value);
      await bb.storage.kv.set('thread-stop-proofs-v1',next);stopProofs=next;
    });
    resumeClaimTail=write.then(()=>undefined,()=>undefined);await write;return confirmed;
  }
  const autoRecovery=await automaticStopRecovery({
    load:()=>bb.storage.kv.get('automatic-stop-recovery-v1'),
    save:value=>bb.storage.kv.set('automatic-stop-recovery-v1',value),
    now:Date.now,
    claimed:(threadId,at)=>resumeClaims===null||resumeClaims.some(value=>value.threadId===threadId&&value.stoppedAt===at),
    allowed:async(hostId,threadId,at)=>{
      const proof=stopProofs.find(value=>value.threadId===threadId&&value.at===at);
      return !!proof&&!disposed&&!manuallyBlocked(hostId)&&config.hostIds.includes(hostId)&&
        !owned.has(nativePluginFor(proof.providerId))&&!pending.has(nativePluginFor(proof.providerId))&&await networkState(hostId)==='connected';
    },
    resume:async(threadId,at)=>{await resumeThread(threadId,at,true);},
    warn:()=>bb.log.warn('Automatic continuation could not be confirmed. Open the stopped thread to check.'),
  });
  bb.onDispose(()=>autoRecovery.close());
  async function resumeThread(threadId:string,stoppedAt:number,automatic=false) {
    if(resumeFlights.has(threadId))throw Error('Resume is already pending. Open the thread to check.');
    resumeFlights.add(threadId);
    let proof=stopProofs.find(value=>value.threadId===threadId&&value.at===stoppedAt);
    const assertRequest=async()=>{
      if(!proof)return;
      const identity=await turnIdentity(threadId);
      if(!identity||identity.requestId!==proof.requestId||identity.turnId!==proof.turnId)throw Error('The thread request changed after this stop.');
    };
    const version=policyVersion;
    const assertCurrent=()=>{
      if(disposed||version!==policyVersion||config.manualBlock)throw Error('Protection policy changed; open the thread to continue.');
      // UI history can expire independently of unresolved ownership. A new
      // proof supersedes an older stop even before its display row is written.
      const retained=autoRecovery.snapshot().slice().reverse().find(stop=>stop.threadId===threadId);
      if(proof&&stopProofs.find(value=>value.threadId===threadId)?.at!==stoppedAt)throw Error('This Guard stop was superseded.');
      const record=proof?retained:stopHistory.slice().reverse().find(stop=>stop.threadId===threadId);
      if(!record||record.at!==stoppedAt||manuallyBlocked(record.hostId)||!config.hostIds.includes(record.hostId))throw Error('This Guard stop is no longer current. Open the thread to continue.');
      return record;
    };
    const assertThread=(thread:Awaited<ReturnType<typeof bb.sdk.threads.get>>)=>{
      if(thread.status!=='idle'||thread.archivedAt!=null||thread.deletedAt!=null||thread.queuedMessageCount||thread.updatedAt>(proof?.updatedAt??stoppedAt))throw Error('The thread has changed since this stop. Open it to continue.');
      if(proof&&(thread.providerId!==proof.providerId||thread.environmentId!==proof.environmentId))throw Error('The stopped provider or environment changed.');
      if(owned.has(nativePluginFor(thread.providerId))||pending.has(nativePluginFor(thread.providerId)))throw Error('Restore native plugins before resuming.');
    };
    let claimAcquired=false;
    let dispatchStarted=false;
    try {
      if(proof)proof=await confirmStopProof(threadId,stoppedAt);
      if(automatic&&!proof)throw Error('The stopped turn cannot be verified. Open the thread to continue.');
      const record=assertCurrent();
      const initial=await bb.sdk.threads.get({threadId});assertCurrent();assertThread(initial);await assertRequest();assertCurrent();
      if(await networkState(record.hostId)!=='connected')throw Error('Verified VPN is required before resuming.');
      assertCurrent();
      // Only claim writes serialize with each other; slow reads/sends never own the protection lane.
      const claim=resumeClaimTail.then(async()=>{
        assertCurrent();
        if(!resumeClaims||resumeClaims.some(value=>value.threadId===threadId&&value.stoppedAt===stoppedAt))throw Error('Resume was already requested or is uncertain. Open the thread to check.');
        const next=[...resumeClaims.filter(value=>value.threadId!==threadId),{threadId,stoppedAt}];
        await bb.storage.kv.set('thread-resume-claims-v1',next);resumeClaims=next;
      });
      resumeClaimTail=claim.then(()=>undefined,()=>undefined);await claim;claimAcquired=true;assertCurrent();
      if(await networkState(record.hostId)!=='connected')throw Error('Verified VPN is required before resuming.');
      assertCurrent();
      await assertRequest();assertCurrent();
      const current=await bb.sdk.threads.get({threadId});assertCurrent();assertThread(current);
      if(current.providerId!==initial.providerId)throw Error('The thread provider changed. Open it to continue.');
      // BB has no atomic compare-and-send. Normal admission still checks current protection.
      dispatchStarted=true;
      await bb.sdk.threads.send({threadId,mode:'start',input:[{type:'text',mentions:[],text:'Continue the interrupted work. Check the current state before repeating any actions.'}]});
      return {accepted:true as const};
    } catch(error) {
      // If no dispatch was even attempted, releasing this claim is safe. A
      // failed/unknown send keeps ownership and must never be blindly replayed.
      if(claimAcquired&&!dispatchStarted&&!disposed) {
        const release=resumeClaimTail.then(async()=>{
          if(!resumeClaims)return;
          const next=resumeClaims.filter(value=>value.threadId!==threadId||value.stoppedAt!==stoppedAt);
          await bb.storage.kv.set('thread-resume-claims-v1',next);resumeClaims=next;
        });
        resumeClaimTail=release.then(()=>undefined,()=>undefined);
        await release.catch(()=>undefined);
      }
      throw error;
    } finally {resumeFlights.delete(threadId);}
  }
  bb.rpc.register(rpcContract,{
    resumeThread:({threadId,stoppedAt})=>resumeThread(threadId,stoppedAt),
    automationIdentity:()=>({instanceId}),
    setAutomationHost:({hostId},context:CallerContext)=>serial(()=>setAutomationHost(hostId,rpcAuthor(context))),
    setAutomationCoordination:({enabled,executable},context:CallerContext)=>serial(async()=>{
      if(enabled&&(!executable||!executable.startsWith('/')))throw Error('An absolute automation controller path is required');
      if(enabled){const selected=config.automationHostId??(await bb.sdk.system.config()).primaryHostId;if(!selected||!config.hostIds.includes(selected))throw Error('Select the automation controller host before connecting protection');}
      if((automationBinding||automationBusy||automationTask)&&executable!==config.automationControllerPath)throw Error('Release the controller hold before changing the executable');
      return update({...config,coordinateAutomations:enabled,automationControllerPath:executable},rpcAuthor(context));
    }),
    automationAction:({action},context:CallerContext)=>{
      const by=rpcAuthor(context);
      if(action==='resume')assertMayWeaken(by,[{kind:'automation_resumed'}]);
      const requestedRevision=automationPolicyVersion;
      // An explicit pause is protection too: it waits for no read, release or recovery.
      if(action==='pause'){pausesWaiting++;yieldingCall?.abort();}
      return automationSerial(async()=>{
      if(action==='pause')pausesWaiting--;
      if(requestedRevision!==automationPolicyVersion)throw new AutomationPolicyChanged();
      resetAutomationRetry();
      const snapshot=await status();assertAutomationCurrent();
      const controllerHostId=snapshot.automationHostId??snapshot.serverHostId;
      if(!config.coordinateAutomations||!controllerHostId||!config.automationControllerPath)throw Error('Automation controller is not configured');
      const scheduler=directSchedulerHost(snapshot);
      if(action==='resume'&&(manuallyBlocked(controllerHostId)||(scheduler!==undefined&&manuallyBlocked(scheduler.id))||automationBinding||snapshot.hosts.some(h=>h.id===controllerHostId&&h.selected&&(h.networkMode==='direct'?!h.available:h.vpn!=='connected'))))throw Error('Release protection blocks and verify VPN before resuming');
      const binding={hostId:controllerHostId,executable:config.automationControllerPath};
      if(action==='resume')await resumeAutomations(binding,by,false);
      else {
        const report=await controller(action,binding);
        if(report.errors.length)throw Error('Automation action incomplete; inspect controller status');
      }
      automationError=automationNotice;
      requestCoordination(true);return status();
    });},
    networkDecision:async({hostId,provider})=>({schema:'bb-vpn-guard/network-decision/1' as const,...legacyV1(await networkVerdict(hostId,provider,false))}),
    networkDecisionV2:async({hostId,provider},context:AdmissionContext)=>{
      const {allowed,reason}=await networkVerdict(hostId,provider,true,context?.experimental_signal);
      return {schema:'bb-vpn-guard/network-decision/2' as const,hostId,allowed,reason};
    },
    networkDecisionV5,
    networkDecisionV6,
    networkDecisionV3,
    networkDecisionV4,
    networkDecisionV4Poll,
    setDirectHosts:({hostIds},context:CallerContext)=>serial(()=>setDirectHosts(hostIds,rpcAuthor(context))),
    status:()=>status(),
    setHostManualBlock:({hostId,blocked},context:CallerContext)=>serial(()=>setHostManualBlock(hostId,blocked,rpcAuthor(context))),
    setManualBlock:({blocked},context:CallerContext)=>serial(()=>update({...config,manualBlock:blocked},rpcAuthor(context))),
    setMode:({mode},context:CallerContext)=>serial(()=>update({...config,mode},rpcAuthor(context))),
    setHosts:({hostIds},context:CallerContext)=>serial(()=>setHosts(hostIds,rpcAuthor(context))),
    setGlobalSuspension:({enabled,acknowledgeGlobalImpact},context:CallerContext)=>serial(()=>{
      if(enabled && !acknowledgeGlobalImpact) throw new Error('Global native plugin suspension needs explicit acknowledgment.');
      return update({...config,suspendNativePluginsGlobally:enabled},rpcAuthor(context));
    }),
    restoreOwned:(_input,context:CallerContext)=>serial(()=>restoreAll(rpcAuthor(context))),
    acknowledgeAmbiguous:({pluginId,acknowledgeReviewed},context:CallerContext)=>serial(()=>acknowledgeAmbiguous(pluginId,acknowledgeReviewed,rpcAuthor(context))),
  });
  bb.cli.register({
    name:'vpn-guard',summary:'Observe and guard selected BB machines',
    commands:[
      {name:'block',summary:'Block one machine or all selected machines',usage:'bb vpn-guard block [--host <host-id>]'},
      {name:'unblock',summary:'Release manual block and retain current mode',usage:'bb vpn-guard unblock [--host <host-id>]'},
      {name:'status',summary:'Show scope, VPN decisions and actions',usage:'bb vpn-guard status [--json]'},
      {name:'check',summary:'Read VPN state on an enrolled machine without changing protection',usage:'bb vpn-guard check <host-id> [--json]'},
      {name:'hosts',summary:'Select protected machines',usage:'bb vpn-guard hosts <host-id>... | none'},
      {name:'automation-host',summary:'Pin the automation controller to a selected enrolled host',usage:'bb vpn-guard automation-host <host-id> | server'},
      {name:'direct-hosts',summary:'Explicitly allow direct egress on selected enrolled hosts',usage:'bb vpn-guard direct-hosts <host-id>... | none'},
      {name:'enforce',summary:'Enforce on selected machines',usage:'bb vpn-guard enforce'},
      {name:'observe',summary:'Return to observation',usage:'bb vpn-guard observe'},
      {name:'global-suspend',summary:'Opt in to global native plugin suspension',usage:'bb vpn-guard global-suspend on --ack-global | off'},
      {name:'restore-owned',summary:'Explicitly restore Guard-owned native plugins',usage:'bb vpn-guard restore-owned'},
      {name:'acknowledge-ambiguous',summary:'Clear a reviewed ambiguous journal entry without changing plugin state',usage:'bb vpn-guard acknowledge-ambiguous <plugin-id> --reviewed'},
    ],
    async run(argv,context) {
      const by=cliAuthor(context);
      const [command,...args]=argv.filter(a=>a!=='--json');
      try {
        let result;
        if(command==='status' && args.length===0) result=await status();
        else if(command==='check' && args.length===1) {
          const hostId=args[0]!;
          if(!(await bb.sdk.hosts.list()).some(h=>h.id===hostId))throw Error('Unknown enrolled machine');
          const {readAt:_readAt,...observed}=await readHost(hostId);
          result={hostId,selected:config.hostIds.includes(hostId),...observed};
        }
        else if((command==='block'||command==='unblock') && args.length===2 && args[0]==='--host') result=await serial(()=>setHostManualBlock(args[1]!,command==='block',by));
        else if((command==='block'||command==='unblock') && args.length===0) result=await serial(()=>update({...config,manualBlock:command==='block'},by));
        else if(command==='enforce' && args.length===0) result=await serial(()=>update({...config,mode:'enforce'},by));
        else if(command==='observe' && args.length===0) result=await serial(()=>update({...config,mode:'observe'},by));
        else if(command==='hosts' && args.length>0) {
          const hostIds=args.length===1 && args[0]==='none'?[]:args;
          result=await serial(()=>setHosts(hostIds,by));
        } else if(command==='automation-host' && args.length===1) {
          result=await serial(()=>setAutomationHost(args[0]==='server'?null:args[0]!,by));
        } else if(command==='direct-hosts' && args.length>0) {
          result=await serial(()=>setDirectHosts(args.length===1&&args[0]==='none'?[]:args,by));
        } else if(command==='global-suspend' && ((args.length===2 && args[0]==='on' && args[1]==='--ack-global')||(args.length===1 && args[0]==='off'))) {
          result=await serial(()=>update({...config,suspendNativePluginsGlobally:args[0]==='on'},by));
        } else if(command==='restore-owned' && args.length===0) result=await serial(()=>restoreAll(by));
        else if(command==='acknowledge-ambiguous' && args.length===2 && args[1]==='--reviewed') result=await serial(()=>acknowledgeAmbiguous(args[0]!,true,by));
        else return {exitCode:1,stderr:'Usage: bb vpn-guard status|check|hosts|direct-hosts|automation-host|block|unblock|enforce|observe|global-suspend|restore-owned|acknowledge-ambiguous'};
        return {exitCode:0,stdout:JSON.stringify(result)};
      } catch(error) {return {exitCode:1,stderr:String(error)};}
    },
  });
  releasedService(bb,'reconcile',{
    async start(signal) {
      while(!signal.aborted) {
        try {await serial(reconcile);} catch(error) {bb.log.warn(`VPN Guard reconcile failed: ${String(error)}`);}
        // Slow continuation RPCs must never own the enforcement lane.
        void autoRecovery.run();
        await abortableDelay(signal,RECONCILE_INTERVAL_MS);
      }
    },
  });
}
