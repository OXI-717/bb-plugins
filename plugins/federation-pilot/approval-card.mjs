import {createElement as h, useRef, useState} from 'react';
import {sendApprovalTarget, stopApprovalTarget} from './approval-contract.ts';

const row = {display:'flex', flexWrap:'wrap', gap:8, marginTop:12};
const button = {
  color:'inherit', background:'transparent', border:'1px solid currentColor',
  borderRadius:6, padding:'6px 12px', font:'inherit',
};

function ApprovalCard({interaction, submit, cancel, action}) {
  const target = (action==='stop'?stopApprovalTarget:sendApprovalTarget).safeParse(interaction.payload);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function answer(decision) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      if (target.success) await submit({decision});
      else await cancel();
    } catch {
      setFailed(true);
      pending.current = false;
      setBusy(false);
    }
  }
  return h('div', null,
    target.success
      ? h('div', {style:{overflowWrap:'anywhere'}},
          h('p', null, action==='stop'?'Stop the current active turn on this remote BB thread?':'Send a message to this remote BB thread?'),
          action==='send' && target.data.afterNotification && h('p',null,'This thread received a remote completion notice. Your approval allows this send only.'),
          h('p', null, `${target.data.serverId} / ${target.data.projectId} / ${target.data.threadId}`))
      : h('p', null, 'The remote target could not be verified.'),
    failed && h('p', {role:'alert'}, 'BB could not submit your decision.'),
    h('div', {style:row},
      h('button', {type:'button', style:button, disabled:busy, onClick:()=>answer('deny')}, target.success ? 'Deny' : 'Cancel'),
      target.success && h('button', {type:'button', style:button, disabled:busy, onClick:()=>answer('approve')}, action==='stop'?'Approve stop':'Approve send'),
    ),
  );
}

export const StopApprovalCard = props => h(ApprovalCard,{...props,action:'stop'});
export const SendApprovalCard = props => h(ApprovalCard,{...props,action:'send'});
