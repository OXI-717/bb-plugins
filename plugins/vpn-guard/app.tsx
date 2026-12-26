import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { definePluginApp, experimental_Icon as Icon, useRpc, useSdk, type StandardSchemaV1InferOutput } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './contract.js';
import { copy, readableError, type Language } from './copy.js';
import { createStatusRequests, createStatusReads } from './status-requests.js';
import {readUiLanguage,saveUiLanguage,subscribeUiLanguage} from './ui-language.js';
import {eventText,eventTime} from './event-copy.js';
import {authorText,changeText} from './change-copy.js';
import {StoppedThreads} from './stopped-threads.js';
import './app.css';

const sharedStatusReads=new WeakMap<object,ReturnType<typeof createStatusReads>>();

type Status = StandardSchemaV1InferOutput<(typeof rpcContract)['status']['output']>;
function isHostReady(host:Status['hosts'][number]){return host.available&&(host.networkMode==='direct'||host.vpn==='connected');}
export function GuardPage() {
  const rpc=useRpc<typeof rpcContract>();
  const language:Language=useSyncExternalStore(subscribeUiLanguage,readUiLanguage,readUiLanguage);
  const t=copy[language];
  const [status,setStatus]=useState<Status|null>(null);
  const [statusFresh,setStatusFresh]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const [refreshing,setRefreshing]=useState(false);
  const [receivedAt,setReceivedAt]=useState<number|null>(null);
  const panelLifetime=useRef(new AbortController());
  const [automationActionBusy,setAutomationActionBusy]=useState(false);
  const [controllerPath,setControllerPath]=useState('');
  const [historyOpen,setHistoryOpen]=useState(false);
  const requests=useRef(createStatusRequests());
  const sdk=useSdk();
  let statusReads=sharedStatusReads.get(sdk);
  if(!statusReads){statusReads=createStatusReads();sharedStatusReads.set(sdk,statusReads);}
  const reads=statusReads;
  const refresh=useCallback(async(fresh=false)=>{
    const signal=panelLifetime.current.signal;
    if(signal.aborted)return;
    let requestRevision:number|undefined;
    const load=()=>{requestRevision=requests.current.start();return rpc.call('status');};
    try {const next=await (fresh?reads.readFresh(load,10000,signal):reads.read(load));if(!signal.aborted&&next&&requestRevision!==undefined&&requests.current.isCurrent(requestRevision)){setStatus(next);setStatusFresh(true);setReceivedAt(Date.now());setError(null);}} catch(e){if(!signal.aborted&&(requestRevision===undefined||requests.current.isCurrent(requestRevision))){setStatusFresh(false);setError(String(e));}}
  },[rpc,reads]);
  async function manualRefresh(){setRefreshing(true);try{await refresh(true);}finally{setRefreshing(false);}}
  useEffect(()=>{const lifetime=new AbortController();panelLifetime.current=lifetime;void refresh();const timer=setInterval(()=>void refresh(),5000);return()=>{lifetime.abort();clearInterval(timer);requests.current.invalidate();};},[refresh]);
  async function change(action:()=>Promise<Status>) {
    requests.current.invalidate();
    setBusy(true);
    try {setStatus(await action());setStatusFresh(true);setError(null);} catch(e){setError(String(e));await refresh();setError(String(e));}
    finally {requests.current.invalidate();setBusy(false);}
  }
  async function automationChange(action:'pause'|'resume') {
    setAutomationActionBusy(true);
    try {await rpc.call('automationAction',{action});}
    catch(e){setError(String(e));}
    finally {setAutomationActionBusy(false);await refresh();}
  }
  async function selectHost(id:string,selected:boolean) {
    const ids=new Set(status?.hostIds??[]);
    if(selected) ids.add(id); else ids.delete(id);
    await change(()=>rpc.call('setHosts',{hostIds:[...ids]}));
  }
  const ready=!!status&&!busy&&statusFresh;
  const selectedHosts=status?.hosts.filter(host=>host.selected)??[];
  const canRestore=ready&&!status.manualBlock&&selectedHosts.every(isHostReady);
  const needsNativeRecovery=!!status&&(status.ownedDisabledPlugins.length>0||status.ambiguousPluginChanges.length>0);
  return <main className="vpn-guard" lang={language}>
    <header className="vg-header"><h1>{t.title}</h1><div className="vg-languages" role="group" aria-label={t.language}>
      {(['ru','en'] as const).map(l=><button key={l} type="button" className="vg-language" aria-pressed={language===l} onClick={()=>saveUiLanguage(l)}>{l.toUpperCase()}</button>)}
    </div></header>
    <p className="vg-help"><span className="vg-lead">{t.description}</span>{' '}
      <a className="vg-star" href="https://github.com/OXI-717/bb-plugins" target="_blank" rel="noopener noreferrer"><Icon name="GithubLogo" className="vg-star-mark" aria-hidden/><span>{t.starOnGitHub}</span><Icon name="ExternalLink" className="vg-star-external" aria-hidden/></a></p>
    {status&&!statusFresh&&<p role="status" className="vg-error">{t.cachedStatus}</p>}
    {error&&<div role="alert" className="vg-error"><p>{readableError(error,language)}</p><details><summary>{t.errorDetails}</summary><pre className="vg-error-detail">{error}</pre></details></div>}
    <section><div className="vg-section-heading"><h2>{t.control}</h2>
      <p role="status" className={status?.manualBlock?'vg-blocked':'vg-help'}>{status ? !statusFresh?t.unknown:status.manualBlock?t.blocked:t.notBlocked :error?t.statusUnavailable:t.loading}</p></div>
      <div className="vg-actions"><button type="button" className={status?.manualBlock?'':'vg-danger'} disabled={!ready||!status.hostIds.length} onClick={()=>void change(()=>rpc.call('setManualBlock',{blocked:!status?.manualBlock}))}>{status?.manualBlock?t.unblock:t.block}</button>
        <button type="button" disabled={busy||refreshing} aria-busy={refreshing} onClick={()=>void manualRefresh()}>{refreshing?t.refreshing:t.refresh}</button></div>
      {receivedAt!==null&&<p className="vg-help">{t.statusReceived}: {new Date(receivedAt).toLocaleTimeString(language==='ru'?'ru-RU':'en-GB')}</p>}
      <label className="vg-check"><input type="checkbox" checked={status?.mode==='enforce'} disabled={!ready||(!status.hostIds.length&&status.mode!=='enforce')} onChange={event=>void change(()=>rpc.call('setMode',{mode:event.target.checked?'enforce':'observe'}))}/><span>{t.enforce}</span></label>
      {status&&(!status.serverHostId||!status.hostIds.includes(status.serverHostId))&&<p className="vg-error" role="status">{t.serverScopeWarning}</p>}
      <p className="vg-help">{!statusFresh?t.stateUnavailable:status?.mode==='enforce'?t.enforceHelp:t.observeHelp}</p>
      <details className="vg-inline-details"><summary>{t.controlHelp}</summary><p className="vg-help">{t.blockHelp}</p><p className="vg-help">{t.poolHelp}</p></details>
    </section>
    <section><h2>{t.overview}</h2>
      <dl className="vg-overview">
        <div><dt>{t.pool}</dt><dd>{!statusFresh?t.unknown:status?.pool.linked===true?`${t.linked} · ${t.verifiedPolicy}`:status?.pool.linked===false?t.notLinked:t.unavailable}</dd></div>
        <div><dt>{t.automations}</dt><dd>{!statusFresh?t.unknown:status?.automations.needsReconcile&&status.automations.error?t.partial:status?.automations.busy?(status.automations.needsReconcile?t.coordinating:t.checking):!status?.coordinateAutomations&&!status?.automations.held&&!status?.automations.needsReconcile?t.notLinked:status?.automations.error||status?.automations.status?.activeRuns.length?t.partial:status?.automations.needsReconcile&&status?.coordinateAutomations?t.coordinating:!status?.coordinateAutomations?t.notLinked:!status.automations.status?t.unknown:status.automations.status.blocked?t.paused:t.available}</dd></div>
        <div><dt>{t.nativeState}</dt><dd>{!statusFresh?t.unknown:needsNativeRecovery?t.pendingRecovery:t.noNativeRecovery}</dd></div>
      </dl>
      <p className="vg-help">{t.hostBlockHelp}</p>
      <ul className="vg-machines vg-current-machines">{selectedHosts.map(host=>{
        const blocked=status?.manualBlockHostIds.includes(host.id)??false;
        return <li key={host.id}><div><span>{host.name}</span><p className={statusFresh&&(blocked||status?.manualBlock)?'vg-blocked':'vg-help'}>{!statusFresh?t.unknown:status?.manualBlock?t.globalBlocked:blocked?t.hostBlocked:t.hostNotBlocked}</p></div><div className="vg-host-control"><span className={statusFresh&&isHostReady(host)?'vg-help':'vg-error'}>{statusFresh&&host.networkMode==='direct'?(host.available?t.direct:t.unavailable):t[statusFresh?host.vpn??'unknown':'unknown']}</span><button type="button" aria-label={`${blocked?t.unblockHost:t.blockHost}: ${host.name}`} aria-pressed={blocked} disabled={!ready} onClick={()=>void change(()=>rpc.call('setHostManualBlock',{hostId:host.id,blocked:!blocked}))}>{blocked?t.unblockHost:t.blockHost}</button></div></li>;
      })}</ul>
      {statusFresh&&!selectedHosts.length&&<p className="vg-help">{t.noMachines}</p>}
    </section>
    <details className="vg-section" onToggle={event=>{if(event.target===event.currentTarget)setHistoryOpen(event.currentTarget.open);}}><summary><span>{t.stopped}</span> · {statusFresh?status?.stoppedThreadIds.length:'—'}</summary>
      <p className="vg-help">{t.stoppedHelp}</p>
      {statusFresh&&!status?.stoppedThreadIds.length&&<p className="vg-help">{t.noStopHistory}</p>}
      {statusFresh&&historyOpen&&status&&<StoppedThreads key={JSON.stringify(status.stoppedThreadIds)} threadIds={status.stoppedThreadIds} language={language} stopHistory={status.stopHistory} canResume={(hostId,providerId)=>{const native=providerId==='codex'?'provider-codex':providerId==='claude'||providerId==='claude-code'?'provider-claude-code':'';return ready&&!status.manualBlock&&!status.manualBlockHostIds.includes(hostId)&&status.hosts.some(host=>host.id===hostId&&host.selected&&isHostReady(host))&&!status.ownedDisabledPlugins.includes(native)&&!status.ambiguousPluginChanges.includes(native);}}/> }
    </details>
    <details className="vg-section" open={status?.automations.status?.recoveryPending||!!status?.automations.error}>
      <summary>{t.automations}</summary>
      {!status?.coordinateAutomations&&<p className="vg-help">{t.controllerOptional}</p>}
      {status?.coordinateAutomations&&<>
      {status.automations.busy&&<p className="vg-help" role="status">{t.coordinatingHelp}</p>}
      {!status.automations.busy&&!!status.automations.retryAt&&<p className="vg-help">{t.retryAfter}: {eventTime(status.automations.retryAt,language)}</p>}
      {status?.automations.status?.holds.map(hold=><p className="vg-help" key={hold.owner}>{hold.owner.startsWith('vpn-guard:')?t.guardHold:hold.owner==='emergency'?t.emergencyHold:t.manualHold}</p>)}
      {!!status?.automations.status?.legacyBlocked&&<p className="vg-help">{t.legacyPause}</p>}
      {!!status?.automations.error&&<div className="vg-error" role="status">{t.partial}<p>{readableError(status.automations.error,language)}</p><details><summary>{t.errorDetails}</summary><pre className="vg-error-detail">{status.automations.error}</pre></details></div>}
      {!!status?.automations.status?.errors.length&&<details><summary>{t.errorDetails}</summary><pre className="vg-error-detail">{status.automations.status.errors.join("\n")}</pre></details>}
      {!!status?.automations.status?.activeRuns.length&&<details><summary>{t.activeRun}: {status.automations.status.activeRuns.length}</summary><pre className="vg-error-detail">{status.automations.status.activeRuns.join("\n")}</pre></details>}
      <div className="vg-actions">
        <button disabled={!ready||automationActionBusy||!status.coordinateAutomations} onClick={()=>void automationChange('pause')}>{t.pauseAutomations}</button>
        <button disabled={!ready||automationActionBusy||(status.automations.busy&&status.automations.needsReconcile)||!status.coordinateAutomations||status.manualBlock||status.automations.held||status.hosts.some(h=>h.id===(status.automationHostId??status.serverHostId)&&h.selected&&(!isHostReady(h)||status.manualBlockHostIds.includes(h.id)))} onClick={()=>void automationChange('resume')}>{t.resumeAutomations}</button>
      </div>
      <p className="vg-help">{t.restoreAutomationsHelp}</p>
      {!!status?.automations.status?.pendingRestore.length&&<details><summary>{t.restoreInventory}</summary>{status.automations.status.pendingRestore.map(r=><p className="vg-help" key={r.projectId+':'+r.id}>{r.name}</p>)}</details>}
      </>}
      <details><summary>{t.controllerSetup}</summary>
        <label className="vg-field"><span>{t.controllerPath}</span><input value={controllerPath||status?.automationControllerPath||''} onChange={e=>setControllerPath(e.target.value)} placeholder="/absolute/path/to/oxi-auto"/></label>
        <div className="vg-actions"><button disabled={!ready} onClick={()=>void change(()=>rpc.call('setAutomationCoordination',{enabled:true,executable:controllerPath||status?.automationControllerPath||null}))}>{t.connectController}</button>
        <button disabled={!ready||!status.coordinateAutomations} onClick={()=>void change(()=>rpc.call('setAutomationCoordination',{enabled:false,executable:status?.automationControllerPath??null}))}>{t.disconnectController}</button></div>
      </details>
    </details>
    <details className="vg-section"><summary>{t.machineSettings}</summary><p className="vg-help">{t.machinesHelp}</p>
      <ul className="vg-machines">{status?.hosts.map(h=><li key={h.id}><label className="vg-check"><input type="checkbox" checked={h.selected} disabled={!ready||(!h.available&&!h.selected)} onChange={e=>void selectHost(h.id,e.target.checked)}/><span>{h.name}</span></label>
        <span className="vg-help">{!statusFresh?t.unknown:h.selected?(h.networkMode==='direct'?t.direct:t[h.vpn??'unknown']):t.outside}{statusFresh&&h.networkMode!=='direct'&&h.evidence?` · ${h.evidence.assurance==='verified_ipv4'?t.verifiedIpv4:t.unverifiedVpn}`:''}{statusFresh&&!h.available?` · ${t.unavailable}`:''}</span></li>)}</ul>
    </details>
    <details className="vg-section" open={needsNativeRecovery}><summary>{t.native}</summary><p className="vg-help">{t.nativeScope}</p>
      <label className="vg-check"><input type="checkbox" checked={status?.suspendNativePluginsGlobally??false} disabled={!ready||!!status?.directHostIds.length} onChange={e=>void change(()=>rpc.call('setGlobalSuspension',{enabled:e.target.checked,acknowledgeGlobalImpact:e.target.checked}))}/><span>{t.suspend}</span></label>
      <p className="vg-help">{t.owned}: {status?.ownedDisabledPlugins.join(', ')||t.none}</p>
      <p className="vg-help">{t.policyOnly}</p>
      {needsNativeRecovery&&<><p className="vg-help">{t.restoreHelp}</p>
      <div className="vg-actions"><button type="button" disabled={!canRestore||!status?.ownedDisabledPlugins.length} onClick={()=>void change(()=>rpc.call('restoreOwned',null))}>{t.restorePlugins}</button></div>
      {!canRestore&&<p className="vg-help">{t.restoreBlocked}</p>}</>}
      {!!status?.ambiguousPluginChanges.length&&<><p className="vg-help">{t.ambiguous}</p>{status.ambiguousPluginChanges.map(id=><div key={id} className="vg-journal"><code>{id}</code><button type="button" disabled={!ready} onClick={()=>void change(()=>rpc.call('acknowledgeAmbiguous',{pluginId:id,acknowledgeReviewed:true}))}>{t.ack}</button></div>)}</>}
      <details className="vg-inline-details"><summary>{t.nativeDetails}</summary><p className="vg-help">{t.nativeHelp}</p></details>
    </details>
    <details className="vg-section" open={!!status?.changes?.length}><summary>{t.changes}</summary>
      <p className="vg-help">{t.changesHelp}</p>
      {!status?.changes?.length&&<p className="vg-help">{t.noChanges}</p>}
      <ol className="vg-events">{status?.changes?.slice().reverse().map((entry,index)=><li key={`${entry.at}:${index}`}><time className="vg-help" dateTime={new Date(entry.at).toISOString()}>{eventTime(entry.at,language)}</time><p>{changeText(entry,language,status.hosts.find(h=>h.id===entry.hostId)?.name)}</p><p className="vg-help">{t.changedBy}: {authorText(entry.by,language)}</p></li>)}</ol>
    </details>
    <details className="vg-section"><summary>{t.events}</summary>
      {!status?.events?.length&&<p className="vg-help">{t.noEvents}</p>}
      <ol className="vg-events">{status?.events?.slice().reverse().map((entry,index)=><li key={`${entry.at}:${index}`}><time className="vg-help" dateTime={new Date(entry.at).toISOString()}>{eventTime(entry.at,language)}</time><p>{eventText(entry,language,status.hosts.find(h=>h.id===entry.hostId)?.name)}</p></li>)}</ol>
    </details>
    <details className="vg-section"><summary>{t.limits}</summary><p className="vg-help">{t.limitText}</p></details>
  </main>;
}
export default definePluginApp(app=>{
  app.slots.navPanel({id:'vpn-guard',title:'OXI VPN Guard',icon:'SecurityCheck',path:'vpn-guard',component:GuardPage});
});
