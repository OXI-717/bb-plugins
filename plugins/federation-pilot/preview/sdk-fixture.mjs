import {createElement as h} from 'react';
export function useBbNavigate(){return {toThread:id=>{location.href=`/projects/proj_demo/threads/${encodeURIComponent(id)}`}};}
// Synthetic rendering of the SDK-owned row shells. The plugin component itself
// is imported from production by fixture.mjs; these shells only frame its props.
export function experimental_ThreadContextCardRow({icon,label,trailing,title,disabled,onClick,action}){
 return h('div',{className:'bb-card-row',title},h('span',{className:'bb-icon','aria-hidden':'true'},icon?'◈':''),
  h('button',{type:'button',disabled:disabled||!onClick,onClick,className:'bb-card-link'},label),
  h('span',{className:'bb-trailing'},action||trailing));
}
export function experimental_DetailRow({label,children}){
 return h('div',{className:'bb-detail-row'},h('span',{className:'bb-detail-label'},label),h('span',{className:'bb-detail-value'},children));
}
