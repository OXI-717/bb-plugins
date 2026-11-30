import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {FederationCardRows,FederationInfoRows} from '../attachment-card.mjs';
const scenario=new URL(location.href).searchParams.get('scenario')||'supported';
if(new URL(location.href).searchParams.get('open')==='1')setTimeout(()=>{for(const button of document.querySelectorAll('button'))if(button.textContent.includes('Привязать'))button.click();},250);
if(new URL(location.href).searchParams.get('failDetach')==='1')setTimeout(()=>document.querySelector('[aria-label^="Detach"]')?.click(),350);
const longTitle='Synthetic analysis of a deliberately long remote run title that wraps safely across a narrow thread card without exposing private project data';
const rows={
 supported:[{serverId:'demo-east',projectId:'proj_demo',threadId:'thr_demo',alias:'Synthetic run',title:'Synthetic run',status:'idle',capability:'supported',error:null}],
 degraded:[{serverId:'demo-east',projectId:'proj_demo',threadId:'thr_demo',alias:'Synthetic run',title:'Synthetic run',status:'unavailable',capability:'watch-unsupported',error:'federation_read_unavailable'}],
 longtitle:[{serverId:'demo-east',projectId:'proj_demo',threadId:'thr_demo',alias:null,title:longTitle,status:'completed',capability:'unknown',error:null}],
};
globalThis.fetch=async(url,options)=>(scenario==='error'||url.endsWith('/detach')&&new URL(location.href).searchParams.get('failDetach')==='1')?{ok:false,status:503,json:async()=>({error:'Synthetic unavailable'})}:{ok:true,json:async()=>url.includes('/candidates')?{servers:[{serverId:'demo-east',projectId:'proj_demo',label:'Synthetic server'}],threads:url.includes('serverId=')?[{serverId:'demo-east',projectId:'proj_demo',threadId:'thr_candidate',title:longTitle,status:'active'}]:[],nextOffset:null}:url.endsWith('/detach')?{detached:true}:url.endsWith('/attach')?{binding:{}}:{bindings:scenario==='empty'?[]:rows[scenario]||rows.supported,eligible:scenario!=='disabled'}};
const root=createRoot(document.getElementById('attachments'));
root.render(h('div',{className:'preview-layout'},
 h('aside',{className:'preview-sidebar'},h('strong',null,'Threads'),h('p',null,'Synthetic project')),
 h('main',{className:'preview-main'},h('h1',null,'Local owner thread'),h('p',{className:'hint'},'Read-only remote references'),
  h('div',{className:'preview-grid'},h('section',{className:'conversation'},h('h2',null,'Conversation'),h('p',{className:'bubble'},'The attached remote run has completed.')),
   h('div',null,h('section',{className:'card'},h('h2',null,'Thread context'),h(FederationCardRows,{threadId:'thr_owner',projectId:'proj_owner'})),
    h('section',{className:'info'},h('h2',null,'Info'),h(FederationInfoRows,{threadId:'thr_owner',projectId:'proj_owner'})))))));
