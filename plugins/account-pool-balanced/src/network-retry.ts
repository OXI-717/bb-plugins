import type { BbPluginApi, PluginTurnFailedEvent } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { registerCutTurns } from './cut-turns.js';
import { releasedService } from './released-service.js';
import { CLOSED_REASON, CLOSED_RECHECK_MS, HOME_PROVIDER, isRepeatReason, MOVE_FAILED_REASON, MOVED_REASON, moveReason, moveRecheckAt, MOVING_REASON, PAUSED_REASON, pauseReason, refusedTurn, REPEAT_REASON, REPEAT_WITHIN_MS, ROOM_REASON, ROOM_RECHECK_MS, UNSURE_REASON, type ChatHomes, type ChatPlace, type ChatScope, type ChatState, type RefusedTurn, type Reopened } from './closed-chats.js';
import { isLostReason, LATE_REASON, LOST_REASON, lostTurn, MissedSettings, PoolPauses, type LostTurn } from './lost-turns.js';
import { heldUntil, isHeldForQuota, isLiveRetry, isOvertaken, isProviderRetryReason, isQuotaReason, QUOTA_ATTEMPTS, QUOTA_RECHECK_MS, QUOTA_WAIT_LIMIT_MS, quotaClaimSchema, quotaReason,
  quotaWakeAt, REPEATS_ITSELF, refusedForQuota, repeatsItself, sentByMachine, type QuotaWake } from './quota-wake.js';

const KEY='network-retry-claims-v1';
const claimsSchema=z.array(z.object({threadId:z.string().min(1).max(160),requestId:z.string().min(1).max(160),providerId:z.string().min(1).max(160).optional(),queuedMessageId:z.string().min(1).max(160).optional(),originalRequestId:z.string().min(1).max(160).optional(),attempt:z.number().int().min(1).max(3).optional(),quota:quotaClaimSchema.optional(),
  /** When a turn was repeated that had started without the pool, or that a closed account had refused. */
  lost:z.number().optional(),
  /** The owner has moved the chat without this turn. */
  declined:z.literal(true).optional()})).max(256);
type Claim=z.infer<typeof claimsSchema>[number];
/** The record of a refused turn is made after the refusal, so it lasts as long as the turn may be repeated. */
const LOST_CLAIM_MS=REPEAT_WITHIN_MS;
/** BB did not answer while refused turns were looked for. */
const LOOK_AGAIN_MS=30_000,LOOKS=10;
/** The network check of the new account has not agreed to the move. */
const MOVE_AGAIN_MS=15_000;
const owns=(claim:Claim,reason:string)=>claim.quota?isQuotaReason(reason):claim.lost!==undefined?isLostReason(reason)||isRepeatReason(reason):reason===`Temporary connection failure. Retry ${claim.attempt}/3.`;
type DispatchContext=Parameters<Parameters<BbPluginApi['experimental_hooks']['on']>[1]>[0];
const REPEATING='Пул готовит повтор упавшего хода / The pool is about to repeat the failed turn';
const CONNECTION_RETRY=/^Temporary connection failure\. Retry [123]\/3\.$/;
const RECHECK_GAP_MS=1_200;
const DELAYS=[30_000,120_000,300_000] as const;
export function retryableNetworkFailure(failure:PluginTurnFailedEvent):boolean {
  if(!Number.isInteger(failure.attemptNumber)||failure.attemptNumber<1||failure.attemptNumber>3)return false;
  const error=failure.errorInfo;
  if(!error)return false;
  if(error.providerCode==='POOL_EGRESS_UNAVAILABLE' && ((error.httpStatusCode??0)<500 || (error.httpStatusCode??0)>=600))return false;
  if(error.category==='connection-failed'||error.category==='stream-disconnected')return true;
  // Stable local codes only; never infer retries from arbitrary exception text.
  return ['POOL_EGRESS_UNAVAILABLE','POOL_UPSTREAM_UNAVAILABLE','VPN_REQUIRED','VPN_GUARD_BLOCKED','VPN_GUARD_UNAVAILABLE'].includes(error.providerCode??'') && (error.httpStatusCode??0)>=500 &&
    !['unauthorized','policy','billing','rate-limit','overloaded'].includes(error.category);
}
// ACP drops JSON-RPC error.data. Read only the latest provider error in the
// exact failed request, never assistant output or an older failure.
const paymentMarker='[CURSOR_PAYMENT_REQUIRED] Cursor payment required.';
async function normalizedCursorFailure(bb:BbPluginApi,failure:PluginTurnFailedEvent):Promise<PluginTurnFailedEvent|'payment'> {
  const rows=await bb.sdk.threads.events.list({threadId:failure.threadId,order:'desc',limit:'8',types:['provider/error','client/turn/requested']});
  let message:string|undefined;
  for(const row of rows){
    if(row.threadId!==failure.threadId)return failure;
    if(row.type==='client/turn/requested'){
      if(row.data.requestId!==failure.requestId||!message)return failure;
      if(message===paymentMarker||message==='Internal error: '+paymentMarker)return 'payment';
      if(failure.errorInfo&&(!['unknown','internal'].includes(failure.errorInfo.category)||failure.errorInfo.providerCode))return failure;
      const match=/^(?:Internal error: )?\[(POOL_EGRESS_UNAVAILABLE|POOL_UPSTREAM_UNAVAILABLE|VPN_REQUIRED|VPN_GUARD_BLOCKED|VPN_GUARD_UNAVAILABLE)\] Pooler connection temporarily unavailable\.$/.exec(message);
      return match?{...failure,errorInfo:{category:'connection-failed',httpStatusCode:503,providerCode:match[1]!}}:failure;
    }
    if(row.type==='provider/error'&&message===undefined){
      const detail=row.data.detail;
      message=row.data.message==='Provider error'&&typeof detail==='string'?detail:row.data.message;
    }
  }
  return failure;
}
export async function registerNetworkRetry(bb:BbPluginApi,
  /** With `lost`: would a new turn of this chat get the settings of the pool? */
  eligible:(threadId:string,providerId:string,lost?:boolean)=>Promise<boolean>,now=Date.now,random=Math.random,
  /** The external pool that serves Codex on this BB right now, if any. */
  remoteCodex: () => {ready(ctx: {projectId: string; hostId: string; threadId: string}, options?: {dispatch?: boolean}): Promise<boolean>; refusal(): string} | null = () => null,
  /** BB takes one dispatch hook per plugin. False while a chat is still being unloaded from its old account. */
  released: (threadId: string) => Promise<boolean> = async () => true,
  /** Knows which chats were refused for quota and when the pool may serve them again. */
  quota: QuotaWake | null = null,
  /** Knows the accounts of the chats that stay with one account. */
  homes: ChatHomes | null = null,
  /** Knows the chats whose settings came too late for their turn. */
  missed: MissedSettings = new MissedSettings(bb.storage.kv, now)) {
  const cut=homes?await registerCutTurns(bb,homes,now):null;
  const loaded=claimsSchema.safeParse((await bb.storage.kv.get(KEY))??[]);
  let claims=loaded.success?loaded.data:null;
  let disposed=false;
  if(!claims)bb.log.warn('Pooler retry journal is malformed; automatic retries are paused.');
  const flights=new Set<string>();
  let claimTail:Promise<void>=Promise.resolve();
  bb.onDispose(()=>{disposed=true;});
  async function cancelIfSuperseded(threadId:string,status:string){
    if(disposed||!claims)return;
    if(status==='active'||status==='idle')return cancelQueued(threadId);
    const rows=await bb.sdk.threads.events.list({threadId,order:'desc',limit:'1',types:['client/turn/requested']});
    const current=rows.find(row=>row.type==='client/turn/requested');
    if(!current)return;
    return cancelQueued(threadId,current.data.requestId);
  }
  async function cancelQueued(threadId:string,currentRequestId?:string){
    if(disposed||!claims)return;
    const owned=claims.filter(claim=>claim.threadId===threadId&&claim.requestId!==currentRequestId&&(claim.queuedMessageId||(claim.originalRequestId&&claim.lost===undefined)));
    if(!owned.length)return;
    const queue=await bb.sdk.threads.queue.list({threadId});
    for(const claim of owned){
      if(disposed)return;
      const entry=queue.find(row=>row.id===claim.queuedMessageId||(claim.originalRequestId&&row.payload.kind==='retry'&&row.payload.retryOfTurnRequestId===claim.originalRequestId&&owns(claim,row.payload.reason)));
      if(entry?.payload.kind==='retry'&&!(claim.quota&&isOvertaken(entry)))await bb.sdk.threads.queuedMessages.delete({threadId,queuedMessageId:entry.id});
      if(entry?.payload.kind==='retry'||(!entry&&(claim.queuedMessageId||claim.quota?.foreign||claim.quota?.planned===false))){
        // A confirmed queued row is gone/cancelled. An uncertain scheduling
        // call without a returned row ID must retain ownership of any late row.
        const settle=claimTail.then(async()=>{
          if(disposed||!claims)return;
          // The record of a repeated turn stays: that turn is not repeated after another update either.
          const mine=(value:Claim)=>value.threadId===claim.threadId&&value.requestId===claim.requestId;
          const next=claim.lost===undefined?claims.filter(value=>!mine(value)):claims.map(value=>mine(value)?{...value,queuedMessageId:undefined}:value);
          await bb.storage.kv.set(KEY,next);claims=next;
        });
        claimTail=settle.then(()=>undefined,()=>undefined);await settle;
      }
    }
  }
  /** A chat that is not woken in time keeps no claim. */
  const unexpired=(values:Claim[])=>values.filter(value=>(!value.quota||value.quota.until+QUOTA_WAIT_LIMIT_MS>now())&&(value.lost===undefined||value.lost+LOST_CLAIM_MS>now()));
  /** `again`: the same message may meet a pause more than once, each time as another turn. */
  async function addClaim(claim:Claim,again=false):Promise<boolean>{
    const added=claimTail.then(async()=>{
      const earlier=(value:Claim)=>value.threadId===claim.threadId&&claim.lost!==undefined&&value.lost!==undefined&&value.originalRequestId===claim.originalRequestId;
      if(disposed||!claims||claims.some(value=>(value.threadId===claim.threadId&&value.requestId===claim.requestId)||(earlier(value)&&(!again||value.declined))))return false;
      const kept=unexpired(claims).filter(value=>!earlier(value));
      if(kept.length>=256){bb.log.warn('Pooler retry journal is full; new automatic retries are paused.');return false;}
      const next=[...kept,claim];
      await bb.storage.kv.set(KEY,next);claims=next;return true;
    });
    claimTail=added.then(()=>undefined,()=>undefined);
    return added;
  }
  async function dropClaim(threadId:string,requestId:string){
    const dropped=claimTail.then(async()=>{
      if(disposed||!claims)return;
      const next=claims.filter(value=>value.threadId!==threadId||value.requestId!==requestId);
      await bb.storage.kv.set(KEY,next);claims=next;
    });
    claimTail=dropped.then(()=>undefined,()=>undefined);await dropped;
  }
  /** Records that this refused turn is never repeated. Answers how to take that back. */
  async function decline(threadId:string,turn:RefusedTurn):Promise<()=>Promise<void>>{
    const same=(value:Claim)=>value.threadId===threadId&&value.requestId===turn.requestId;
    let before:Claim|undefined;
    const change=async(next:(values:Claim[])=>Claim[])=>{
      const changed=claimTail.then(async()=>{
        if(disposed)throw Error('native-chat-repeat-not-recorded');
        // Without a journal nothing is repeated at all.
        if(!claims)return;
        const values=next(claims);
        await bb.storage.kv.set(KEY,values);claims=values;
      });
      claimTail=changed.then(()=>undefined,()=>undefined);await changed;
    };
    await change(values=>{
      before=values.find(same);
      if(before)return values.map(value=>same(value)?{...value,lost:value.lost??now(),declined:true}:value);
      const kept=unexpired(values);
      if(kept.length>=256)throw Error('native-chat-repeat-not-recorded');
      return [...kept,{threadId,requestId:turn.requestId,providerId:HOME_PROVIDER,originalRequestId:turn.originalRequestId,lost:now(),declined:true}];
    });
    return ()=>change(values=>before?values.map(value=>same(value)?before!:value):values.filter(value=>!same(value)));
  }
  async function recordQueued(threadId:string,requestId:string,queuedMessageId:string){
    const record=claimTail.then(async()=>{
      if(disposed||!claims)return;
      const next=claims.map(value=>value.threadId===threadId&&value.requestId===requestId?{...value,queuedMessageId}:value);
      await bb.storage.kv.set(KEY,next);claims=next;
    });
    claimTail=record.then(()=>undefined,()=>undefined);await record;
    const current=await bb.sdk.threads.get({threadId});
    await cancelIfSuperseded(threadId,current.status);
  }
  const pauses=new PoolPauses(bb.storage.kv,now);
  /** Chats being released for the repeat of a lost turn. The stop must not hit a turn that begins in between. */
  const releasing=new Set<string>();
  /** Failed chats that may get their refused turn back first. What waits in their queue goes after it. */
  const due=new Set<string>();
  /** True when the turn had started without the pool: nothing else repeats it. The caller holds the flight. */
  async function resumeLost(thread:ChatState,requestId?:string):Promise<boolean>{
    const recent=pauses.recent(),late=missed.of(thread.id);
    if(disposed||!claims||!(recent.length||late.length)||thread.status!=='error'||thread.archivedAt!=null)return false;
    const updated=await lostTurn(bb,thread.id,recent,now()),turn=updated??await lostTurn(bb,thread.id,late,now());
    if(!turn||(requestId&&turn.requestId!==requestId)||REPEATS_ITSELF.has((turn.sender===undefined?thread.originPluginId:turn.sender)??''))return false;
    if(!await eligible(thread.id,thread.providerId,true))return false;
    return !updated?repeatTurn(thread,turn,LATE_REASON,['ход начался без пула, его настройки не успели','its turn started without the pool, the settings came too late']):
      repeatTurn(thread,turn,LOST_REASON,['ход начался без пула, пока плагин обновлялся','its turn started without the pool while the plugin was being updated']);
  }
  /** The refused turn at the end of this chat. Automations and workflows repeat theirs themselves. */
  async function refusedOf(thread:ChatState,signal?:AbortSignal):Promise<RefusedTurn|null>{
    if(!homes||disposed||!claims||thread.providerId!==HOME_PROVIDER||thread.status!=='error'||thread.archivedAt!=null)return null;
    const turn=await refusedTurn(bb,thread.id,homes.moves(),signal,homes.refusedByPause(thread.id));
    return turn&&!REPEATS_ITSELF.has((turn.sender===undefined?thread.originPluginId:turn.sender)??'')?turn:null;
  }
  /** Refused too long ago, or the owner did not want it any more. */
  const leftAlone=(threadId:string,turn:RefusedTurn)=>turn.at+REPEAT_WITHIN_MS<=now()||
    claims?.some(claim=>claim.declined&&claim.threadId===threadId&&claim.requestId===turn.requestId)===true;
  /** What would repeat a refused turn: this plugin, for whatever reason, or BB's provider-retry that takes the refusal for an outage. */
  const repeatsRefused=(reason:string)=>isRepeatReason(reason)||isLostReason(reason)||CONNECTION_RETRY.test(reason)||isProviderRetryReason(reason);
  /** Moves of chats that go on, and chats whose move could not be made a moment ago. */
  const moving=new Map<string,Promise<boolean>>(),postponed=new Map<string,number>();
  const postponedTo=(threadId:string)=>{const until=postponed.get(threadId);if(until!==undefined&&until<=now())postponed.delete(threadId);return postponed.get(threadId);};
  /** One move per chat at a time. The caller has checked that the chat has something to do and gives no answer. */
  function relocate(scope:ChatScope):Promise<boolean>{
    const {threadId}=scope,current=moving.get(threadId);
    if(current)return current;
    if(disposed||postponedTo(threadId)!==undefined)return Promise.resolve(false);
    const run=homes!.move(scope).catch(()=>{postponed.set(threadId,now()+MOVE_AGAIN_MS);return false;}).finally(()=>moving.delete(threadId));
    moving.set(threadId,run);
    return run;
  }
  /** Failed chats whose refused turn waits for an account, and when each is looked at again. */
  const waitingTurns=new Map<string,number>();
  let turnTimer:ReturnType<typeof setTimeout>|undefined;
  bb.onDispose(()=>clearTimeout(turnTimer));
  bb.events.on('thread.deleted',({thread})=>{waitingTurns.delete(thread.id);postponed.delete(thread.id);});
  function watchTurns(){
    clearTimeout(turnTimer);
    if(disposed||!waitingTurns.size)return;
    turnTimer=setTimeout(()=>{
      const ids=[...waitingTurns].filter(([,at])=>at<=now()).map(([threadId])=>threadId);
      // Those that still wait come back with the look.
      for(const threadId of ids)waitingTurns.delete(threadId);
      if(ids.length)void look(ids.map(threadId=>({threadId,waited:true})));
      watchTurns();
    },Math.max(1_000,Math.min(...waitingTurns.values())-now()));
  }
  /** Can the refused turn of this chat start now, after a move if one is due? If not, it is looked at again. */
  async function readyForTurn(place:ChatPlace&{scope:ChatScope}):Promise<false|'open'|'moved'>{
    const next=place.autoMove,{threadId}=place.scope;
    if(!next)return place.closed?false:'open';
    if(next.to&&next.at===undefined&&await relocate(place.scope)){
      const found=await homes!.find(threadId);
      if(found&&!found.closed&&!found.autoMove)return 'moved';
    }
    if(!disposed){waitingTurns.set(threadId,Math.max(moveRecheckAt(next,now()),postponedTo(threadId)??0));watchTurns();}
    return false;
  }
  /** True when the turn was refused because the account of the chat did not take it, and now one does. */
  async function resumeRefused(thread:ChatState,requestId?:string,wanted:(accountId:string)=>boolean=()=>true):Promise<boolean>{
    const turn=await refusedOf(thread);
    if(!turn||(requestId&&turn.requestId!==requestId)){if(!turn)waitingTurns.delete(thread.id);return false;}
    // Back into the queue at once: there the message shows how long the pause lasts, and goes out by itself.
    if(turn.paused)return !leftAlone(thread.id,turn)&&repeatTurn(thread,turn,PAUSED_REASON,['ход пришёлся на паузу Antigravity','its turn met a pause of Antigravity']);
    const place=await homes!.find(thread.id),watched=waitingTurns.delete(thread.id),old=leftAlone(thread.id,turn);
    // Only what is still to be done moves a chat, not a turn that is history.
    if(!place||(place.autoMove?old&&place.closed:place.closed||!(watched||wanted(place.accountId))))return false;
    const ready=!old&&await readyForTurn(place);
    if(!old&&!ready)return false;
    if(old){
      for(const row of await bb.sdk.threads.queue.list({threadId:thread.id}))
        if(isLiveRetry(row)&&row.payload.kind==='retry'&&repeatsRefused(row.payload.reason))await bb.sdk.threads.queuedMessages.delete({threadId:thread.id,queuedMessageId:row.id});
      return false;
    }
    return ready==='moved'?repeatTurn(thread,turn,MOVED_REASON,['аккаунт чата не принял ход, чат перешёл на другой','the account of the chat refused its turn, the chat has moved to another one']):
      repeatTurn(thread,turn,REPEAT_REASON,['аккаунт чата не принимал ход, теперь он доступен','the account of the chat refused its turn, now it is available']);
  }
  /** Repeats a failed turn once, whatever happens to the plugin meanwhile. True when it is taken care of. */
  async function repeatTurn(thread:ChatState,turn:LostTurn,reason:string,[ru,en]:[string,string]):Promise<boolean>{
    const waiting=(await bb.sdk.threads.queue.list({threadId:thread.id})).filter(isLiveRetry);
    const theirs=waiting.filter(row=>row.payload.kind==='retry'&&isProviderRetryReason(row.payload.reason));
    // Someone repeats it already.
    if(waiting.length>theirs.length)return true;
    if(!await addClaim({threadId:thread.id,requestId:turn.requestId,providerId:thread.providerId,originalRequestId:turn.originalRequestId,lost:now()},reason===PAUSED_REASON))return false;
    const chat=/^[a-zA-Z0-9_-]{1,160}$/.test(thread.id)?thread.id:'?';
    let asked=false;
    try{
      releasing.add(thread.id);
      try{
        // From here on a new turn waits, so what is read now still holds at the stop.
        const [current,requests]=await Promise.all([bb.sdk.threads.get({threadId:thread.id}),
          bb.sdk.threads.events.list({threadId:thread.id,order:'desc',limit:'1',types:['client/turn/requested']})]);
        const last=requests[0];
        if(disposed||current.status!=='error'||current.archivedAt!=null||last?.type!=='client/turn/requested'||last.data.requestId!==turn.requestId||
          claims?.some(claim=>claim.declined&&claim.threadId===thread.id&&claim.requestId===turn.requestId))return true;
        // BB's provider-retry takes a refused launch for an outage. Its row would only stand in the way of this one.
        for(const row of theirs)await bb.sdk.threads.queuedMessages.delete({threadId:thread.id,queuedMessageId:row.id});
        // An ACP agent keeps the settings of its last failed launch until the chat is released.
        await bb.sdk.threads.stop({threadId:thread.id});
      }finally{releasing.delete(thread.id);}
      asked=true;due.delete(thread.id);
      const result=await bb.sdk.threads.retry({threadId:thread.id,turnRequestId:turn.requestId,reason});
      bb.log.info(`Чат ${chat}: ${ru}; повторён один раз / Chat ${chat}: ${en}; repeated once.`);
      if(result.delivery==='queued'&&result.queuedMessageId)await recordQueued(thread.id,turn.requestId,result.queuedMessageId);
    }catch(error){
      // Nothing was sent, so the turn may still be repeated.
      if(!asked&&!disposed){await dropClaim(thread.id,turn.requestId);throw error;}
      if(!disposed)bb.log.warn(`Чат ${chat}: ${ru}, повтор не подтверждён; проверьте чат / Chat ${chat}: ${en}, the repeat is not confirmed; check the chat.`);
    }
    return true;
  }
  /** Null when it does not settle in time. */
  async function inTime<T>(work:Promise<T>):Promise<T|null>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([work,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),1_500);})]);}
    catch{return null;}finally{clearTimeout(timer);}
  }
  /** What was opened since the last look. `every`: it may have been any chat. `waited`: the time of this waiting turn has come. */
  type Why=Reopened&{every?:true;waited?:true};
  let reopened:Why[]=[],unanswered:Why[]=[],looking:Promise<void>|null=null,listing=false,heldAt=0,lookTimer:ReturnType<typeof setTimeout>|undefined;
  bb.onDispose(()=>clearTimeout(lookTimer));
  /** First the refused turns of these chats, then the messages that wait. */
  function look(whys:Why[],tries=1):Promise<void>{
    if(!homes||disposed)return Promise.resolve();
    reopened.push(...whys);
    listing=true;
    return looking??=(async()=>{
      while(reopened.length&&!disposed)await lookOnce(reopened.splice(0),tries);
    })().finally(()=>{looking=null;});
  }
  async function lookOnce(asked:Why[],tries:number){
    // What an earlier look could not finish is finished now: its chats must not lose their place to a change elsewhere.
    clearTimeout(lookTimer);
    const whys=[...asked,...unanswered.splice(0)];
    let answered=true;
    try{
      // A waiting turn asks again and again: for that alone not all chats are read.
      const threads=whys.every(why=>why.waited)?await Promise.all([...new Set(whys.map(why=>why.threadId!))].map(threadId=>bb.sdk.threads.get({threadId}))):
        await bb.sdk.threads.list({archived:false,includeHidden:true});
      const failed=threads.filter(thread=>thread.status==='error'&&thread.providerId===HOME_PROVIDER);
      for(const thread of failed)due.add(thread.id);
      listing=reopened.length>0;
      let index=0;
      await Promise.all(Array.from({length:Math.min(4,failed.length)},async()=>{
        while(!disposed&&index<failed.length){
          const thread=failed[index++]!;
          // Its failure is being looked at right now, perhaps with the account as it was before.
          if(flights.has(thread.id)){answered=false;continue;}
          flights.add(thread.id);
          try{
            await resumeRefused(thread,undefined,accountId=>whys.some(why=>why.threadId===thread.id||why.accountIds?.includes(accountId)||why.every));
            due.delete(thread.id);
          }catch{answered=false;}
          finally{flights.delete(thread.id);}
        }
      }));
    }catch{answered=false;}
    if(disposed)return;
    if(!answered&&tries<LOOKS){
      unanswered.push(...whys);
      clearTimeout(lookTimer);
      lookTimer=setTimeout(()=>void look(unanswered.splice(0),tries+1),LOOK_AGAIN_MS);
    }else{
      if(!answered)bb.log.warn('Не удалось найти ходы, которые отклонил закрытый аккаунт; проверьте чаты Antigravity с ошибкой / Could not look for turns that a closed account had refused; check the failed Antigravity chats.');
      listing=reopened.length>0;due.clear();
    }
    // BB passes over what it has put back within the last second.
    const wait=heldAt+RECHECK_GAP_MS-now();
    if(wait>0&&wait<=RECHECK_GAP_MS)await new Promise(resolve=>setTimeout(resolve,wait));
    if(!disposed)await Promise.resolve(bb.experimental_hooks.recheck('message.dispatch')).catch(()=>{/* Every held message has a time of its own. */});
  }
  /** Null: the account of this chat takes its message. Automated clients with a key of their own never come here. */
  async function holdForAccount(context:DispatchContext,sentAt:number):Promise<{action:'wait';reason:string;sendAt:number}|null>{
    const hostId=context.host?.id,threadId=context.thread.id;
    if(!homes||context.requestedExecution.providerId!==HOME_PROVIDER||!hostId)return null;
    const scope={threadId,projectId:context.project.id,hostId,model:context.requestedExecution.model},
      [found,pause]=await Promise.all([inTime(homes.place(scope).then(place=>({place}))),inTime(homes.pause(scope,sentAt).then(hold=>({hold})))]),hold=pause?.hold;
    if(hold&&'until' in hold){heldAt=now();return {action:'wait',reason:pauseReason(hold.until),sendAt:Math.max(hold.until,now()+1_000)};}
    const failed=context.thread.status==='error',place=found?.place,next=place?.autoMove;
    // Its refused turn has waited for the same account and goes first.
    const behind=failed&&found!==null&&!next&&!place?.closed&&waitingTurns.has(threadId);
    if(behind)void look([{threadId}]);
    const free=found&&pause&&!next&&!place?.closed&&!moving.has(threadId)&&!(failed&&(listing||due.has(threadId)));
    if(free&&!hold)return null;
    heldAt=now();
    if(free)return {action:'wait',reason:ROOM_REASON,sendAt:now()+ROOM_RECHECK_MS};
    if(!found||!pause)return {action:'wait',reason:UNSURE_REASON,sendAt:now()+10_000};
    if(moving.has(threadId))return {action:'wait',reason:MOVING_REASON,sendAt:now()+5_000};
    if(next){
      if(!next.to||next.at!==undefined)return {action:'wait',reason:moveReason(next),sendAt:moveRecheckAt(next,now())};
      const again=postponedTo(threadId);
      if(again!==undefined)return {action:'wait',reason:MOVE_FAILED_REASON,sendAt:again};
      // A move takes longer than BB waits for this answer. The message goes out by itself right after it.
      if(failed||context.thread.status==='idle')void relocate(scope).then(moved=>{if(moved)void look([{threadId}]);});
      return {action:'wait',reason:MOVING_REASON,sendAt:now()+5_000};
    }
    return place?.closed?{action:'wait',reason:CLOSED_REASON,sendAt:now()+CLOSED_RECHECK_MS}:{action:'wait',reason:REPEATING,sendAt:now()+5_000};
  }
  // In a failed chat BB leaves the waiting queue alone, but starts at once what agents, child threads and
  // automations send. Without quota every such turn is refused, and it pushes the retry of the failed turn out.
  // They wait in the queue instead, behind that retry.
  async function holdForQuota(context:DispatchContext,createdAt:number):Promise<{action:'wait';reason:string;sendAt:number}|null>{
    const threadId=context.thread.id,providerId=context.requestedExecution.providerId;
    if(!quota||disposed||context.thread.status!=='error'||!sentByMachine(context))return null;
    if(flights.has(threadId)&&quota.refusal(threadId,providerId))return {action:'wait',reason:'Pooler retry verification unavailable',sendAt:now()+5_000};
    const claim=claims?.find(value=>value.threadId===threadId&&value.providerId===providerId&&value.quota?.planned)?.quota;
    if(!claim||now()>claim.until)return null;
    if(await inTime(eligible(threadId,providerId))===false)return null;
    const found=await inTime(quota.availableAt(claim.need,claim.until).then(at=>({at})));
    if(!found)return {action:'wait',reason:'Pooler retry verification unavailable',sendAt:now()+10_000};
    if(found.at!==null&&found.at<=now()){
      const queue=await inTime(bb.sdk.threads.queue.list({threadId}));
      if(!queue)return {action:'wait',reason:'Pooler retry verification unavailable',sendAt:now()+10_000};
      if(!queue.some(isLiveRetry))return null;
    }
    if(found.at===null)return {action:'wait',reason:quotaReason(now()+QUOTA_RECHECK_MS),sendAt:now()+QUOTA_RECHECK_MS};
    const sendAt=await inTime(heldUntil(quota,found.at,claim,createdAt));
    return {action:'wait',reason:quotaReason(found.at),sendAt:sendAt===null?now()+10_000:Math.max(sendAt,now()+5_000)};
  }
  // Native retries are checked again at queue drain: an RPC can lose its reply
  // before a late row appears, after event/startup cancellation already ran.
  const dispatchReads=new Map<string,Promise<{requestId:string|null;eligible:boolean}>>();
   bb.experimental_hooks.on('message.dispatch',async context=>{
     if (context.attempt === 'start-turn' && releasing.has(context.thread.id))
       return { action: 'wait', reason: REPEATING, sendAt: now() + 2_000 };
     // The pinned SDK (0.4.x) types only `queuedMessage`; newer hosts pass the
     // whole dispatch group as `queuedMessages`. Read both, prefer the group.
     const withGroup=context as typeof context&{queuedMessages?:readonly NonNullable<(typeof context)['queuedMessage']>[]};
     const queued:readonly NonNullable<(typeof context)['queuedMessage']>[]=(withGroup.queuedMessages??[]).
       length?withGroup.queuedMessages!:(context.queuedMessage?[context.queuedMessage]:[]);
     const hold = async () => {
       if (context.attempt !== 'start-turn') return null;
       const held = await holdForAccount(context, queued[0]?.createdAt ?? now());
       if (held) return held;
       return await released(context.thread.id) ? null : { action: 'wait' as const, reason: MOVING_REASON, sendAt: now() + 5_000 };
     };
     const continued = await cut?.dispatch({ threadId: context.thread.id, originPluginId: context.originPluginId, input: context.input.blocks, queued }, hold);
     if (continued) return continued;
     const held = await hold();
     if (held) return held;
     const external = context.requestedExecution.providerId === 'codex' ? remoteCodex() : null;
     if (external) {
       // A thread may have no machine yet. An empty ID never matches a pinned machine.
       const ready = await external.ready({
         hostId: context.host?.id ?? '', projectId: context.project.id, threadId: context.thread.id,
       }, { dispatch: true }).catch(() => false);
       if (!ready) return { action: 'reject', message: external.refusal() };
     }
    if(!queued.some(entry=>entry.payload.kind==='retry'))return await holdForQuota(context,queued[0]?.createdAt??now())??{action:'proceed'};
    if(queued.length!==1)return {action:'reject',message:'Automatic retry cancelled because its dispatch group includes other queued work.'};
    const entry=queued[0]!;
    if(entry.payload.kind!=='retry')return {action:'reject',message:'Automatic retry cancelled because its queued work could not be verified.'};
    const payload=entry.payload;
    // A row whose reason no longer matches the owned pattern is manual work
    // (e.g. the user converted an owned retry): never fence it by its id.
    // BB's provider-retry takes some refusals for quota for a lost connection. Its row waits for the quota too.
    const quotaRow=isQuotaReason(payload.reason),foreign=isProviderRetryReason(payload.reason);
    if(!quotaRow&&!foreign&&!isLostReason(payload.reason)&&!isRepeatReason(payload.reason)&&!CONNECTION_RETRY.test(payload.reason))return {action:'proceed'};

    if(homes&&context.requestedExecution.providerId===HOME_PROVIDER&&repeatsRefused(payload.reason)){
      const refused=await inTime(refusedTurn(bb,context.thread.id,homes.moves(),undefined,homes.refusedByPause(context.thread.id)).then(turn=>({turn})));
      if(!refused)return {action:'wait',reason:'Pooler retry verification unavailable',sendAt:now()+10_000};
      if(refused.turn&&leftAlone(context.thread.id,refused.turn))return {action:'reject',message:'Автоповтор отменён: аккаунт отклонил этот ход больше суток назад или чат перенесли без него / Automatic retry cancelled: the account refused this turn more than a day ago, or the chat was moved without it.'};
    }
    if(!claims)return foreign?{action:'proceed'}:{action:'wait',reason:'Pooler retry journal unavailable',sendAt:now()+10_000};
    const claim=claims.find(value=>value.threadId===context.thread.id&&(value.queuedMessageId===entry.id||
      (value.originalRequestId===payload.retryOfTurnRequestId&&(owns(value,payload.reason)||(value.quota&&foreign)))));
    if(!claim)return quotaRow?{action:'reject',message:'Automatic retry cancelled because its quota record is gone.'}:{action:'proceed'};
    if(claim.providerId!==context.requestedExecution.providerId)return {action:'reject',message:'Automatic retry cancelled because its provider changed or cannot be verified.'};
    if(disposed)return {action:'wait',reason:'Pooler retry verification unavailable',sendAt:now()+10_000};
    const lost=claim.lost!==undefined,readKey=JSON.stringify([context.thread.id,context.requestedExecution.providerId,lost]);
    let read=dispatchReads.get(readKey);
    if(!read&&dispatchReads.size<4){
      const controller=new AbortController();
      const deadline=setTimeout(()=>controller.abort(),1_500);
      read=(async()=>{
        if(!await eligible(context.thread.id,context.requestedExecution.providerId,...(lost?[true]:[])))return {requestId:null,eligible:false};
        const rows=await bb.sdk.threads.events.list({threadId:context.thread.id,order:'desc',limit:'1',types:['client/turn/requested'],signal:controller.signal});
        const row=rows.find(value=>value.type==='client/turn/requested');
        return {requestId:row?.type==='client/turn/requested'&&row.threadId===context.thread.id?row.data.requestId:null,eligible:true};
      })();
      dispatchReads.set(readKey,read);
      const active=read;
      void read.finally(()=>{clearTimeout(deadline);if(dispatchReads.get(readKey)===active)dispatchReads.delete(readKey);}).catch(()=>undefined);
    }
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      const result=read?await Promise.race([read,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),1_500);})]):null;
      if(disposed)return {action:'wait',reason:'Pooler retry verification unavailable',sendAt:now()+10_000};
      if(result&&!result.eligible)return foreign?{action:'proceed'}:{action:'reject',message:'Automatic retry cancelled because the thread no longer uses an available pooled route.'};
      const requestId=result?.requestId;
      if(!requestId)return {action:'wait',reason:'Pooler retry verification unavailable',sendAt:now()+10_000};
      if(requestId!==claim.requestId)return foreign?{action:'proceed'}:{action:'reject',message:'Automatic retry cancelled because the thread has newer work.'};
      if(!claim.quota||!quota)return {action:'proceed'};
      const {need,until,planned}=claim.quota;
      if(!planned||now()>until)return {action:'reject',message:'Квота пула не освободится в ближайшие 6 часов, автоповтор отменён / No pool quota within 6 hours, automatic retry cancelled.'};
      const at=await Promise.race([quota.availableAt(need,until),new Promise<undefined>(resolve=>{clearTimeout(timer);timer=setTimeout(()=>resolve(undefined),1_500);})]);
      if(at===undefined)return {action:'wait',reason:'Pooler retry verification unavailable',sendAt:now()+10_000};
      if(at!==null&&at<=now())return {action:'proceed'};
      const next=at===null?now()+QUOTA_RECHECK_MS:await inTime(quotaWakeAt(quota,need,at,random))??at;
      return {action:'wait',reason:quotaReason(at??next),sendAt:next};
    }catch{return {action:'wait',reason:'Pooler retry verification unavailable',sendAt:now()+10_000};}
    finally{if(timer)clearTimeout(timer);}
  });
  // An own retry is removed from the queue before it activates its thread.
  // A still-queued owned row when something else starts (or stops) is stale.
  for(const name of ['thread.active','thread.idle','thread.failed'] as const)bb.events.on(name,async({thread})=>{
    try{await cancelIfSuperseded(thread.id,thread.status);}catch{if(!disposed)bb.log.warn('Pooler queued retry cancellation could not be confirmed.');}
  });
  // The failed turn has gone on, or a person got an answer: what was held need not wait for its time.
  bb.events.on('thread.idle',async({thread})=>{
    if(disposed||!quota||!thread.queuedMessageCount)return;
    try{if((await bb.sdk.threads.queue.list({threadId:thread.id})).some(isHeldForQuota))await bb.experimental_hooks.recheck('message.dispatch');}
    catch{/* Every held message has a time of its own. */}
  });
  let stoppedAt:number|null=null;
  bb.onDispose(()=>pauses.close(stoppedAt??now(),async()=>{
    const installed=await inTime(bb.sdk.plugins.list());
    return installed?.plugins.find(plugin=>plugin.id===bb.pluginId)?.enabled===false;
  }));
  // Runs as long as the plugin does: the signal is the earliest notice that the next pause has begun.
  releasedService(bb,'lost-turn-recovery',{
    async start(signal){
      const stopped=new Promise<void>(resolve=>{
        const stop=()=>{stoppedAt??=now();resolve();};
        if(signal.aborted)stop();else signal.addEventListener('abort',stop,{once:true});
      });
      try{
        await pauses.open();await missed.open();
        if(pauses.recent().length||missed.any()){
          const since=pauses.since();
          const failed=(await bb.sdk.threads.list({archived:false,signal})).filter(thread=>thread.status==='error'&&(thread.updatedAt>=since||missed.of(thread.id).length));
          let index=0;
          await Promise.all(Array.from({length:Math.min(4,failed.length)},async()=>{
            while(!disposed&&!signal.aborted&&index<failed.length){
              const thread=failed[index++]!;
              if(flights.has(thread.id))continue;
              flights.add(thread.id);
              try{await resumeLost(thread);}
              catch{if(!disposed&&!signal.aborted)bb.log.warn('Не удалось проверить, начался ли упавший ход без пула / Could not check whether a failed turn had started without the pool.');}
              finally{flights.delete(thread.id);}
            }
          }));
        }
      }catch{if(!disposed&&!signal.aborted)bb.log.warn('Не удалось найти ходы, начатые без пула во время обновления / Could not look for turns that started without the pool during the update.');}
      await stopped;
    },
  });
  // What was switched on or moved while the plugin was away.
  if(homes)releasedService(bb,'refused-turn-recovery',{start:()=>look([{every:true}])});
  releasedService(bb,'network-retry-recovery',{
    async start(signal){
      // A lost RPC reply can still be identified by its original chain and reason.
      const ids=[...new Set((claims??[]).map(claim=>claim.threadId))];
      let index=0;
      await Promise.all(Array.from({length:Math.min(4,ids.length)},async()=>{
        while(!disposed&&!signal.aborted&&index<ids.length){
          const threadId=ids[index++]!;
          try{
            const thread=await bb.sdk.threads.get({threadId,signal});
            await cancelIfSuperseded(threadId,thread.status);
          }catch{if(!disposed&&!signal.aborted)bb.log.warn('Pooler retry recovery could not be confirmed.');}
        }
      }));
    },
  });
  const reportedPayments=new Set<string>();
  bb.events.on('turn.failed',async failure=>{
    if(disposed)return;
    const retrySlot=claims!==null && Number.isInteger(failure.attemptNumber) && failure.attemptNumber>=1 &&
      failure.attemptNumber<=QUOTA_ATTEMPTS && !flights.has(failure.threadId);
    if(retrySlot)flights.add(failure.threadId);
    const started=now();
    let phase='thread',outcome='rpc-error',records=0;
    const observe=(next:string,result='pending')=>{
      phase=next;
      if(records++>=12)return;
      // Trusted opaque identifiers and fixed enums only; never SDK exception text.
      const safeId=(value:string)=>/^[a-zA-Z0-9_-]{1,160}$/.test(value)?value:undefined;
      try{bb.log.debug('Pooler network retry diagnostic '+JSON.stringify({
        phase,outcome:result,attempt:failure.attemptNumber,elapsedMs:Math.max(0,now()-started),
        threadId:safeId(failure.threadId),requestId:safeId(failure.requestId),
      }));}catch{/* Logging must not change retry behavior. */}
    };
    observe('thread');
    try {
      const thread=await bb.sdk.threads.get({threadId:failure.threadId});
      if(cut&&thread.id===failure.threadId&&thread.deletedAt==null&&await cut.failed(thread,failure.requestId)){outcome='cut-turn';return;}
      if(retrySlot&&thread.id===failure.threadId&&thread.deletedAt==null&&(await resumeLost(thread,failure.requestId)||await resumeRefused(thread,failure.requestId))){outcome='lost-turn';return;}
      const cursor=thread.providerId==='acp-oxi-cursor';
      const need=retrySlot?quota?.refusal(thread.id,thread.providerId)??null:null;
      if(disposed||thread.id!==failure.threadId||thread.status!=='error'||thread.archivedAt!=null||thread.deletedAt!=null||
         (!cursor&&(!retrySlot||(thread.queuedMessageCount&&!need)))){outcome='thread-unavailable';return;}
      observe('eligible');
      if(!await eligible(thread.id,thread.providerId)){outcome='route-unavailable';return;}
      observe('classification');
      const refused=need!==null&&await refusedForQuota(bb,failure)?need:null;
      const classified=cursor&&!refused?await normalizedCursorFailure(bb,failure):failure;
      if(disposed)return;
      if(classified==='payment'){
        // Observation only. Neither queue state nor automatic retry limits apply.
        outcome='payment';
        const key=JSON.stringify([thread.id,failure.requestId]);
        if(!reportedPayments.has(key)){
          if(reportedPayments.size>=256)reportedPayments.delete(reportedPayments.values().next().value!);
          reportedPayments.add(key);
          bb.log.warn('Account Pooler cursor transport failed: CURSOR_PAYMENT_REQUIRED.');
        }
        return;
      }
      if(!retrySlot||(thread.queuedMessageCount&&!refused)){outcome='thread-unavailable';return;}
      if(!refused&&!retryableNetworkFailure(classified)){outcome='not-retryable';return;}
      observe('queue');
      const queue=await bb.sdk.threads.queue.list({threadId:thread.id});
      // Ordinary messages stay where they are: BB sends them in their order once the failed turn has gone on.
      const retries=queue.filter(isLiveRetry);
      const theirs=refused!==null&&retries.some(row=>row.payload.kind==='retry'&&isProviderRetryReason(row.payload.reason));
      if(refused?retries.length&&!theirs:queue.length){outcome='queue-occupied';return;}
      observe('request');
      const requests=await bb.sdk.threads.events.list({threadId:thread.id,order:'desc',limit:'1',types:['client/turn/requested']});
      const currentRequest=requests.find(row=>row.type==='client/turn/requested');
      if(!currentRequest||currentRequest.data.requestId!==failure.requestId){outcome='request-superseded';return;}
      observe('claim');
      const originalRequestId=currentRequest.data.retryOfRequestId??failure.requestId;
      const until=now()+QUOTA_WAIT_LIMIT_MS;
      const availableAt=refused&&quota?await quota.availableAt(refused,until):null;
      const foreign=refused!==null&&(theirs||repeatsItself(failure,thread,refused));
      const claimed=await addClaim({threadId:thread.id,requestId:failure.requestId,providerId:thread.providerId,originalRequestId,
        ...(refused?{quota:{need:refused,until,planned:availableAt!==null,foreign}}:{attempt:failure.attemptNumber})});
      if(!claimed||disposed){outcome='claim-not-acquired';return;}
      // Without a retry of its own the claim still holds back one that provider-retry queues for this turn.
      if(refused&&(foreign||availableAt===null)){outcome=foreign?'quota-foreign':'quota-unknown';return;}
      const delay=DELAYS[failure.attemptNumber-1]??0;
      // The core validates the exact failed request again, deduplicates the
      // original retry chain and preserves inputAccepted/attemptNumber semantics.
      observe('schedule');
      const result=await bb.sdk.threads.retry({threadId:thread.id,turnRequestId:failure.requestId,
        ...(availableAt!==null&&refused&&quota?{sendAt:await quotaWakeAt(quota,refused,availableAt,random),reason:quotaReason(availableAt)}:{
          sendAt:now()+delay+Math.floor(Math.max(0,Math.min(1,random()))*delay*0.1),
          reason:`Temporary connection failure. Retry ${failure.attemptNumber}/3.`})});
      outcome=result.delivery==='queued'?'queued':'not-queued';
      if(result.delivery==='queued'&&result.queuedMessageId){
        observe('record');
        await recordQueued(thread.id,failure.requestId,result.queuedMessageId);
      }
    } catch {
      outcome='rpc-error';
      // A timed-out RPC may already have queued the retry. Keep the durable
      // claim instead of blindly sending again; no raw exception in logs.
      if(!disposed)bb.log.warn('Pooler automatic network retry could not be confirmed; inspect the thread queue.');
    } finally {
      if(retrySlot)flights.delete(failure.threadId);
      if(retrySlot&&outcome!=='payment')observe(phase,outcome);
    }
  });
  homes?.attach({
    reopened:what=>{void look([what]);},
    async repeats(thread,signal){
      // Nothing has happened in it since: no need to read its log.
      if(thread.updatedAt!==undefined&&thread.updatedAt+REPEAT_WITHIN_MS<=now())return false;
      const turn=await refusedOf(thread,signal);
      if(!turn||leftAlone(thread.id,turn))return false;
      const claim=claims?.find(value=>value.threadId===thread.id&&(value.requestId===turn.requestId||(value.lost!==undefined&&value.originalRequestId===turn.originalRequestId)));
      // A repeat that still waits in the queue can be called off too.
      return !claim||claim.queuedMessageId!==undefined;
    },
    async withoutRepeat(threadId,move){
      const turn=await refusedTurn(bb,threadId,homes.moves(),undefined,homes.refusedByPause(threadId));
      if(!turn)return move();
      const undo=await decline(threadId,turn);
      try{return await move();}catch(error){await undo();throw error;}
    },
  });
}
