import type {ProviderReadiness} from './contracts.js';
import {NATIVE_MODEL_GROUPS} from './native-model-groups.js';
import type {NativeAccountAdmission} from './native-quota-wire.js';

/** The enabled accounts of the official client and what a new chat of one project would meet on those it may use. */
export interface NativeNewChats {enabled:boolean;/** Only accounts on paused machines could take it. */paused?:true;accounts:NativeAccountAdmission[]}

/** Quota is what counts. A full account takes the chat into its queue, and one without a fresh reading starts it. */
const takes=({state}:{state:NativeAccountAdmission['state']})=>state==='open'||state==='slots-full'||state==='quota-unknown';

/** Readiness of Antigravity: the accounts of the official client are not in the list the hub looks at.
 * Ready while one group of models takes new chats on one account. */
export function nativeReadiness({enabled,accounts,paused:resting}:NativeNewChats,projectId:string|null,checkedAt:number,paused=false):ProviderReadiness{
  const result=(reason:ProviderReadiness['reason'],groups?:ProviderReadiness['groups']):ProviderReadiness=>
    ({provider:'agy',projectId,checkedAt,ready:reason==='ready',reason,...(groups?{groups}:{})});
  if(paused||resting)return result('paused');
  if(!accounts.length)return result(enabled?'no-selectable-account':'no-enabled-account');
  const groups=NATIVE_MODEL_GROUPS.map(group=>{
    // An account whose reading does not tell the groups apart answers for both of them.
    const each=accounts.map(account=>account.groups?.find(entry=>entry.group===group)??account);
    if(each.some(takes))return {group,ready:true,opensAt:null};
    const times=each.flatMap(({opensAt})=>opensAt===null?[]:[opensAt]);
    return {group,ready:false,opensAt:times.length?Math.min(...times):null};
  });
  return result(groups.some(({ready})=>ready)?'ready':'no-selectable-account',groups);
}
