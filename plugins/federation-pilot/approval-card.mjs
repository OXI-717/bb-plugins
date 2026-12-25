import {createElement as h, useRef, useState} from 'react';
import {stopApprovalTarget} from './approval-contract.ts';
import {useCopy, useUiLanguage} from './use-copy.mjs';

const row = {display:'flex', flexWrap:'wrap', gap:8, marginTop:12};
const button = {
  color:'inherit', background:'transparent', border:'1px solid currentColor',
  borderRadius:6, padding:'6px 12px', font:'inherit',
};

function ApprovalCard({interaction, submit, cancel, action}) {
  const language = useUiLanguage();
  const t = useCopy().approval;
  const target = stopApprovalTarget.safeParse(interaction.payload);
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
  return h('div', {lang:language},
    target.success
      ? h('div', {style:{overflowWrap:'anywhere'}},
          h('p', null, action==='stop'?t.stopPrompt:t.sendPrompt),
          h('p', null, `${target.data.serverId} / ${target.data.projectId} / ${target.data.threadId}`))
      : h('p', null, t.unverifiedTarget),
    failed && h('p', {role:'alert'}, t.submitFailed),
    h('div', {style:row},
      h('button', {type:'button', style:button, disabled:busy, onClick:()=>answer('deny')}, target.success ? t.deny : t.cancel),
      target.success && h('button', {type:'button', style:button, disabled:busy, onClick:()=>answer('approve')}, action==='stop'?t.approveStop:t.approveSend),
    ),
  );
}

export const StopApprovalCard = props => h(ApprovalCard,{...props,action:'stop'});
export const SendApprovalCard = props => h(ApprovalCard,{...props,action:'send'});
