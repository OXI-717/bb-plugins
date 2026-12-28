import type {BbPluginApi} from '@get-bb/plugin-sdk';
import {HOME_PROVIDER,type TurnRecovery} from './closed-chats.js';
import {isOvertaken} from './quota-wake.js';
import type {NativeAccountChat,NativeAccountChats,NativeWaitingChats} from './native-chats-wire.js';
import {readNames} from './native-priority-threads.js';
import type {NativeHomeChat,NativeThreadScope} from './native-sessions.js';

type Sdk=Pick<BbPluginApi['sdk'],'threads'|'projects'>;
const TIMEOUT_MS=10_000;
type Threads=Awaited<ReturnType<Sdk['threads']['list']>>;
type Bypassed=(threadId:string)=>boolean|Promise<boolean>;
const ownChats=(threads:Threads)=>threads.filter(thread=>thread.providerId===HOME_PROVIDER&&thread.environmentHostId!==null&&
  thread.archivedAt===null&&thread.deletedAt===null);
const scopeOf=(thread:Threads[number]):NativeThreadScope=>({threadId:thread.id,projectId:thread.projectId,hostId:thread.environmentHostId!,
  idle:thread.status==='idle'||thread.status==='error'});

/** The same chats that the cards list as waiting, only counted: one look at BB for all accounts. */
export async function countWaitingChats(sdk:Pick<Sdk,'threads'>,closed:(scopes:NativeThreadScope[])=>Promise<Array<{threadId:string;accountId:string}>>,
  bypassed:Bypassed):Promise<NativeWaitingChats>{
  const threads=await sdk.threads.list({archived:false,includeHidden:true,signal:AbortSignal.timeout(TIMEOUT_MS)});
  const waiting:Record<string,number>={};
  for(const {threadId,accountId} of await closed(ownChats(threads).map(scopeOf)))
    if(!await bypassed(threadId))waiting[accountId]=(waiting[accountId]??0)+1;
  return {waiting};
}

/** The chats that stay with this account, or with any account when none is named, as BB names them now. */
export async function listAccountChats(sdk:Sdk,homes:(scopes:NativeThreadScope[],accountId?:string)=>Promise<NativeHomeChat[]>,
  bypassed:Bypassed,repeats:TurnRecovery['repeats'],accountId?:string):Promise<NativeAccountChats>{
  const signal=AbortSignal.timeout(TIMEOUT_MS);
  const [threads,waiting,projects]=await Promise.all([
    sdk.threads.list({archived:false,includeHidden:true,signal}),
    sdk.threads.queue.list({signal}),
    readNames(()=>sdk.projects.list({includePersonal:true,signal})),
  ]);
  const own=ownChats(threads).sort((a,b)=>b.updatedAt-a.updatedAt);
  const found=new Map((await homes(own.map(scopeOf),accountId))
    .map(chat=>[chat.threadId,chat]));
  const chats=await Promise.all(own.map(async(thread):Promise<NativeAccountChat|null>=>{
    const home=found.get(thread.id);
    if(!home||await bypassed(thread.id))return null;
    return {id:thread.id,accountId:home.accountId,title:(thread.title??thread.titleFallback)?.trim()||null,project:projects.get(thread.projectId)||null,
      state:thread.status==='error'?'failed':thread.status==='idle'?'idle':'running',queued:waiting.filter(row=>row.threadId===thread.id&&!isOvertaken(row)).length,
      closed:home.closed,choices:home.accounts,...(home.autoMove?{autoMove:home.autoMove}:{}),...(await repeats(thread,signal)?{refusedTurn:true}:{})};
  }));
  return {chats:chats.filter(chat=>chat!==null)};
}
