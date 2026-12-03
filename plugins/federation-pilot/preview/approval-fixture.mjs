import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {StopApprovalCard} from '../approval-card.mjs';

const root = document.querySelector('#root');
const projection = {
  interaction:{payload:{serverId:'example-peer',projectId:'proj_example',threadId:'thr_example'}},
  submit:async answer=>{document.body.dataset.decision=answer.decision;},
  cancel:async()=>{},
};
createRoot(root).render(h(StopApprovalCard,projection));
