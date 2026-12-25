import {useEffect,useState} from 'react';
import {useRpc} from '@get-bb/plugin-sdk/app';
import {Button} from './components/ui/button';
import {serverText} from './server-text';
import {useCopy} from './use-copy';
import {WorkActions} from './work-actions';
import type {controlContract,Target,Snapshot} from './control-contract';

function Check({projectId,action}:Target){
  const t=useCopy(),texts=t.control;
  const rpc=useRpc<typeof controlContract>();
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [busy,setBusy]=useState(true);
  useEffect(()=>{
    let live=true;
    rpc.call('controlStatus',{projectId,action}).then(s=>{if(live)setSnapshot(s);},
      ()=>{if(live)setSnapshot({unavailable:true,last:null});}).finally(()=>{if(live)setBusy(false);});
    return ()=>{live=false;};
  },[projectId,action,rpc]);
  async function check(){
    setBusy(true);
    try {setSnapshot(await rpc.call('controlCheck',{projectId,action}));}
    catch {setSnapshot(old=>({unavailable:true,last:old?.last??null}));}
    finally {setBusy(false);}
  }
  const last=snapshot?.last;
  const label=snapshot?.unavailable?texts.unavailable:last?last.reading.state==='ok'?texts.ok:texts.attention:texts.none;
  return <div className="space-y-2">
    <span role="status" className="rounded border border-border px-2 py-1 text-xs">{label}</span>
    {last&&<p className="text-sm text-muted-foreground">{texts.last} · <time dateTime={new Date(last.at).toISOString()}>{new Date(last.at).toLocaleString(t.locale)}</time> · {serverText(t,last.reading.summary)} · {last.reading.revision.slice(0,12)}</p>}
    <Button size="sm" variant="outline" disabled={busy} onClick={()=>void check()}>{texts.check}</Button>
  </div>;
}

export function ControlPanel({projectId,memoryEnabled}:{projectId:string;memoryEnabled:boolean}){
  const t=useCopy(),texts=t.control;
  const [ruleSkill,setRuleSkill]=useState<'oxi-ctx-migrate-rules'|'oxi-ctx-promote-rule'>('oxi-ctx-migrate-rules');
  const rows=[
    {id:'rules',title:texts.rules,effect:texts.rulesHelp,skill:ruleSkill},
    {id:'memory',title:texts.memory,effect:texts.memoryHelp,skill:'oxi-memory-review'},
    {id:'review',title:texts.review,effect:texts.reviewHelp,skill:'oxi-review'}
  ] as const;
  return <div className="space-y-3 p-3">{rows.map(row=><section key={row.id} className="space-y-3 rounded-lg border border-border bg-card p-3">
    <h3 className="font-medium">{row.title}</h3><p className="text-sm">{row.effect}</p>
    {row.id==='review'?<span className="rounded border border-border px-2 text-xs">{texts.onRequest}</span>:
      <Check key={projectId+row.id} projectId={projectId} action={row.id}/>}
    {row.id==='rules'&&<label className="block text-sm">{texts.threadAction} <select value={ruleSkill} onChange={e=>setRuleSkill(e.target.value==='oxi-ctx-promote-rule'?'oxi-ctx-promote-rule':'oxi-ctx-migrate-rules')}>
      <option value="oxi-ctx-migrate-rules">{texts.fixImports}</option><option value="oxi-ctx-promote-rule">{texts.promoteRule}</option>
    </select></label>}
    {row.id==='memory'&&!memoryEnabled?<div><Button size="sm" disabled>{t.work.prepare}</Button><p className="text-xs text-muted-foreground">{texts.connectMemory}</p></div>:<WorkActions key={projectId+row.skill} reference={{projectId,source:'control',kind:'skill',locator:row.skill}}/>}
  </section>)}</div>;
}
