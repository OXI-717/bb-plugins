import {useEffect,useRef,useState} from 'react';
import {useRpc} from '@get-bb/plugin-sdk/app';
import type {z} from 'zod';
import {memoryContract,type memoryStateSchema} from './memory-contract';
import {Button} from './components/ui/button';
import {copy} from './copy';
import {serverText} from './server-text';
import {useCopy} from './use-copy';
type State=z.infer<typeof memoryStateSchema>;
// Kept in Russian, like the answers of the server; see `messages` in copy.ts.
const said=copy.ru.messages;
const failures:Record<string,string>={conflict:said.memoryChanged,'catalog-unavailable':said.memoryCatalog,'invalid-code':said.memoryNoCode,'invalid-mapping':said.memoryDamaged,'project-missing':said.memoryNoProject,'save-failed':said.memoryNotSaved};
export function MemorySettings({projectId}:{projectId:string}) {return <MemoryEditor key={projectId} projectId={projectId}/>;}
function MemoryEditor({projectId}:{projectId:string}) {
 const t=useCopy(),texts=t.memory;
 const rpc=useRpc<typeof memoryContract>();
 const mounted=useRef(true);useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
 const [state,setState]=useState<State|null>(null),[selection,setSelection]=useState('unselected'),[busy,setBusy]=useState(true),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const apply=(next:State)=>{setState(next);setSelection(next.binding.mode==='project'?`code:${next.binding.code}`:next.binding.mode);};
 useEffect(()=>{let live=true;setState(null);setError('');setNotice('');setBusy(true);rpc.call('memoryInspect',{projectId}).then(next=>{if(live)apply(next);},()=>{if(live)setError(said.memoryPluginOff);}).finally(()=>{if(live)setBusy(false);});return()=>{live=false;};},[rpc,projectId]);
 async function refresh(){setBusy(true);setError('');setNotice('');try{const next=await rpc.call('memoryInspect',{projectId});if(!mounted.current)return;apply(next);if(next.catalogAvailable)setNotice(said.memorySynced);else setError(said.memoryNotSynced);}catch{if(mounted.current){setState(null);setError(said.memoryPluginGone);}}finally{if(mounted.current)setBusy(false);}}
 async function save(){if(!state)return;setBusy(true);setError('');setNotice('');try{
  const binding=selection.startsWith('code:')?{mode:'project' as const,code:selection.slice(5)}:{mode:selection as 'unselected'|'not-applicable'|'ambiguous',code:null};
  const result=await rpc.call('memorySave',{projectId,binding,mappingRevision:state.mappingRevision,catalogRevision:state.catalogRevision});
  if(!mounted.current)return;
  if(!result.ok){setError(failures[result.reason]??said.memoryNotSaved);return;}
  const next=await rpc.call('memoryInspect',{projectId});if(!mounted.current)return;apply(next);setNotice(said.memorySaved);
 }catch{if(mounted.current)setError(said.memoryUnverified);}finally{if(mounted.current)setBusy(false);}}
 return <section className="rounded border border-border p-3 space-y-3" aria-label={texts.title}>
  <h3 className="font-semibold">{texts.title}</h3>
  <p className="text-sm text-muted-foreground">{texts.help}</p>
  {busy&&<p role="status">{t.common.loading}</p>}{error&&<p role="alert">{serverText(t,error)}</p>}{notice&&<p role="status">{serverText(t,notice)}</p>}
  {state&&<><p>{texts.status[state.status]}</p>{!state.catalogAvailable&&state.status!=='catalog-unavailable'&&<p role="alert">{texts.catalogUnavailable}</p>}
   {state.binding.code&&<p>{texts.code} <strong>{state.binding.code}</strong></p>}
   {state.access==='timeout'&&<p role="alert">{texts.timeout}</p>}
   {state.access==='unavailable'&&<p role="alert">{texts.unavailable}</p>}
   {(state.access==='available'||state.access==='denied')&&<p>{texts.access(state.read,state.add,state.automatic)}</p>}
   <label className="block text-sm">{texts.project}<select className="block mt-1 max-w-full rounded border border-border bg-background p-2" aria-label={texts.projectLabel} value={selection} disabled={busy||state.status==='invalid-mapping'} onChange={e=>{setSelection(e.target.value);setNotice('');}}>
    <option value="unselected">{texts.optionUnselected}</option><option value="not-applicable">{texts.optionNotApplicable}</option><option value="ambiguous">{texts.optionAmbiguous}</option>
    {state.binding.code&&!state.catalog.some(p=>p.code===state.binding.code)&&<option value={`code:${state.binding.code}`} disabled>{texts.optionMissing(state.binding.code)}</option>}
    {state.catalog.map(p=><option key={p.code} value={`code:${p.code}`}>{p.label===p.code?p.code:`${p.label} (${p.code})`}</option>)}
   </select></label>
   <Button size="sm" className="mr-2" disabled={busy||state.status==='invalid-mapping'||(selection.startsWith('code:')&&!state.catalog.some(p=>`code:${p.code}`===selection))} onClick={()=>void save()}>{texts.save}</Button>
  </>}
  <Button size="sm" variant="outline" disabled={busy} onClick={()=>void refresh()}>{texts.sync}</Button>
  <p className="text-sm text-muted-foreground">{texts.syncHelp}</p>
 </section>;
}
