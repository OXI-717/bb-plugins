import {createElement as h,useEffect,useState} from 'react';
import {experimental_ThreadContextCardRow,experimental_DetailRow} from '@get-bb/plugin-sdk/app';
const PLUGIN_ID=typeof __BB_PLUGIN_ID__==='string'?__BB_PLUGIN_ID__:'federation-pilot';
const base=`/api/v1/plugins/${PLUGIN_ID}/http`;
export function previewHref(b){
 const q=new URLSearchParams({serverId:b.serverId,projectId:b.projectId,threadId:b.threadId});
 return `${base}/preview?${q}`;
}
export function useAttachments(threadId){
 const [state,setState]=useState({threadId:null,rows:[],error:null});
 useEffect(()=>{
  let live=true;const controller=new AbortController();
  setState({threadId,rows:[],error:null});
  const read=async()=>{try{
   const r=await fetch(`${base}/attached?threadId=${encodeURIComponent(threadId)}`,{signal:controller.signal,headers:{accept:'application/json'}});
   if(!r.ok)throw Error(`Attachment status unavailable (${r.status})`);
   const data=await r.json();if(!Array.isArray(data.bindings))throw Error('Invalid attachment status');
   if(live)setState({threadId,rows:data.bindings,error:null});
  }catch(e){if(live)setState({threadId,rows:[],error:e.message||'Attachment status unavailable'});}};
  if(threadId)void read();const timer=setInterval(()=>{if(threadId)void read();},10000);
  return ()=>{live=false;clearInterval(timer);controller.abort();};
 },[threadId]);
 return state.threadId===threadId?state:{threadId,rows:[],error:null};
}
function watchStatus(b){
 if(b.capability==='supported')return 'watching';
 if(b.capability==='watch-unsupported'||b.capability==='unsupported')return 'watch unsupported';
 if(b.capability==='unknown')return 'watch unknown';
 if(b.capability==='disabled')return 'watch disabled';
 return `watch ${b.capability||'unknown'}`;
}
function description(b){return `${b.alias||b.title||b.threadId} · ${b.status||'unknown'} · ${watchStatus(b)}${b.error?` · ${b.error}`:''}`;}
function openPreview(b){window.open(previewHref(b),'_blank','noopener,noreferrer');}
function cardRow(b){return h(experimental_ThreadContextCardRow,{key:`${b.serverId}/${b.projectId}/${b.threadId}`,icon:'Network',label:`${b.serverId} / ${b.projectId} · ${b.alias||b.title||b.threadId} · ${b.status||'unknown'}${b.error?` · ${b.error}`:''}`,trailing:watchStatus(b),title:description(b),onClick:()=>openPreview(b)});}
function infoRow(b){return h(experimental_DetailRow,{key:`${b.serverId}/${b.projectId}/${b.threadId}`,label:`${b.serverId} / ${b.projectId}`,icon:'Network'},h('a',{href:previewHref(b),target:'_blank',rel:'noopener noreferrer',title:description(b)},description(b)));}
export function FederationCardRows({threadId}){
 const {rows,error}=useAttachments(threadId);
 return error?h(experimental_ThreadContextCardRow,{label:`Remote attachments · ${error}`,trailing:'unavailable',title:error,disabled:true}):rows.map(cardRow);
}
export function FederationInfoRows({threadId}){
 const {rows,error}=useAttachments(threadId);
 return error?h(experimental_DetailRow,{label:'Remote attachments'},`Unavailable: ${error}`):rows.map(infoRow);
}
