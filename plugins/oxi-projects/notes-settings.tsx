import {useEffect,useState} from 'react';
import {useRpc} from '@get-bb/plugin-sdk/app';
import {z} from 'zod';
import {notesConnection} from './tasknotes-contract';
import {workspaceContract} from './workspace-contract';
import type {Project} from './github/contract';
import {Button} from './components/ui/button';
import {copy} from './copy';
import {serverText} from './server-text';
import {useCopy} from './use-copy';
export function NotesSettings({project,onSave}:{project:Project;onSave:(project:Project)=>Promise<void>}) {
 const t=useCopy(),texts=t.notes;
 const rpc=useRpc<typeof workspaceContract>();const [hosts,setHosts]=useState<{id:string;name:string}[]>([]),[editing,setEditing]=useState<z.infer<typeof notesConnection>|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 useEffect(()=>{let live=true;rpc.call('workspaceHosts').then(r=>{if(live)setHosts(r);},e=>{if(live)setError(String(e));});return()=>{live=false;};},[rpc]);
 const existing=(project.integrations??[]).filter(i=>i.kind==='tasknotes');
 return <section className="rounded border border-border p-3 space-y-2"><h3 className="font-medium">{texts.title(project.name)}</h3><div className="flex flex-wrap gap-2">{existing.map(i=><Button key={i.id} variant="outline" onClick={()=>{const parsed=notesConnection.safeParse(i);if(parsed.success)setEditing(parsed.data);else setError(copy.ru.messages.notesInvalid);}}>{texts.configure(i.label)}</Button>)}<Button variant="outline" onClick={()=>setEditing({id:crypto.randomUUID(),kind:'tasknotes',label:'TaskNotes',hostId:hosts[0]?.id??'',vaultPath:'',executable:'',projectName:project.name,folders:[],tags:[]})}>{texts.connect}</Button></div>
 {editing&&<div className="space-y-2"><label className="block text-sm">{texts.host}<select className="block w-full border border-border bg-background p-2" value={editing.hostId} onChange={e=>setEditing({...editing,hostId:e.target.value})}>{hosts.map(h=><option key={h.id} value={h.id}>{h.name}</option>)}</select></label>{(['label','vaultPath','executable','projectName'] as const).map(key=><label key={key} className="block text-sm">{texts[key]}<input className="block w-full border border-border bg-background p-2" value={editing[key]} onChange={e=>setEditing({...editing,[key]:e.target.value})}/></label>)}<label className="block text-sm">{texts.folders}<input className="block w-full border border-border bg-background p-2" value={editing.folders.join(', ')} onChange={e=>setEditing({...editing,folders:e.target.value.split(',').map(v=>v.trim()).filter(Boolean)})}/></label><div className="flex gap-2"><Button disabled={busy} onClick={async()=>{setBusy(true);setError('');try{const value=notesConnection.parse(editing);await onSave({...project,integrations:[...(project.integrations??[]).filter(i=>i.id!==value.id),value]});setEditing(null);}catch(e){setError(String(e));}finally{setBusy(false);}}}>{texts.save}</Button><Button variant="outline" onClick={()=>setEditing(null)}>{t.common.cancel}</Button></div></div>}{error&&<p role="alert" className="text-destructive text-sm">{serverText(t,error)}</p>}</section>;
}
