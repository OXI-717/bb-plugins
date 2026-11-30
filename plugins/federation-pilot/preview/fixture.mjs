import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {FederationCardRows,FederationInfoRows} from '../attachment-card.mjs';
const scenario=new URL(location.href).searchParams.get('scenario')||'supported';
const longTitle='Synthetic analysis of a deliberately long remote run title that wraps safely across a narrow thread card without exposing private project data';
const rows={
 supported:[{serverId:'demo-east',projectId:'proj_demo',threadId:'thr_demo',alias:'Synthetic run',title:'Synthetic run',status:'idle',capability:'supported',error:null}],
 degraded:[{serverId:'demo-east',projectId:'proj_demo',threadId:'thr_demo',alias:'Synthetic run',title:'Synthetic run',status:'unavailable',capability:'watch-unsupported',error:'federation_read_unavailable'}],
 longtitle:[{serverId:'demo-east',projectId:'proj_demo',threadId:'thr_demo',alias:null,title:longTitle,status:'completed',capability:'unknown',error:null}],
};
globalThis.fetch=async()=>scenario==='error'?{ok:false,status:503}:{ok:true,json:async()=>({bindings:rows[scenario]||rows.supported})};
const root=createRoot(document.getElementById('attachments'));
root.render(h('div',{className:'preview-layout'},
 h('aside',{className:'preview-sidebar'},h('strong',null,'Threads'),h('p',null,'Synthetic project')),
 h('main',{className:'preview-main'},h('h1',null,'Local owner thread'),h('p',{className:'hint'},'Read-only remote references'),
  h('div',{className:'preview-grid'},h('section',{className:'conversation'},h('h2',null,'Conversation'),h('p',{className:'bubble'},'The attached remote run has completed.')),
   h('div',null,h('section',{className:'card'},h('h2',null,'Thread context'),h(FederationCardRows,{threadId:'thr_owner'})),
    h('section',{className:'info'},h('h2',null,'Info'),h(FederationInfoRows,{threadId:'thr_owner'})))))));
