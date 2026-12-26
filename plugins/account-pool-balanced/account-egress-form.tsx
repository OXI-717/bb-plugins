import {Button} from './ui/components/ui/button';
import React,{useState} from 'react';
import {useRpc} from '@get-bb/plugin-sdk/app';
import type {z} from 'zod';
import type {egressDisplayStateSchema} from './src/account-egress.js';
import type {PoolProvider} from './src/contracts.js';
import type {accountPoolRpcContract} from './src/rpc.js';
import {exitNames,machineNames} from './account-labels';
import {StaleNote,useKeptData} from './kept-data';
import type {Copy} from './copy';
import {serverText} from './server-text';
import {useCopy} from './use-copy';

export type EgressSnapshot=z.output<typeof egressDisplayStateSchema>;
type Snapshot=z.output<typeof egressDisplayStateSchema>;
type Hosts=Parameters<typeof machineNames>[1];

type Ref={id:string;version:number}|null|undefined;
/** The newest version of every profile a person may choose, plus the assigned one. */
export function selectableProfiles(state:Snapshot|null,ref:Ref){
 const latestProfiles = new Map<string, Snapshot['profiles'][number]>();
 for (const profile of state?.profiles ?? []) {
   // Match saveProxy's generated identity, not just the prefix or hostname.
   // Conversation pins keep their route but do not make it a shared choice.
   if (profile.id !== ref?.id && profile.transport === 'http-connect' &&
       profile.version === 1 && profile.id === 'proxy-' + profile.secretRef &&
       profile.label === ('Прокси ' + new URL(profile.endpoint).hostname).slice(0, 120)) continue;
   const latest = latestProfiles.get(profile.id);
   if (!latest || profile.version > latest.version) latestProfiles.set(profile.id, profile);
 }
 // A retired latest version hides its ID, except where one of its versions is still assigned.
 const selected=state?.profiles.find(p=>p.id===ref?.id&&p.version===ref?.version);
 for (const [id, latest] of latestProfiles) {
   if (!state?.retired?.includes(`${id}:${latest.version}`)) continue;
   if (selected?.id === id) latestProfiles.set(id, selected); else latestProfiles.delete(id);
 }
 return latestProfiles;
}

/** What a new route applies to. The official Google client keeps one route for the whole account. */
export type EgressScope='conversation'|'account';
type SaveErrorCode = keyof Copy['egress']['saveErrors'];
const SAVE_ERROR_CODES: readonly SaveErrorCode[] = [
 'native-egress-account-busy',
 'native-egress-unsupported-host',
 'native-egress-profile-unavailable',
 'native-egress-port-limit',
 'native-egress-account-not-found',
];
type EgressError = SaveErrorCode | 'loadError' | 'saveProfileError' | 'saveProxyError';
const saveErrorCode=(cause:unknown,fallback:'saveProfileError'|'saveProxyError'):EgressError=>
 SAVE_ERROR_CODES.find(code=>cause instanceof Error&&cause.message.includes(code))??fallback;

/** The server assigns an exit to the accounts of these providers, and to single accounts that say so themselves. */
const exitReason=(provider:PoolProvider,t:Copy)=>['claude','codex'].includes(provider)?undefined:t.egress.providerUnsupported;

export function EgressControl({accountId,provider,unavailable,scope='conversation',state,pending,error,save,hosts=[]}:{
 accountId:string;provider:PoolProvider;/** Why this account cannot choose, null when it can; by default what holds for its provider. */unavailable?:string|null;scope?:EgressScope;state:Snapshot|null;pending:boolean;error:string;hosts?:Hosts;
 save:(ref:{id:string;version:number}|null)=>void;
}){
 const t=useCopy();
 const resolvedUnavailable=unavailable===undefined?exitReason(provider,t):unavailable?serverText(t,unavailable):null;
 const ref=state?.bindings[accountId];
 const selected=state?.profiles.find(p=>p.id===ref?.id&&p.version===ref?.version);
 const latestProfiles = selectableProfiles(state, ref);
 const latestSelected = ref && latestProfiles.get(ref.id);
 const names = exitNames(state?.profiles ?? [], state?.displayNames, t);
 // An account that cannot choose shows its route, not a control that never works.
 if(resolvedUnavailable)return <section className="pool-settings-section" aria-label={t.egress.profile}>
   <div className="pool-settings-field"><span>{t.egress.profile}</span>
     <span className="min-w-0 break-words">{state?ref&&names.get(`${ref.id}:${ref.version}`)||t.egress.poolRoute:error?t.egress.unknown:t.common.loading}</span></div>
   <p className="pool-settings-help">{resolvedUnavailable}</p>
   {error&&<p role="alert">{serverText(t,error)}</p>}
 </section>;
 return <section className="pool-settings-section">
   <label className="pool-settings-field"><span>{t.egress.profile}</span>
     <select className="pool-settings-control pool-settings-wide" aria-label={t.egress.profile} disabled={!state||pending}
       value={latestSelected?.id ?? ''} onChange={event=>{
         const {value} = event.currentTarget;
         if (value === '') {
           save(null);
           return;
         }
         const profile = latestProfiles.get(value);
         if (profile) save({id:profile.id,version:profile.version});
       }}>
       <option value="">{t.egress.poolRoute}</option>
       {Array.from(latestProfiles.values(), profile=>
         <option key={profile.id} value={profile.id}>
           {names.get(`${profile.id}:${profile.version}`)}
         </option>
       )}
     </select>
   </label>
   <p className="pool-settings-help">{scope==='account'?t.egress.scopeAccount:t.egress.scopeConversation}</p>
   {selected && latestSelected && selected.version < latestSelected.version &&
     <Button size="sm" type="button" disabled={pending}
       onClick={()=>save({id:latestSelected.id,version:latestSelected.version})}>{t.egress.applyLatest}</Button>}
   {selected?.transport==='http-connect'&&<p className="pool-settings-help">{t.egress.proxyPrefix(selected.endpoint)}</p>}
   {selected&&<p className="pool-settings-help">{t.egress.supportedMachines(machineNames(selected.hostIds,hosts,t))}</p>}
   {error&&<p role="alert">{serverText(t,error)}</p>}
 </section>;
}
export function ProxyControl({pending,scope='conversation',save}:{pending:boolean;scope?:EgressScope;save:(url:string)=>Promise<void>}){
 const t=useCopy().egress;
 const [url,setUrl]=useState('');
 return <form className="pool-settings-section" onSubmit={async event=>{event.preventDefault();try{await save(url);}finally{setUrl('');}}}>
   <label className="pool-settings-field"><span>{t.proxyLabel}</span>
     <input className="pool-settings-control" style={{width:'100%'}} maxLength={4096} type="password" autoComplete="new-password" aria-label={t.proxyAria}
       placeholder="http://user:password@proxy.example:8080" value={url} disabled={pending} onChange={event=>setUrl(event.target.value)}/>
   </label>
   <p className="pool-settings-help">{t.proxyHelpPrefix} {scope==='account'?t.proxyScopeAccount:t.proxyScopeConversation}</p>
   <Button size="sm" type="submit" disabled={pending||!url.trim()}>{t.saveProxy}</Button>
 </form>;
}
export function AccountEgressForm({accountId,provider,unavailable,scope,hosts,saved}:{accountId:string;provider:PoolProvider;unavailable?:string|null;scope?:EgressScope;hosts:Hosts;saved?:()=>void}){
 const t=useCopy();
 const rpc=useRpc<typeof accountPoolRpcContract>();
  const read=useKeptData<Snapshot>(()=>rpc.call('egress.status',null),{key:accountId,poll:false}),state=read.data;
  const [pending,setPending]=useState(false),[saveFailure,setError]=useState<EgressError|null>(null);
  const error=saveFailure??(read.error===null?null:'loadError');
  const resolvedUnavailable=unavailable===undefined?exitReason(provider,t):unavailable;
  const errorText=error===null?'':error in t.egress.saveErrors?t.egress.saveErrors[error as SaveErrorCode]:t.egress[error as 'loadError'|'saveProfileError'|'saveProxyError'];
  return <><StaleNote since={read.staleSince}/><EgressControl accountId={accountId} provider={provider} unavailable={resolvedUnavailable} scope={scope} state={state} pending={pending} error={errorText} hosts={hosts}
    save={async ref=>{setPending(true);setError(null);try{await rpc.call('egress.bind',{accountId,ref});saved?.();await read.refresh();}catch(cause){setError(saveErrorCode(cause,'saveProfileError'));}finally{setPending(false);}}}/>
    {!resolvedUnavailable&&<ProxyControl key={accountId} scope={scope} pending={pending||state===null} save={async url=>{
      setPending(true);setError(null);try{await rpc.call('egress.proxy',{accountId,url});saved?.();await read.refresh();}
      catch(cause){setError(saveErrorCode(cause,'saveProxyError'));}finally{setPending(false);}
   }}/>}</>;
}
