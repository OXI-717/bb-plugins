import {useEffect,useRef,useState} from 'react';
import {z} from 'zod';
import {Button} from './ui/components/ui/button';
import {useCopy} from './use-copy';

export function AccountEmailForm({email,save,onUnsavedChange}:{email:string|null;save:(email:string|null,expectedEmail:string|null)=>Promise<void>;onUnsavedChange:(value:boolean)=>void}){
 const t=useCopy();
 const [draft,setDraft]=useState(email??'');const [baseline,setBaseline]=useState(email);
 const [pending,setPending]=useState(false);const [error,setError]=useState<'invalid'|'saveError'|null>(null);const live=useRef(true);
 useEffect(()=>{live.current=true;return ()=>{live.current=false;};},[]);
 const dirty=draft!==(baseline??'');
 useEffect(()=>{onUnsavedChange(dirty||pending);},[dirty,pending,onUnsavedChange]);
 useEffect(()=>{if(!dirty&&!pending){setBaseline(email);setDraft(email??'');}},[email]);
 const submit=async()=>{
  const parsed=z.string().trim().email().max(254).nullable().safeParse(draft.trim()||null);
  if(!parsed.success){setError('invalid');return;}
  setPending(true);setError(null);
  try{await save(parsed.data,baseline);if(live.current){setBaseline(parsed.data);setDraft(parsed.data??'');}}
  catch{if(live.current)setError('saveError');}
  finally{if(live.current)setPending(false);}
 };
 return <section className="pool-settings-section" aria-label={t.email.label}>
  <label className="pool-settings-field">{t.email.label}
   <input aria-label={t.email.label} className="pool-settings-control" type="email" value={draft} maxLength={254} disabled={pending} onChange={e=>setDraft(e.target.value)}/>
  </label>
  <p className="pool-settings-help">{t.email.help}</p>
  <div className="pool-settings-footer">
  <Button size="sm" variant="outline" disabled={!dirty||pending} onClick={()=>void submit()}>{pending?t.common.savingPlural:t.email.save}</Button>
  <Button size="sm" variant="ghost" disabled={pending||(!dirty&&baseline===email)} onClick={()=>{setBaseline(email);setDraft(email??'');setError(null);}}>{t.common.reset}</Button>
  </div>
  {error&&<p role="alert" className="pool-settings-error">{t.email[error]}</p>}
 </section>;
}
