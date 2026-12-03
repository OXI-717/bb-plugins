import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {SendApprovalCard, StopApprovalCard} from '../approval-card.mjs';

const root = document.querySelector('#root');
const variant = new URLSearchParams(location.search).get('action');
const projection = {
  interaction:{payload:{serverId:'example-peer',projectId:'proj_example',threadId:'thr_example',...(variant==='recovery'?{afterNotification:true}:{})}},
  submit:async answer=>{document.body.dataset.decision=answer.decision;},
  cancel:async()=>{},
};
createRoot(root).render(h(variant==='stop'?StopApprovalCard:SendApprovalCard,projection));
