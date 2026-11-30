import {createElement as h,useEffect,useState} from 'react';
import {experimental_ThreadContextCardRow,experimental_DetailRow} from '@get-bb/plugin-sdk/app';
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
function open(b){window.open(previewHref(b),'_blank','noopener,noreferrer');}
export function FederationCardRows({threadId}){
 const rows=useAttachments(threadId);
 return rows.map(b=>h(experimental_ThreadContextCardRow,{key:`${b.serverId}/${b.projectId}/${b.threadId}`,icon:'Network',label:`${b.serverId} / ${b.projectId}`,trailing:title(b),title:`${b.serverId} / ${b.projectId} / ${b.threadId} · ${title(b)}`,onClick:()=>open(b)}));
}
export function FederationInfoRows({threadId}){
 const rows=useAttachments(threadId);
 return rows.map(b=>h(experimental_DetailRow,{key:`${b.serverId}/${b.projectId}/${b.threadId}`,label:`Remote · ${b.serverId} / ${b.projectId}`},h('a',{href:previewHref(b),target:'_blank',rel:'noopener noreferrer'},title(b))));
}
