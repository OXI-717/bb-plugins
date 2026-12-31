import {randomUUID} from 'node:crypto';
import {makeMessageDispatchHookContext,makeQueueEntry,makeThreadResponse,makeTurnFailedEvent} from '@get-bb/plugin-sdk/testing';
import {afterEach,expect,vi} from 'vitest';
import type {NativeAccountChats,NativeWaitingChats} from './native-chats-wire.js';
import {EXECUTOR,startNativeOwnerPool} from './native-owner-test-fixture.js';

export const OTHER={...EXECUTOR,id:'executor-other',accountId:'subscription-other',label:'Other Google'};
const cleanups:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{vi.useRealTimers();for(const cleanup of cleanups.splice(0).reverse())await cleanup();});

type Row={type:string;seq:number;createdAt:number;data:Record<string,unknown>};
type Message={id:string;/** Who BB says has sent it; a person by default. */initiator?:'user'|'agent'|'system';/** When it was sent; it keeps that while it waits. */at?:number;text:string;by?:string;retryOf?:string;reason?:string};
type Chat={status:'idle'|'active'|'error';title:string|null;projectId:string;archivedAt:number|null;updatedAt:number;rows:Row[];
  queue:Array<Message&{waiting:string}>;delivered:string[];
  /** What the composer sends the next message with, and what BB has recorded for the last turn. */
  model:string|null;lastModel:string|null;host:string};

/** As BB has recorded it on a Mac whose screen was locked. */
export const KEY_LOCKED='ACP agent "agy-managed" exited (code 70, signal null): Mac Pooler egress SSH unavailable: ключ не принят. macOS отдаёт пароль ключа только при разблокированном экране: разблокируйте экран Mac и выполните /usr/bin/ssh-add --apple-use-keychain ~/.ssh/id_rsa, затем повторите';
/** BB 0.52 as far as a message goes: the hook, its queue, the launch of the agent, the failed turn and its repeat. */
export async function bb({executors=[EXECUTOR,OTHER]}:{executors?:object[]}={}){
  /** What a machine says about its SSH key, and what its launcher meets. They differ when a key is not accepted at all. */
  const key={ready:true as boolean|Error,accepted:true,asked:[] as string[]};
  const pool=await startNativeOwnerPool(executors,{machine:async(method,_input,{hostId})=>{
    if(method!=='agyKeyReady')throw Error('Machine does not answer');
    key.asked.push(hostId);
    if(key.ready instanceof Error)throw key.ready;
    return {ready:key.ready};
  }});
  let host=pool.host,seq=0,silent=false,unread=false,slot=false,sendFails:'before'|'after'|null=null,stopFails=0,onStop:(()=>Promise<unknown>)|undefined;
  cleanups.push(()=>host===pool.host?pool.dispose():host.harness.lifecycle.dispose());
  /** Turns that go on until `finish`, and what the pool answered to every start. */
  const long=new Set<string>(),ends=new Map<string,()=>Promise<unknown>>(),starts:string[]=[];
  const chats=new Map<string,Chat>(),stops:string[]=[],hints:Array<[string,string|null]>=[];
  const chat=(id:string)=>{
    let found=chats.get(id);
    if(!found)chats.set(id,found={status:'idle',title:`Chat ${id}`,projectId:'project-one',archivedAt:null,updatedAt:pool.now(),rows:[],queue:[],delivered:[],model:null,lastModel:null,host:'host-one'});
    return found;
  };
  const row=(id:string,type:string,data:Record<string,unknown>)=>{const c=chat(id);c.updatedAt=pool.now();c.rows.push({type,seq:++seq,createdAt:pool.now(),data});};
  const thread=(id:string)=>{const c=chat(id);return makeThreadResponse({id,providerId:'acp-agy',projectId:c.projectId,status:c.status,title:c.title,
    archivedAt:c.archivedAt,updatedAt:c.updatedAt,queuedMessageCount:c.queue.length});};
  const answers=<T>(value:T)=>{if(silent)throw Error('BB does not answer');return value;};
  const contentOf=(message:Message)=>[{type:'text' as const,text:message.text,mentions:[]}];
  /** What the hook says to this message, or to this group of the queue. */
  const ask=(id:string,message:Message,group:Message[])=>{
    const c=chat(id),content=contentOf(message);
    return host.harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext({thread:{id,status:c.status},
      project:{id:c.projectId},host:{id:c.host},requestedExecution:{providerId:'acp-agy',model:c.model},attempt:'start-turn',
      originPluginId:message.by??null,input:{blocks:content,text:message.text},queuedMessages:group.map(entry=>makeQueueEntry({id:entry.id,threadId:id,
        createdAt:entry.at,content:contentOf(entry),initiator:entry.initiator??'user',payload:entry.reason===undefined?{kind:'inline'}:
          {kind:'retry',retryOfTurnRequestId:entry.retryOf!,attempt:2,reason:entry.reason}}))} as never));
  };
  const dispatch=async(id:string,message:Message,queued=false):Promise<'sent'|'queued'|'failed'|'rejected'>=>{
    const c=chat(id);
    message.at??=pool.now();
    const answer=await ask(id,message,queued?[message]:[]);
    if(slot&&answer.action==='proceed'){
      if(!queued)c.queue.push({...message,waiting:'No free slot'});
      return 'queued';
    }
    const at=c.queue.findIndex(waiting=>waiting.id===message.id);
    if(answer.action==='wait'){
      // Not again if the hook has removed it.
      if(at>=0)c.queue[at]!.waiting=answer.reason;else if(!queued)c.queue.push({...message,waiting:answer.reason});
      return 'queued';
    }
    if(answer.action==='reject')return 'rejected';
    expect(answer).toEqual({action:'proceed'});
    if(at>=0)c.queue.splice(at,1);
    return launch(id,message);
  };
  const launch=async(id:string,message:Message):Promise<'sent'|'failed'>=>{
    const c=chat(id),requestId=randomUUID();
    row(id,'client/turn/requested',{requestId,...(message.retryOf?{retryOfRequestId:message.retryOf}:{}),originPluginId:message.by??null,text:message.text,input:[{type:'text',text:message.text,mentions:[]}]});
    c.status='active';c.lastModel=c.model;
    if(!key.accepted){
      row(id,'system/error',{code:'thread_command_failed',message:'Command turn.submit failed',detail:KEY_LOCKED});
      c.status='error';
      const {behavior}=host.harness;
      await behavior.emitThreadEvent('thread.failed',{thread:thread(id),error:null} as never);
      await behavior.emitThreadEvent('turn.failed',makeTurnFailedEvent({threadId:id,requestId,attemptNumber:1,errorInfo:null}));
      return 'failed';
    }
    // BB resolves the instructions before it starts the agent.
    const hint=host.harness.registrations.instructionProvider!({threadId:id,projectId:c.projectId});
    const env=await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:c.host,projectId:c.projectId,threadId:id});
    const value=(name:string)=>env.find(entry=>entry.name===name)!.value as string;
    const send=async(body:object)=>{
      const response=await host.harness.behavior.fetchHttp('POST','/native/agy',{headers:{'x-bb-account-pool-token':value('OXI_AGY_NATIVE_TOKEN')},body:JSON.stringify(body)});
      return {code:response.status,...await response.json() as {leaseId?:string;accountId?:string;state?:string}};
    };
    const reply=await send({action:'acquire',executorId:value('OXI_AGY_NATIVE_EXECUTOR'),sessionId:randomUUID()});
    if(reply.code!==200){
      const code=/native-[a-z-]+|POOL_MAINTENANCE/.exec(JSON.stringify(reply))![0];
      row(id,'system/error',{code:'thread_command_failed',message:'Command turn.submit failed',
        // The launcher has no name of its own for a pause.
        detail:code==='POOL_MAINTENANCE'?'AGY session-refused reason=other':`agy: pool refused the session, httpStatus=${reply.code} code=${code}`});
      c.status='error';
      const {behavior}=host.harness;
      await behavior.emitThreadEvent('thread.failed',{thread:thread(id),error:null} as never);
      await behavior.emitThreadEvent('turn.failed',makeTurnFailedEvent({threadId:id,requestId,attemptNumber:1,errorInfo:null}));
      return 'failed';
    }
    // As the launcher does: it has chosen the profile by this name before it asked.
    expect(value('OXI_AGY_NATIVE_ACCOUNT')).toBe(reply.accountId);
    hints.push([message.text,hint]);
    c.delivered.push(`${message.text} @ ${value('OXI_AGY_NATIVE_EXECUTOR')}`);
    starts.push(`${id} ${reply.state}`);
    const end=async()=>{
      ends.delete(id);
      await send({action:'release',leaseId:reply.leaseId,stopped:true});
      c.status='idle';
      await host.harness.behavior.emitThreadEvent('thread.idle',{thread:thread(id),lastAssistantText:null} as never);
    };
    if(long.has(id)){ends.set(id,end);cuts.set(id,{requestId,release:()=>send({action:'release',leaseId:reply.leaseId,stopped:true}),poll:()=>send({action:'poll',leaseId:reply.leaseId})});}else await end();
    return 'sent';
  };
  /** The turns that still run, for a launcher that ends one of them. */
  const cuts=new Map<string,{requestId:string;release:()=>Promise<unknown>;poll:()=>Promise<unknown>}>(),questions=new Map<string,object[]>();
  /** The turn fails with this report of the launcher. `kept`: nobody has confirmed the end of its process. `ran`: how long the
   * turn has worked before, confirmed all the time. `slept`: how long the computer then slept before BB heard of the failure. */
  const breakOff=async(id:string,detail:string,{kept=false,told=true,ran=100_000,slept=0}:{kept?:boolean;told?:boolean;ran?:number;slept?:number}={})=>{
    const c=chat(id),{requestId,release,poll}=cuts.get(id)!,{behavior}=host.harness;
    for(let left=ran;left>0;left-=20_000){pool.advance(Math.min(left,20_000));await poll();}
    pool.advance(slept);
    cuts.delete(id);ends.delete(id);
    if(!kept)await release();
    row(id,'provider/error',{message:'Provider error',detail});
    c.status='error';
    if(told){
      await behavior.emitThreadEvent('thread.failed',{thread:thread(id),error:null} as never);
      await behavior.emitThreadEvent('turn.failed',makeTurnFailedEvent({threadId:id,requestId,attemptNumber:1,errorInfo:null}));
    }
    return release;
  };
  const sendMessage=vi.fn(async({threadId,mode,input}:{threadId:string;mode:string;input:Array<{text:string}>})=>{
    if(sendFails==='before'){sendFails=null;throw Error('BB is busy');}
    if(mode==='start'&&chat(threadId).status==='active')throw Error('already_active');
    const sent=await dispatch(threadId,{id:randomUUID(),text:input[0]!.text,by:'account-pool'});
    if(sendFails==='after'){sendFails=null;throw Error('The answer was lost');}
    if(sent==='rejected')throw Error('rejected');
    return sent==='queued'?{ok:true,delivery:'queued',queuedMessage:{}}:{ok:true,delivery:'sent'};
  });
  /** BB asks the hook again for every held message, in their order. */
  const recheck=async()=>{for(const [id,c] of chats)for(const message of [...c.queue])if(c.queue.includes(message))await dispatch(id,message,true);};
  const retry=vi.fn(async({threadId,turnRequestId,reason}:{threadId:string;turnRequestId:string;reason:string})=>{
    const c=chat(threadId),last=c.rows.filter(entry=>entry.type==='client/turn/requested').at(-1)!;
    if(c.status!=='error'||last.data.requestId!==turnRequestId)throw Error('no_failed_turn');
    const original=(last.data.retryOfRequestId??turnRequestId) as string,message={id:randomUUID(),text:last.data.text as string,retryOf:original,reason};
    return await dispatch(threadId,message)==='queued'?{ok:true,delivery:'queued',queuedMessageId:message.id}:{ok:true,delivery:'sent'};
  });
  const connect=()=>{
    const {sdk}=host.harness;
    sdk.stub('threads.get',(async({threadId}:{threadId:string})=>answers({...thread(threadId),environment:{hostId:chat(threadId).host}})) as never);
    sdk.stub('threads.defaultExecutionOptions',(async({threadId}:{threadId:string})=>{const {lastModel}=answers(chat(threadId));return lastModel===null?null:{model:lastModel};}) as never);
    sdk.stub('threads.list',(async({archived}:{archived?:boolean}={})=>answers([...chats.keys()].map(id=>({...thread(id),environmentHostId:chat(id).host}))
      .filter(entry=>archived!==false||entry.archivedAt===null))) as never);
    sdk.stub('threads.events.list',(async({threadId,types,limit}:{threadId:string;types:string[];limit:string})=>unread?Promise.reject(Error('BB does not answer')):answers(chat(threadId).rows
      .filter(entry=>types.includes(entry.type)).reverse().slice(0,Number(limit)).map(entry=>({threadId,...entry})))) as never);
    sdk.stub('threads.queue.list',(async({threadId}:{threadId?:string}={})=>answers([...chats].filter(([id])=>threadId===undefined||id===threadId)
      .flatMap(([id,c])=>c.queue.map(message=>makeQueueEntry({id:message.id,threadId:id,content:[{type:'text',text:message.text,mentions:[]}],initiator:message.initiator??'user',waitingOn:{kind:'plugin',pluginId:'account-pool',reason:message.waiting},
        payload:message.reason===undefined?{kind:'inline'}:{kind:'retry',retryOfTurnRequestId:message.retryOf!,attempt:2,reason:message.reason}}))))) as never);
    sdk.stub('threads.stop',(async({threadId}:{threadId:string})=>{if(stopFails-->0)throw Error('Host is not connected');stops.push(threadId);await onStop?.();return {ok:true};}) as never);
    sdk.stub('threads.retry',retry as never);
    sdk.stub('threads.send',sendMessage as never);
    sdk.stub('threads.interactions.list',(async({threadId}:{threadId:string})=>answers(questions.get(threadId)??[])) as never);
    sdk.stub('threads.queuedMessages.delete',(async({threadId,queuedMessageId}:{threadId:string;queuedMessageId:string})=>{
      chat(threadId).queue=chat(threadId).queue.filter(message=>message.id!==queuedMessageId);return {ok:true};}) as never);
    (host.bb.experimental_hooks as {recheck:unknown}).recheck=recheck;
  };
  connect();
  const cli=(...args:string[])=>host.harness.behavior.runCli(args);
  return {long,starts,launch,finish:async(id:string)=>ends.get(id)!(),pool,chats,chat,thread,stops,hints,retry,recheck,cli,logEntries:()=>host.harness.inspection.logEntries,
    send:(id:string,text:string,by?:string)=>dispatch(id,{id:randomUUID(),text,...(by?{by}:{})}),
    /** "Send now" of BB goes past the hook, and so did every message before this release. */
    past:(id:string,text:string,by?:string)=>launch(id,{id:randomUUID(),text,...(by?{by}:{})}),
    /** BB starts a turn while there is no plugin to ask. */
    blind:(id:string,text:string)=>{
      row(id,'client/turn/requested',{requestId:randomUUID(),originPluginId:null,text});
      row(id,'system/error',{code:'thread_command_failed',message:'Command turn.submit failed',detail:'This BB thread was started without its Account Pooler context.'});
      chat(id).status='error';
    },
    waiting:(id:string)=>chat(id).queue.map(message=>[message.text,message.waiting]),
    failure:(id:string)=>chat(id).rows.filter(entry=>entry.type==='system/error').at(-1)?.data.detail,
    disable:(id=EXECUTOR.accountId)=>cli('account','disable',id),enable:(id=EXECUTOR.accountId)=>cli('account','enable',id),
    move:(id:string,accountId=OTHER.accountId,expectedAccountId=EXECUTOR.accountId,more:{repeatFailedTurn?:boolean}={})=>
      pool.client('native.moveThread',{threadId:id,accountId,expectedAccountId,historyLoss:'accepted',...more}),
    /** What the header of the chat offers. */
    choices:async(id:string)=>(await pool.client('thread.accountChoices',{threadId:id}) as {native:{refusedTurn?:true}}).native,
    /** As if everything in this chat had happened that long ago. */
    age:(id:string,ms:number)=>{for(const entry of chat(id).rows)entry.createdAt-=ms;},
    /** BB's own provider-retry takes the refusal for an outage and queues the turn once more. */
    providerRetry:(id:string,reason='Provider unavailable')=>{
      const last=chat(id).rows.filter(entry=>entry.type==='client/turn/requested').at(-1)!;
      const message={id:randomUUID(),text:last.data.text as string,retryOf:last.data.requestId as string,reason};
      // It asks for a later time, so there is a row before the hook is asked.
      chat(id).queue.push({...message,waiting:''});
      return dispatch(id,message,true);
    },
    list:async(accountId=EXECUTOR.accountId)=>(await pool.client('native.accountChats',{accountId}) as NativeAccountChats).chats,
    count:async()=>(await pool.client('native.waitingChats',null) as NativeWaitingChats).waiting,
    /** The next stop is refused, before anything has been sent. */
    failStop:()=>{stopFails=1;},
    /** What BB's stop does to the process of the chat. */
    whenStopped:(run:()=>Promise<unknown>)=>{onStop=run;},
    silence:(value:boolean)=>{silent=value;},
    /** Puts back what a test has replaced. */
    connect,breakOff,questions,row,sendMessage,key,
    /** The whole queue goes out as one group. */
    askGroup:(id:string)=>ask(id,chat(id).queue[0]!,[...chat(id).queue]),
    /** BB asks the hook again for one held message only. */
    recheckOne:(id:string,messageId:string)=>dispatch(id,chat(id).queue.find(message=>message.id===messageId)!,true),
    /** Another plugin has no free slot for a new turn. */
    fullSlots:(value:boolean)=>{slot=value;},
    /** The next call of `threads.send` fails, before or after BB has taken the message. */
    failSend:(when:'before'|'after')=>{sendFails=when;},
    host:()=>host,
    /** Time passes, and the plugin looks at the turns that were cut. */
    pass:async(ms:number)=>{
      pool.advance(ms);
      await host.harness.behavior.runService('cut-turn-recovery').done;
      await new Promise(resolve=>setTimeout(resolve,220));
    },
    /** Only the log of the chat cannot be read. */
    hideLog:(value:boolean)=>{unread=value;},
    async restart(){host=await host.harness.lifecycle.reload(pool.plugin);pool.reloaded(host);connect();
      cleanups.push(stopService(host.harness.behavior.runService('lost-turn-recovery')));},
    database:()=>host.bb.storage.database(),
    start:()=>host.harness.behavior.runService('refused-turn-recovery').done,
    logs:()=>JSON.stringify(host.harness.inspection.logEntries)};
}
/** It runs as long as the plugin does. */
const stopService=(run:{controller:AbortController;done:Promise<unknown>})=>async()=>{run.controller.abort();await run.done;};
