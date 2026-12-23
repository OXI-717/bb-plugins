import { useState, useEffect, useRef, useCallback } from 'react';
import { definePluginApp, useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type {Plan} from './intake.js';
import type {deliveryContract} from './server.js';
export function queueSubmission(queue:{current:Promise<void>},send:()=>Promise<void>) {
    queue.current=queue.current.then(send).catch(()=>{});
    return queue.current;
}
export async function submitCredential(submit:PluginPendingInteractionProps['submit'],value:Parameters<PluginPendingInteractionProps['submit']>[0],report?:(phase:'submit-started'|'submit-failed')=>void) {
    try {report?.('submit-started');} catch { /* Diagnostics never block submission. */ }
    try {await submit(value);}
    catch(error) {try {report?.('submit-failed');} catch {} throw error;}
}
export function CredentialForm({interaction,submit,cancel,reportDelivery,reportSubmission}: PluginPendingInteractionProps & {reportDelivery?:(visible:boolean)=>void;reportSubmission?:(phase:'submit-started'|'submit-failed')=>void}) {
            const [password, setPassword] = useState('');
            const [values,setValues]=useState<string[]>([]);
            const [busy, setBusy] = useState(false);
            const [failed, setFailed] = useState(false);
            const formRef=useRef<HTMLFormElement>(null);
            useEffect(()=>{
                const element=formRef.current;
                if(!element||!reportDelivery)return;
                const report=reportDelivery;
                report(false);
                const observer=new IntersectionObserver(entries=>report(entries.some(x=>x.isIntersecting)&&document.visibilityState==='visible'));
                observer.observe(element);
                const changed=()=>{const r=element.getBoundingClientRect();report(document.visibilityState==='visible'&&r.width>0&&r.height>0&&r.bottom>0&&r.top<window.innerHeight);};
                document.addEventListener('visibilitychange',changed);
                return ()=>{observer.disconnect();document.removeEventListener('visibilitychange',changed);};
            },[reportDelivery,interaction.id,interaction.threadId]);
            const payload = interaction.payload as {
                mode: string;
                title: string;
                username?: string;
                fields?:Plan['fields'];
                category?:Plan['category'];
                profile: string;
                projectId: string;
                projectName: string;
                threadId: string;
                threadName: string;
                label: string;
                hostId: string;
                hostLabel: string;
                vaultId: string;
                vaultLabel: string;
                purpose: string;
                secrets: {variable?: string; reference?: string; item?: string; field?: string}[];
            };
            const storing = payload.mode === 'store';
            const fields=storing ? payload.fields : undefined;
            const clear=()=>{setPassword('');setValues([]);};
            const ready=fields ? fields.length>0 && fields.every((_,i)=>!!values[i]) : !!password;
            return <form ref={formRef} onSubmit={async (e) => { e.preventDefault(); if(busy || (storing && !ready))return; setBusy(true); setFailed(false); try {
                await submitCredential(submit,fields ? {values,fields,category:payload.category!} : storing ? { password } : { approved: true },reportSubmission);
                clear();
            }
            catch {
                setFailed(true);
            }
            finally {
                setBusy(false);
            } }} className="oxi-op-form" style={{ padding: 16, display: 'grid', gap: 12, overflowWrap: 'anywhere', fontSize: 14, lineHeight: 1.5 }}>
   <style>{`
     .oxi-op-form button { font: inherit; font-weight: 500; min-height: 40px; padding: 8px 16px; border-radius: 8px; border: 1px solid var(--input, #52525b); cursor: pointer; transition: opacity .15s, background-color .15s; }
     .oxi-op-form button[type=submit] { color: var(--background, #18181b); background: var(--foreground, #fafafa); border-color: transparent; }
     .oxi-op-form button[type=button] { color: inherit; background: transparent; }
     .oxi-op-form button:hover:not(:disabled) { opacity: .85; }
     .oxi-op-form button:disabled { opacity: .45; cursor: not-allowed; }
     .oxi-op-form button:focus-visible, .oxi-op-form input:focus-visible { outline: 2px solid var(--ring, #a1a1aa); outline-offset: 3px; }
     .oxi-op-form textarea { -webkit-text-security: disc; resize: vertical; }
     .oxi-op-form input, .oxi-op-form textarea { font: inherit; color: inherit; background: var(--background, #18181b); border: 1px solid var(--input, #52525b); border-radius: 8px; min-height: 40px; margin-top: 6px; }
     .oxi-op-form summary { cursor: pointer; }
   `}</style>
   <strong>{fields ? 'Сохранить '+payload.category : storing ? 'Сохранить пароль' : 'Разрешить использование секрета'}: {payload.title}</strong>
   <span>Проект сессии: {payload.projectName}</span>
   <span>Сессия: {payload.threadName}</span>
   <span>Доступ: {payload.label}</span>
   <span style={{whiteSpace: 'pre-wrap'}}>Цель: {payload.purpose}</span>
   <div>{payload.secrets.map((secret, index) => <div key={index}>Запись: {secret.item}. Поле: {secret.field}.</div>)}</div>
   <span>Машина: {payload.hostLabel}. Сейф: {payload.vaultLabel}.</span>
   <details><summary>Технические сведения</summary><div>Проект ID: {payload.projectId}<br/>Сессия ID: {payload.threadId}<br/>Профиль: {payload.profile}<br/>Машина ID: {payload.hostId}<br/>Сейф ID: {payload.vaultId}{payload.secrets.filter(x => x.reference).map((secret, index) => <div key={index}>{secret.variable}: <code>{secret.reference}</code></div>)}</div></details>
   {fields && <>
     <span>Значения передаются через сервер BB на выбранную машину. В истории разговора они не сохраняются.</span>
     {fields.map((field,i)=>{
       const props={autoComplete:'new-password',required:true,disabled:busy,maxLength:16000,
         value:values[i]??'',style:{display:'block',width:'100%',boxSizing:'border-box' as const,padding:8},
         onChange:(event:React.ChangeEvent<HTMLInputElement|HTMLTextAreaElement>)=>{
           const value=event.target.value;
           setValues(old=>fields.map((_,j)=>i===j?value:old[j]??''));
         }};
       return <label key={field.id}>{field.section && field.section+' / '}{field.id}
         {field.id==='notesPlain'?<textarea {...props} rows={4} spellCheck={false}/>:<input {...props} type="password"/>}
       </label>;
     })}
   </>}
   {storing && !fields && <><span>Учётная запись: {payload.username || 'не указана'}. Пароль передаётся через сервер BB на выбранную машину и не включается в историю разговора.</span><label>Пароль<input type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} required disabled={busy} style={{ display: 'block', width: '100%', boxSizing: 'border-box', padding: 8 }}/></label></>}
   <span>Разрешение действует на эту операцию плагина. Окно 1Password отдельно разрешает доступ CLI к аккаунту.</span>
   {failed && <span role="alert">Не удалось отправить. Повторите попытку.</span>}
   <div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}><button type="submit" disabled={busy || (storing && !ready)}>{busy ? 'Отправка…' : storing ? 'Сохранить и проверить' : 'Разрешить эту операцию'}</button><button type="button" onClick={() => { clear(); cancel(); }} disabled={busy}>Отмена</button></div>
  </form>;
}
export default definePluginApp(app=>{
 app.slots.pendingInteraction({id:'credential',component:function Credential(props){
  const rpc=useRpc<typeof deliveryContract>();
  const submissionQueue=useRef(Promise.resolve());
  const report=useCallback((visible:boolean,phase?:'submit-started'|'submit-failed')=>rpc.call('formReceipt',{threadId:props.interaction.threadId,interactionId:props.interaction.id,visible,...(phase?{phase}:{}),...(typeof (props.interaction.payload as {formRequestId?:unknown}).formRequestId==='string'?{formRequestId:(props.interaction.payload as {formRequestId:string}).formRequestId}:{})}).then(()=>{}).catch(()=>{}),[rpc,props.interaction.id,props.interaction.threadId]);
  const submission=useCallback((phase:'submit-started'|'submit-failed')=>{void queueSubmission(submissionQueue,()=>report(document.visibilityState==='visible',phase));},[report]);
  return <CredentialForm key={props.interaction.id} {...props} reportDelivery={report} reportSubmission={submission}/>;
 }});
});
