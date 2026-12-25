import {useCallback,useEffect,useRef,useState} from 'react';
import {useRealtime,useRpc} from '@get-bb/plugin-sdk/app';
import {copy} from './copy';
import {serverText} from './server-text';
import {useCopy} from './use-copy';
import {integrationContract,integrationSchema} from './integrations-contract';
const defaults={memory:false,autopilot:false,tasknotes:false};
export function useIntegrations(){
 const rpc=useRpc<typeof integrationContract>();const [value,setValue]=useState(defaults);const [ready,setReady]=useState(false);const revision=useRef(0);
 const load=useCallback(()=>{const current=++revision.current;void rpc.call('integrationStatus',null).then(next=>{const parsed=integrationSchema.safeParse(next);if(current===revision.current&&parsed.success){setValue(parsed.data);setReady(true);}},()=>{if(current===revision.current){setValue(defaults);setReady(false);}});},[rpc]);
 useEffect(()=>{load();return()=>{revision.current++;};},[load]);
 useRealtime('project-integrations:changed',load);
 return {...value,ready};
}
export function IntegrationSettings(){
 const t=useCopy(),texts=t.integrations;
 const rpc=useRpc<typeof integrationContract>();const status=useIntegrations();const [value,setValue]=useState(defaults);const [busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{if(!busy&&status.ready)setValue({memory:status.memory,autopilot:status.autopilot,tasknotes:status.tasknotes});},[status.memory,status.autopilot,status.tasknotes,status.ready]);
 return <section className="rounded border border-border p-3 space-y-2"><h3 className="font-semibold">{texts.title}</h3><p className="text-sm text-muted-foreground">{texts.help}</p>{(['memory','autopilot','tasknotes'] as const).map(name=><label key={name} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={value[name]} disabled={busy||!status.ready} onChange={async e=>{const next={...value,[name]:e.target.checked};setBusy(true);setError('');try{setValue(await rpc.call('saveIntegrations',next));}catch{setError(copy.ru.messages.integrationsNotSaved);}finally{setBusy(false);}}}/>{texts[name]}</label>)}{error&&<p role="alert">{serverText(t,error)}</p>}</section>;
}
