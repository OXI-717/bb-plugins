import {createElement as h,useEffect,useState,useRef} from 'react';
import {experimental_ThreadContextCardRow,experimental_DetailRow,useBbNavigate} from '@get-bb/plugin-sdk/app';
const PLUGIN_ID=typeof __BB_PLUGIN_ID__==='string'?__BB_PLUGIN_ID__:'federation-pilot';
const base=`/api/v1/plugins/${PLUGIN_ID}/http`;
const key=b=>`${b.serverId}/${b.projectId}/${b.threadId}`;
export function previewHref(b){return `${base}/preview?${new URLSearchParams({serverId:b.serverId,projectId:b.projectId,threadId:b.threadId})}`;}
export function threadHref(b){return `/projects/${encodeURIComponent(b.projectId)}/threads/${encodeURIComponent(b.threadId)}`;}
export function navigationHref(b,win=window){
 const transport=win.__federationPilot;
 const server=transport?.state?.servers?.find(s=>s.serverId===b.serverId&&s.projectId===b.projectId);
 return server&&transport.knownRemoteIds?.().includes(b.projectId)&&transport.knownRemoteIds?.().includes(b.threadId)&&!transport.conflicts?.has(b.threadId)?threadHref(b):previewHref(b);
}
async function request(path,options){const response=await fetch(`${base}${path}`,{credentials:'same-origin',...options});const data=await response.json();if(!response.ok)throw Error(data?.error||`Federation unavailable (${response.status})`);return data;}
export function useAttachments(threadId,projectId){
 const [state,setState]=useState({threadId:null,projectId:null,rows:[],eligible:false,error:null});
 const refresh=async signal=>{const data=await request(`/attached?${new URLSearchParams({threadId,projectId})}`,{signal});if(!Array.isArray(data.bindings)||typeof data.eligible!=='boolean')throw Error('Invalid attachment status');if(!signal.aborted)setState({threadId,projectId,rows:data.bindings,eligible:data.eligible,error:null});};
 useEffect(()=>{
  const controller=new AbortController();setState({threadId,projectId,rows:[],eligible:false,error:null});
  const read=()=>{if(threadId&&projectId)void refresh(controller.signal).catch(e=>{if(!controller.signal.aborted)setState(prev=>prev.threadId===threadId&&prev.projectId===projectId&&prev.eligible?{...prev,error:e.message}:{threadId,projectId,rows:[],eligible:false,error:e.message});});};
  read();const timer=setInterval(read,10000);return ()=>{clearInterval(timer);controller.abort();};
 },[threadId,projectId]);
 return {state:state.threadId===threadId&&state.projectId===projectId?state:{rows:[],eligible:false,error:null},refresh};
}
const watchStatus=b=>b.capability==='supported'?'watching':`watch ${b.capability||'unknown'}`;
const description=b=>`${b.serverId} · ${b.alias||b.title||b.threadId} · ${b.status||'unknown'} · ${watchStatus(b)}${b.error?` · ${b.error}`:''}`;
function Picker({threadId,projectId,attached,onAttached}){
 const [servers,setServers]=useState([]),[server,setServer]=useState(''),[rows,setRows]=useState([]),[offset,setOffset]=useState(null),[query,setQuery]=useState(''),[error,setError]=useState(null),[busy,setBusy]=useState(false);
 const controller=useRef(null);
 useEffect(()=>{const abort=new AbortController();void request(`/candidates?${new URLSearchParams({ownerThreadId:threadId,ownerProjectId:projectId})}`,{signal:abort.signal}).then(d=>{if(!Array.isArray(d.servers))throw Error('Invalid candidate servers');if(!abort.signal.aborted){setServers(d.servers);setServer(d.servers[0]?.serverId||'');}}).catch(e=>{if(!abort.signal.aborted)setError(e.message);});return ()=>{abort.abort();controller.current?.abort();};},[threadId,projectId]);
 useEffect(()=>{if(!server)return;controller.current?.abort();const abort=new AbortController();controller.current=abort;setRows([]);setOffset(null);
  const timer=setTimeout(()=>{void request(`/candidates?${new URLSearchParams({ownerThreadId:threadId,ownerProjectId:projectId,serverId:server,offset:'0',q:query})}`,{signal:abort.signal}).then(d=>{if(!Array.isArray(d.threads))throw Error('Invalid candidate page');if(!abort.signal.aborted){setRows(d.threads);setOffset(d.nextOffset);}}).catch(e=>{if(!abort.signal.aborted)setError(e.message);});},180);
  return ()=>{clearTimeout(timer);abort.abort();};},[threadId,projectId,server,query]);
 async function more(){if(offset===null)return;controller.current?.abort();const abort=new AbortController();controller.current=abort;try{const d=await request(`/candidates?${new URLSearchParams({ownerThreadId:threadId,ownerProjectId:projectId,serverId:server,offset:String(offset),q:query})}`,{signal:abort.signal});if(!abort.signal.aborted){setRows(v=>[...v,...d.threads]);setOffset(d.nextOffset);}}catch(e){if(!abort.signal.aborted)setError(e.message);}}
 async function attach(b){setBusy(true);setError(null);try{await request('/attach',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ownerThreadId:threadId,ownerProjectId:projectId,serverId:b.serverId,projectId:b.projectId,threadId:b.threadId})});await onAttached();setRows(v=>v.filter(row=>key(row)!==key(b)));}catch(e){setError(e.message);}finally{setBusy(false);}}
 const shown=rows.filter(b=>!attached.has(key(b)));
 return h('div',{className:'federation-picker'},h('label',null,'Server ',h('select',{value:server,onChange:e=>{setServer(e.target.value);setQuery('');}},servers.map(s=>h('option',{key:s.serverId,value:s.serverId},`${s.label} (${s.serverId})`)))),h('input',{type:'search',placeholder:'Search remote threads',value:query,onChange:e=>setQuery(e.target.value),'aria-label':'Search remote threads'}),error&&h('p',{role:'alert'},error),h('div',{className:'federation-candidates'},shown.map(b=>h('button',{type:'button',key:key(b),disabled:busy,onClick:()=>attach(b),title:b.title||b.threadId},`${b.title||b.threadId} · ${b.status||'unknown'}`))),offset!==null&&h('button',{type:'button',onClick:more},'More'));
}
function Attachments({threadId,projectId,kind}){
 const {state,refresh}=useAttachments(threadId,projectId),[open,setOpen]=useState(false),[error,setError]=useState(null),[busy,setBusy]=useState(null),controller=useRef(null);
 const navigate=useBbNavigate();
 useEffect(()=>{setOpen(false);setError(null);setBusy(null);return ()=>controller.current?.abort();},[threadId,projectId]);
 if(!state.eligible)return null;
 const row=(label,child,props={})=>kind==='card'?h(experimental_ThreadContextCardRow,{icon:'Network',label,action:child,...props}):h(experimental_DetailRow,{label,icon:'Network',key:props.key},child);
 const openThread=b=>{const href=navigationHref(b);if(href===previewHref(b))window.open(href,'_blank','noopener,noreferrer');else navigate.toThread(b.threadId);};
 async function detach(b,e){e.stopPropagation();e.preventDefault();setBusy(key(b));setError(null);const abort=new AbortController();controller.current=abort;try{const result=await request('/detach',{method:'POST',headers:{'content-type':'application/json'},signal:abort.signal,body:JSON.stringify({ownerThreadId:threadId,ownerProjectId:projectId,serverId:b.serverId,projectId:b.projectId,threadId:b.threadId})});if(!result.detached)throw Error('Binding was already removed');await refresh(abort.signal);}catch(err){if(!abort.signal.aborted)setError(err.message);}finally{if(!abort.signal.aborted)setBusy(null);}}
 return h('div',{className:'federation-attachments'},row('Remote threads',h('button',{type:'button',onClick:()=>setOpen(v=>!v)},open?'Close':'+ Привязать')),state.rows.map(b=>row(kind==='card'?description(b):h('button',{type:'button',onClick:()=>openThread(b),title:description(b)},description(b)),h('button',{type:'button','aria-label':`Detach ${b.alias||b.title||b.threadId}`,disabled:busy===key(b),onClick:e=>detach(b,e)},'×'),{key:key(b),trailing:watchStatus(b),title:description(b),onClick:()=>openThread(b)})),(error||state.error)&&h('p',{role:'alert'},error||state.error),open&&h(Picker,{threadId,projectId,attached:new Set(state.rows.map(key)),onAttached:()=>refresh(new AbortController().signal)}));
}
export function FederationCardRows(props){return h(Attachments,{...props,kind:'card'});}
export function FederationInfoRows(props){return h(Attachments,{...props,kind:'info'});}
