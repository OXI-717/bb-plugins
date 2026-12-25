import {Button} from './ui/components/ui/button';
import React,{useEffect,useState} from 'react';
import {useRpc} from '@get-bb/plugin-sdk/app';
import type {z} from 'zod';
import type {egressDisplayStateSchema} from './src/account-egress.js';
import type {PoolProvider} from './src/contracts.js';
import type {accountPoolRpcContract} from './src/rpc.js';
import {exitNames,machineNames} from './account-labels';

export type EgressSnapshot=z.output<typeof egressDisplayStateSchema>;
type Snapshot=z.output<typeof egressDisplayStateSchema>;
type Hosts=Parameters<typeof machineNames>[1];

const POOL_ROUTE='Текущий маршрут Pooler';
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
const SAVE_ERROR: Record<string, string> = {
 'native-egress-account-busy': 'У аккаунта есть сеансы. Сменить выход можно, когда они завершатся.',
 'native-egress-unsupported-host': 'Выбор выхода работает для аккаунтов, которые запускаются на сервере Pooler.',
 'native-egress-profile-unavailable': 'Этот выход недоступен на сервере Pooler. Выберите другой.',
 'native-egress-port-limit': 'На сервере Pooler закончились адреса для запуска. Уберите выход у ненужного аккаунта.',
 'native-egress-account-not-found': 'Аккаунт не найден. Обновите страницу.',
};
const saveError=(cause:unknown,fallback:string)=>
 Object.entries(SAVE_ERROR).find(([code])=>cause instanceof Error&&cause.message.includes(code))?.[1]??fallback;

/** The server assigns an exit to the accounts of these providers, and to single accounts that say so themselves. */
const exitReason=(provider:PoolProvider)=>['claude','codex'].includes(provider)?undefined:'Выбор выхода для этого провайдера пока не поддержан.';

export function EgressControl({accountId,provider,unavailable=exitReason(provider),scope='conversation',state,pending,error,save,hosts=[]}:{
 accountId:string;provider:PoolProvider;/** Why this account cannot choose, null when it can; by default what holds for its provider. */unavailable?:string|null;scope?:EgressScope;state:Snapshot|null;pending:boolean;error:string;hosts?:Hosts;
 save:(ref:{id:string;version:number}|null)=>void;
}){
 const ref=state?.bindings[accountId];
 const selected=state?.profiles.find(p=>p.id===ref?.id&&p.version===ref?.version);
 const latestProfiles = selectableProfiles(state, ref);
 const latestSelected = ref && latestProfiles.get(ref.id);
 const names = exitNames(state?.profiles ?? [], state?.displayNames);
 // An account that cannot choose shows its route, not a control that never works.
 if(unavailable)return <section className="pool-settings-section" aria-label="Выходной профиль">
   <div className="pool-settings-field"><span>Выходной профиль</span>
     <span className="min-w-0 break-words">{state?ref&&names.get(`${ref.id}:${ref.version}`)||POOL_ROUTE:error?'Неизвестен':'Загрузка…'}</span></div>
   <p className="pool-settings-help">{unavailable}</p>
   {error&&<p role="alert">{error}</p>}
 </section>;
 return <section className="pool-settings-section">
   <label className="pool-settings-field"><span>Выходной профиль</span>
     <select className="pool-settings-control pool-settings-wide" aria-label="Выходной профиль" disabled={!state||pending}
       value={latestSelected?.id ?? ''} onChange={event=>{
         const {value} = event.currentTarget;
         if (value === '') {
           save(null);
           return;
         }
         const profile = latestProfiles.get(value);
         if (profile) save({id:profile.id,version:profile.version});
       }}>
       <option value="">{POOL_ROUTE}</option>
       {Array.from(latestProfiles.values(), profile=>
         <option key={profile.id} value={profile.id}>
           {names.get(`${profile.id}:${profile.version}`)}
         </option>
       )}
     </select>
   </label>
   <p className="pool-settings-help">{scope==='account'?'Изменение действует для всего аккаунта, в том числе для входа. Сменить выход можно, когда сеансов нет.':'Изменение применяется к новым разговорам. Начатые продолжают по прежнему маршруту.'}</p>
   {selected && latestSelected && selected.version < latestSelected.version &&
     <Button size="sm" type="button" disabled={pending}
       onClick={()=>save({id:latestSelected.id,version:latestSelected.version})}>Применить актуальную конфигурацию</Button>}
   {selected?.transport==='http-connect'&&<p className="pool-settings-help">Прокси: {selected.endpoint}</p>}
   {selected&&<p className="pool-settings-help">Поддерживаемые машины: {machineNames(selected.hostIds,hosts)}. При отказе запрос завершается. Фактический адрес и ответ провайдера не проверены.</p>}
   {error&&<p role="alert">{error}</p>}
 </section>;
}
export function ProxyControl({pending,scope='conversation',save}:{pending:boolean;scope?:EgressScope;save:(url:string)=>Promise<void>}){
 const [url,setUrl]=useState('');
 return <form className="pool-settings-section" onSubmit={async event=>{event.preventDefault();try{await save(url);}finally{setUrl('');}}}>
   <label className="pool-settings-field"><span>HTTP/HTTPS-прокси аккаунта</span>
     <input className="pool-settings-control" style={{width:'100%'}} maxLength={4096} type="password" autoComplete="new-password" aria-label="Прокси аккаунта"
       placeholder="http://user:password@proxy.example:8080" value={url} disabled={pending} onChange={event=>setUrl(event.target.value)}/>
   </label>
   <p className="pool-settings-help">Адрес и пароль сохраняются на сервере. Модельные запросы, квоты и обновление входа идут через этот прокси. При отказе прямого обхода нет. SOCKS не поддерживается. {scope==='account'?'Действует для всего аккаунта. Сменить прокси можно, когда сеансов нет.':'Для новых разговоров; начатые сохраняют прежний маршрут.'}</p>
   <Button size="sm" type="submit" disabled={pending||!url.trim()}>Сохранить прокси</Button>
 </form>;
}
export function AccountEgressForm({accountId,provider,unavailable=exitReason(provider),scope,hosts,saved}:{accountId:string;provider:PoolProvider;unavailable?:string|null;scope?:EgressScope;hosts:Hosts;saved?:()=>void}){
 const rpc=useRpc<typeof accountPoolRpcContract>();
 const [state,setState]=useState<Snapshot|null>(null),[pending,setPending]=useState(false),[error,setError]=useState('');
 useEffect(()=>{let active=true;rpc.call('egress.status',null).then(value=>{if(active)setState(value);}).catch(()=>{if(active)setError('Не удалось получить профили выхода.');});return()=>{active=false;};},[accountId]);
 return <><EgressControl accountId={accountId} provider={provider} unavailable={unavailable} scope={scope} state={state} pending={pending} error={error} hosts={hosts}
   save={async ref=>{setPending(true);setError('');try{await rpc.call('egress.bind',{accountId,ref});saved?.();setState(await rpc.call('egress.status',null));}catch(cause){setError(saveError(cause,'Не удалось сохранить профиль выхода.'));}finally{setPending(false);}}}/>
   {!unavailable&&<ProxyControl key={accountId} scope={scope} pending={pending||state===null} save={async url=>{
     setPending(true);setError('');try{await rpc.call('egress.proxy',{accountId,url});saved?.();setState(await rpc.call('egress.status',null));}
     catch(cause){setError(saveError(cause,'Не удалось сохранить прокси. Проверьте адрес HTTP/HTTPS.'));}finally{setPending(false);}
   }}/>}</>;
}
