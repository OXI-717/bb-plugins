import {createElement as h,useEffect,useState,useRef} from 'react';
import {experimental_ThreadContextCardRow,experimental_DetailRow,useBbNavigate} from '@get-bb/plugin-sdk/app';
import {copy,threadStatusText,translateServerText} from './copy.ts';
import {useCopy,useUiLanguage} from './use-copy.mjs';
const PLUGIN_ID=typeof __BB_PLUGIN_ID__==='string'?__BB_PLUGIN_ID__:'federation-pilot';
const base=`/api/v1/plugins/${PLUGIN_ID}/http`;
const key=b=>`${b.serverId}/${b.projectId}/${b.threadId}`;
async function request(path,options){const response=await fetch(`${base}${path}`,{credentials:'same-origin',...options});const data=await response.json();if(!response.ok){const error=Error(data?.error||copy.en.serverErrors.federationUnavailable(String(response.status)));error.status=response.status;throw error;}return data;}
export function useAttachments(threadId,projectId){
 const [state,setState]=useState({threadId:null,projectId:null,rows:[],eligible:false,error:null});
 const owner=useRef(null),mounted=useRef(true);
 const ownerKey=`${threadId}/${projectId}`;owner.current=ownerKey;
 const refresh=async signal=>{const activeSignal=signal??new AbortController().signal;const data=await request(`/attached?${new URLSearchParams({threadId,projectId})}`,{signal:activeSignal});if(!Array.isArray(data.bindings)||typeof data.eligible!=='boolean')throw Error(copy.en.serverErrors.invalidAttachmentStatus);if(!activeSignal.aborted&&mounted.current&&owner.current===ownerKey)setState({threadId,projectId,rows:data.bindings,eligible:data.eligible,error:null});};
 useEffect(()=>{
  mounted.current=true;const controller=new AbortController();setState({threadId,projectId,rows:[],eligible:false,error:null});
  const read=()=>{if(threadId&&projectId)void refresh(controller.signal).catch(e=>{if(!controller.signal.aborted&&mounted.current&&owner.current===ownerKey)setState({threadId,projectId,rows:[],eligible:false,error:e.status===403||e.status===404?null:e.message});});};
  read();const timer=setInterval(read,10000);return ()=>{clearInterval(timer);controller.abort();mounted.current=false;};
 },[threadId,projectId]);
 return {state:state.threadId===threadId&&state.projectId===projectId?state:{rows:[],eligible:false,error:null},refresh};
}
// Only supported bindings are watched; other capability values are internal codes.
const watchStatus=(t,b)=>b.capability==='supported'?t.attachments.watching:t.attachments.notWatching;
const description=(t,b)=>`${b.serverId} · ${b.alias||b.title||b.threadId} · ${threadStatusText(t,b.status)} · ${watchStatus(t,b)}${b.error?` · ${b.error}`:''}`;
function Picker({threadId,projectId,attached,onAttached}){
 const t=useCopy();
 const [servers,setServers]=useState([]),[server,setServer]=useState(''),[rows,setRows]=useState([]),[offset,setOffset]=useState(null),[query,setQuery]=useState(''),[error,setError]=useState(null),[busy,setBusy]=useState(false),[limitReached,setLimitReached]=useState(false);
 const controller=useRef(null),mutation=useRef(null),attachPending=useRef(false),mounted=useRef(true);
 useEffect(()=>{mounted.current=true;const abort=new AbortController();void request(`/candidates?${new URLSearchParams({ownerThreadId:threadId,ownerProjectId:projectId})}`,{signal:abort.signal}).then(d=>{if(!Array.isArray(d.servers))throw Error(copy.en.serverErrors.invalidCandidateServers);if(!abort.signal.aborted&&mounted.current){setServers(d.servers);setServer(d.servers[0]?.serverId||'');}}).catch(e=>{if(!abort.signal.aborted&&mounted.current)setError(e.message);});return ()=>{mounted.current=false;abort.abort();controller.current?.abort();mutation.current?.abort();};},[threadId,projectId]);
 useEffect(()=>{if(!server)return;controller.current?.abort();const abort=new AbortController();controller.current=abort;setRows([]);setOffset(null);setLimitReached(false);setError(null);
  const timer=setTimeout(()=>{void request(`/candidates?${new URLSearchParams({ownerThreadId:threadId,ownerProjectId:projectId,serverId:server,offset:'0',q:query})}`,{signal:abort.signal}).then(d=>{if(!Array.isArray(d.threads))throw Error(copy.en.serverErrors.invalidCandidatePage);if(!abort.signal.aborted&&mounted.current){setRows(d.threads);setOffset(d.nextOffset);setLimitReached(d.limitReached===true);}}).catch(e=>{if(!abort.signal.aborted&&mounted.current)setError(e.message);});},180);
  return ()=>{clearTimeout(timer);abort.abort();};},[threadId,projectId,server,query]);
 async function more(){if(offset===null)return;controller.current?.abort();const abort=new AbortController();controller.current=abort;try{const d=await request(`/candidates?${new URLSearchParams({ownerThreadId:threadId,ownerProjectId:projectId,serverId:server,offset:String(offset),q:query})}`,{signal:abort.signal});if(!abort.signal.aborted&&mounted.current){setRows(v=>[...v,...d.threads]);setOffset(d.nextOffset);setLimitReached(d.limitReached===true);}}catch(e){if(!abort.signal.aborted&&mounted.current)setError(e.message);}}
 async function attach(b){if(attachPending.current)return;attachPending.current=true;const abort=new AbortController();mutation.current=abort;setBusy(true);setError(null);try{await request('/attach',{method:'POST',headers:{'content-type':'application/json'},signal:abort.signal,body:JSON.stringify({ownerThreadId:threadId,ownerProjectId:projectId,serverId:b.serverId,projectId:b.projectId,threadId:b.threadId})});if(!mounted.current||abort.signal.aborted)return;await onAttached(abort.signal);if(mounted.current&&!abort.signal.aborted)setRows(v=>v.filter(row=>key(row)!==key(b)));}catch(e){if(mounted.current&&!abort.signal.aborted)setError(e.message);}finally{attachPending.current=false;if(mounted.current&&!abort.signal.aborted)setBusy(false);}}
 const shown=rows.filter(b=>!attached.has(key(b)));
 return h('div',{className:'federation-picker'},h('label',{className:'federation-field'},t.attachments.server,h('select',{value:server,onChange:e=>{setServer(e.target.value);setQuery('');}},servers.map(s=>h('option',{key:s.serverId,value:s.serverId},`${s.label} (${s.serverId})`)))),h('input',{type:'search',placeholder:t.attachments.searchPlaceholder,value:query,onChange:e=>setQuery(e.target.value),'aria-label':t.attachments.searchPlaceholder}),error&&h('p',{className:'federation-error',role:'alert'},translateServerText(t,error)),h('div',{className:'federation-candidates'},shown.map(b=>h('button',{type:'button',key:key(b),disabled:busy,onClick:()=>attach(b),title:b.title||b.threadId},`${b.title||b.threadId} · ${threadStatusText(t,b.status)}`))),offset!==null&&h('button',{type:'button',className:'federation-more',onClick:more},t.attachments.more),limitReached&&h('p',{className:'federation-note'},t.attachments.limitReached));
}
function Attachments({threadId,projectId,kind}){
 const language=useUiLanguage(),t=useCopy();
 const {state,refresh}=useAttachments(threadId,projectId),[open,setOpen]=useState(false),[error,setError]=useState(null),[busy,setBusy]=useState(null),controller=useRef(null),detachPending=useRef(false),owner=useRef(null),mounted=useRef(true);
 const ownerKey=`${threadId}/${projectId}`;owner.current=ownerKey;
 const navigate=useBbNavigate();
 const navigation=useRef(null), bindings=useRef([]);
 bindings.current=state.rows;
 useEffect(()=>{mounted.current=true;setOpen(false);setError(null);setBusy(null);return ()=>{mounted.current=false;controller.current?.abort();navigation.current?.abort();detachPending.current=false;};},[threadId,projectId]);
 const row=(label,child,props={})=>kind==='card'?h(experimental_ThreadContextCardRow,{icon:'Globe',label,action:child,...props}):h(experimental_DetailRow,{label,icon:'Globe',key:props.key},child);
 if(!state.eligible)return state.error?row(t.attachments.rowLabel,h('span',{className:'federation-error',role:'alert',lang:language},t.attachments.unavailable(translateServerText(t,state.error)))):null;
 async function openThread(binding) {
  if(detachPending.current)return;
  navigation.current?.abort();
  const controller = new AbortController();
  navigation.current = controller;
  const transport = window.__federationPilot;
  setError(null);
  try {
   const verified = await transport?.ensureRemoteThread?.(binding, controller.signal);
   if (controller.signal.aborted || owner.current !== ownerKey || detachPending.current ||
       !bindings.current.some(row => key(row) === key(binding) && row.bindingEpoch === binding.bindingEpoch)) return;
   if (!verified || window.__federationPilot !== transport || !transport.ownsRemoteThread(binding))
    throw Error('unverified');
   await navigate.toThread(binding.threadId);
  } catch {
   if (!controller.signal.aborted && owner.current === ownerKey)
    setError(copy.en.attachments.cannotOpen);
  }
 }
 async function detach(b,e){e.stopPropagation();e.preventDefault();if(detachPending.current)return;navigation.current?.abort();detachPending.current=true;setBusy(key(b));setError(null);const abort=new AbortController();controller.current=abort;try{const result=await request('/detach',{method:'POST',headers:{'content-type':'application/json'},signal:abort.signal,body:JSON.stringify({ownerThreadId:threadId,ownerProjectId:projectId,serverId:b.serverId,projectId:b.projectId,threadId:b.threadId,...(b.bindingEpoch?{bindingEpoch:b.bindingEpoch}:{})})});if(!mounted.current||abort.signal.aborted||owner.current!==ownerKey)return;if(!result.detached)throw Error(copy.en.serverErrors.bindingAlreadyRemoved);await refresh(abort.signal);}catch(err){if(mounted.current&&!abort.signal.aborted&&owner.current===ownerKey)setError(err.message);}finally{detachPending.current=false;if(mounted.current&&!abort.signal.aborted&&owner.current===ownerKey)setBusy(null);}}
 return h('div',{className:kind==='info'?'federation-attachments federation-info':'federation-attachments',lang:language},row(t.attachments.rowLabel,h('button',{type:'button',className:'federation-toggle','aria-expanded':open,'data-state':open?'open':'closed',onClick:()=>setOpen(v=>!v)},open?t.attachments.close:t.attachments.attach)),state.rows.map(b=>{const text=description(t,b);return row(kind==='card'?text:h('button',{type:'button',className:'federation-open',onClick:()=>openThread(b),title:text},text),h('button',{type:'button',className:'federation-detach','aria-label':t.attachments.detachLabel(b.alias||b.title||b.threadId),disabled:busy===key(b),onClick:e=>detach(b,e)},'×'),{key:key(b),trailing:watchStatus(t,b),title:text,onClick:()=>openThread(b)});}),(error||state.error)&&h('p',{className:'federation-error',role:'alert'},translateServerText(t,error||state.error)),open&&h(Picker,{key:ownerKey,threadId,projectId,attached:new Set(state.rows.map(key)),onAttached:refresh}));
}
export function FederationCardRows(props){return h(Attachments,{...props,kind:'card'});}
export function FederationInfoRows(props){return h(Attachments,{...props,kind:'info'});}
