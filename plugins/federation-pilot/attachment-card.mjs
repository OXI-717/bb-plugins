import {createElement as h,useEffect,useState} from 'react';
const PLUGIN_ID=typeof __BB_PLUGIN_ID__==='string'?__BB_PLUGIN_ID__:'federation-pilot';
const base=`/api/v1/plugins/${PLUGIN_ID}/http`;
export function previewHref(b){
 const q=new URLSearchParams({serverId:b.serverId,projectId:b.projectId,threadId:b.threadId});
 return `${base}/preview?${q}`;
}
export function useAttachments(threadId){
 const [rows,setRows]=useState([]);
 useEffect(()=>{
  let live=true;const controller=new AbortController();
  const read=async()=>{try{const r=await fetch(`${base}/attached?threadId=${encodeURIComponent(threadId)}`,{signal:controller.signal,headers:{accept:'application/json'}});if(!r.ok)throw Error('unavailable');const data=await r.json();if(live)setRows(Array.isArray(data.bindings)?data.bindings:[]);}catch{if(live)setRows([]);}};
  void read();const timer=setInterval(read,10000);
  return ()=>{live=false;clearInterval(timer);controller.abort();};
 },[threadId]);return rows;
}
function title(b){return `${b.alias||b.title||b.threadId} · ${b.status}`;}
function row(b,kind){
 const href=previewHref(b);
 return h('div',{key:`${b.serverId}/${b.projectId}/${b.threadId}`,style:{borderTop:'1px solid var(--border, #435262)',padding:'8px 0',overflowWrap:'anywhere'}},
  h('a',{href,target:'_blank',rel:'noopener noreferrer',style:{color:'inherit',textDecoration:'underline'},'aria-label':`Open read-only preview for ${b.serverId} / ${b.projectId} / ${b.threadId}`},`${kind==='card'?'Remote · ':''}${b.serverId} / ${b.projectId}`),
  h('div',{style:{fontSize:'0.85em',opacity:0.75}},title(b)));
}
export function FederationCardRows({threadId}){
 const rows=useAttachments(threadId);
 return rows.map(b=>row(b,'card'));
}
export function FederationInfoRows({threadId}){
 const rows=useAttachments(threadId);
 return rows.map(b=>row(b,'info'));
}
