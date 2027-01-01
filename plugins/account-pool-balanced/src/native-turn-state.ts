import type {NativeThreadScope,NativeTurnState} from './native-sessions.js';

/** A message that is due within this time counts as waiting: its chat would start again at once. */
export const DUE_SOON_MS=60_000;
interface QueuedRow {sendAt:number|null;failureReason:string|null;waitingOn:{kind:string}|null}
interface Sdk {threads:{
  get(input:{threadId:string;include:'environment';signal:AbortSignal}):Promise<{id:string;projectId:string;providerId:string;status:string;
    queuedMessageCount:number;updatedAt:number;environment?:{hostId:string}|null}>;
  queue:{list(input:{threadId:string;signal:AbortSignal}):Promise<readonly QueuedRow[]>};
}}
/** Only its own time holds this message back. A reminder for later leaves the chat idle until then. */
const forLater=(row:QueuedRow,now:number)=>
  row.waitingOn?.kind==='time'&&!row.failureReason&&row.sendAt!==null&&row.sendAt>now+DUE_SOON_MS;

/** What BB says about the turn of one Antigravity chat. Anything unusual proves nothing. */
export async function readTurnState(sdk:Sdk,{hostId,projectId,threadId}:NativeThreadScope,signal:AbortSignal,now:()=>number):Promise<NativeTurnState>{
  const thread=await sdk.threads.get({threadId,include:'environment',signal});
  const since=thread.updatedAt;
  if(thread.id!==threadId||thread.projectId!==projectId||thread.providerId!=='acp-agy'||thread.environment?.hostId!==hostId)return {finished:false,since};
  const idle=thread.status==='idle',failed=thread.status==='error';
  if(!idle&&!failed)return {finished:false,running:true,since};
  // BB counts a message for later like one that waits now, so its rows are read. This happens only to a chat that runs no turn.
  let settled=thread.queuedMessageCount===0;
  if(!settled&&thread.queuedMessageCount>0){
    const rows=await sdk.threads.queue.list({threadId,signal}),at=now();
    settled=rows.length>0&&rows.every(row=>forLater(row,at));
  }
  // A failed turn is told apart: its owner may still want to retry it here.
  return {finished:settled&&idle,failed:settled&&failed,held:!settled,since};
}
