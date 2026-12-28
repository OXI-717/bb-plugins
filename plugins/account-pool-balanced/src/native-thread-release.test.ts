import {randomUUID} from 'node:crypto';
import {makeMessageDispatchHookContext,makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {EXECUTOR,startNativeOwnerPool} from './native-owner-test-fixture.js';

const OTHER={...EXECUTOR,id:'executor-other',accountId:'subscription-other',label:'Other Google'};
const scope={hostId:'host-one',projectId:'project-one',threadId:'thread-one'};
const cleanups:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{vi.useRealTimers();for(const cleanup of cleanups.splice(0).reverse())await cleanup();});

/** One chat as BB 0.52 runs it: the variables are asked for every message, but after a failed start the
 * ACP bridge starts the chat with the variables of that start, until the chat is stopped. */
async function chat(){
  const pool=await startNativeOwnerPool([EXECUTOR,OTHER]);
  cleanups.push(()=>pool.dispose());
  const {sdk,behavior,registrations}=pool.host.harness;
  type Launch={executor:string;account:string;token:string};
  let status='idle',archivedAt:number|null=null,kept:Launch|undefined,stopFails=false;
  const stops:string[]=[];
  const thread=()=>makeThreadResponse({id:scope.threadId,providerId:'acp-agy',projectId:scope.projectId,status:status as 'idle',archivedAt});
  // The repeat of refused turns has tests of its own.
  sdk.stub('threads.list',(async()=>[]) as never);
  let statusDelay=0,statusReads=0;
  sdk.stub('threads.get',(async(input:{include?:string})=>{
    // Only the unloading asks for the status alone.
    if(!input.include)statusReads++;
    const read={...thread(),environment:{hostId:scope.hostId}};
    if(statusDelay)await new Promise(resolve=>setTimeout(resolve,statusDelay));
    return read;
  }) as never);
  const stop=vi.fn(async()=>{stops.push(status);if(stopFails)throw Error('Host is not connected');kept=undefined;return {ok:true};});
  sdk.stub('threads.stop',stop as never);
  const send=async(token:string,body:object)=>{
    const response=await behavior.fetchHttp('POST','/native/agy',{headers:{'x-bb-account-pool-token':token},body:JSON.stringify(body)});
    return {code:response.status,...await response.json() as {leaseId?:string;accountId?:string;state?:string;error?:unknown}};
  };
  const settle=async(next:'idle'|'error')=>{
    status=next;
    await behavior.emitThreadEvent(next==='idle'?'thread.idle':'thread.failed',{thread:thread(),...(next==='idle'?{lastAssistantText:null}:{error:null})} as never);
    await new Promise(resolve=>setTimeout(resolve,20));
  };
  const dispatch=()=>registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext({
    thread:{id:scope.threadId,status:status as 'idle'},project:{id:scope.projectId},host:{id:scope.hostId},requestedExecution:{providerId:'acp-agy'},attempt:'start-turn'}));
  /** One message of the owner; without `hooked` as "Send now" sends it. It answers with the account that took it, or with the refusal. */
  const message=async({hooked=true,finish=true}={})=>{
    if(hooked)expect(await dispatch()).toEqual({action:'proceed'});
    const env=await behavior.resolveProviderEnv('acp-agy',scope),value=(name:string)=>env.find(entry=>entry.name===name)!.value as string;
    const launch=kept??{executor:value('OXI_AGY_NATIVE_EXECUTOR'),account:value('OXI_AGY_NATIVE_ACCOUNT'),token:value('OXI_AGY_NATIVE_TOKEN')};
    status='active';
    const reply=await send(launch.token,{action:'acquire',executorId:launch.executor,sessionId:randomUUID()});
    if(reply.code!==200){kept=launch;await settle('error');return JSON.stringify(reply).match(/native-[a-z-]+/)?.[0];}
    // As the launcher does: it has chosen the profile by this name before it asked.
    expect(launch.account).toBe(reply.accountId);
    if(finish){await send(launch.token,{action:'release',leaseId:reply.leaseId,stopped:true});await settle('idle');}
    return launch.executor;
  };
  const archive=async(on:boolean)=>{archivedAt=on?1:null;await behavior.emitThreadEvent(on?'thread.archived':'thread.unarchived',{thread:thread()} as never);};
  const configure=async(executor:object)=>expect((await pool.runCli(['native','configure',JSON.stringify(executor)])).exitCode).toBe(0);
  const move=(accountId:string,expectedAccountId:string)=>pool.client('native.moveThread',{threadId:scope.threadId,accountId,expectedAccountId,historyLoss:'accepted'});
  return {pool,stops,stop,send,archive,message,move,configure,settle,dispatch,running:()=>{status='active';},failStops:(value:boolean)=>{stopFails=value;},
    slowStatus:(ms:number)=>{statusDelay=ms;},statusReads:()=>statusReads};
}

describe('an archived chat',()=>{
  it('keeps its key until its process has given the slot back',async()=>{
    const f=await chat();
    const env=await f.pool.host.harness.behavior.resolveProviderEnv('acp-agy',scope),value=(name:string)=>env.find(entry=>entry.name===name)!.value as string;
    const token=value('OXI_AGY_NATIVE_TOKEN');
    const {leaseId}=await f.send(token,{action:'acquire',executorId:value('OXI_AGY_NATIVE_EXECUTOR'),sessionId:randomUUID()});
    await f.settle('idle');
    await f.archive(true);
    expect((await f.send(token,{action:'poll',leaseId})).code).toBe(200);
    expect((await f.send(token,{action:'release',leaseId,stopped:true})).code).toBe(200);
    await f.settle('idle');
    expect((await f.send(token,{action:'poll',leaseId})).code).toBe(401);
  });
  it('starts with its new key after the return, also when its last launch had failed',async()=>{
    const f=await chat();
    await f.message();
    await f.configure({...EXECUTOR,enabled:false});
    expect(await f.message({hooked:false})).toBe('native-chat-account-unavailable');
    await f.archive(true);
    await f.configure(EXECUTOR);
    await f.archive(false);
    expect(await f.message()).toBe(EXECUTOR.id);
    expect(f.stops).toHaveLength(1);
  });
});

describe('a chat whose account has changed',()=>{
  it('goes on with the new account at the next message, also after the old one refused it',async()=>{
    const f=await chat();
    expect(await f.message()).toBe(EXECUTOR.id);
    await f.configure({...EXECUTOR,enabled:false});
    expect(await f.message({hooked:false})).toBe('native-chat-account-unavailable');
    // Nothing to change yet: its account is still this one.
    expect(f.stops).toEqual([]);
    await f.move(OTHER.accountId,EXECUTOR.accountId);
    expect(await f.message()).toBe(OTHER.id);
    expect(f.stops).toEqual(['error']);
    expect(await f.message()).toBe(OTHER.id);
    expect(f.stops).toHaveLength(1);
  });
  it('goes back to the former account in the same way',async()=>{
    const f=await chat();
    await f.message();
    await f.move(OTHER.accountId,EXECUTOR.accountId);
    await f.configure({...OTHER,enabled:false});
    expect(await f.message({hooked:false})).toBe('native-chat-account-unavailable');
    await f.move(EXECUTOR.accountId,OTHER.accountId);
    expect(await f.message()).toBe(EXECUTOR.id);
  });
  it('lets a running answer end first',async()=>{
    const f=await chat();
    await f.message();
    f.running();
    await f.move(OTHER.accountId,EXECUTOR.accountId);
    expect(f.stop).not.toHaveBeenCalled();
    await f.settle('idle');
    expect(f.stops).toEqual(['idle']);
    expect(await f.message()).toBe(OTHER.id);
  });
  it('is refused at most once when the first stop did not work, or went past the hook',async()=>{
    const f=await chat();
    await f.message();
    await f.configure({...EXECUTOR,enabled:false});
    await f.message({hooked:false});
    f.failStops(true);
    // The move itself is done; the stop is repeated later.
    expect(await f.move(OTHER.accountId,EXECUTOR.accountId)).toMatchObject({currentAccountId:OTHER.accountId});
    f.failStops(false);
    // "Send now" of a queued message skips the hook of BB.
    expect(await f.message({hooked:false})).toBe('native-chat-account-moved');
    await vi.waitFor(()=>expect(f.stops.length).toBeGreaterThan(1));
    expect(await f.message({hooked:false})).toBe(OTHER.id);
  });
  it('is unloaded when its answer ends while its status is being read',async()=>{
    const f=await chat();
    await f.message();
    f.running();
    f.slowStatus(50);
    const moved=f.move(OTHER.accountId,EXECUTOR.accountId);
    await vi.waitFor(()=>expect(f.statusReads()).toBeGreaterThan(0));
    await f.settle('idle');
    await moved;
    await vi.waitFor(()=>expect(f.stops).toEqual(['idle']));
  });
  it('is unloaded also when its account was removed instead',async()=>{
    const f=await chat();
    await f.message();
    await f.configure({...EXECUTOR,enabled:false});
    await f.message({hooked:false});
    expect((await f.pool.runCli(['native','remove',EXECUTOR.accountId,'--confirmed'])).exitCode).toBe(0);
    expect(await f.message()).toBe('native-executor-denied');
    await vi.waitFor(()=>expect(f.stops).toHaveLength(1));
    expect(await f.message()).toBe(OTHER.id);
  });
  it('holds a message while the stop takes long, and never longer than BB waits for the answer',async()=>{
    const f=await chat();
    await f.message();
    let finish=()=>{};
    f.stop.mockImplementation(()=>new Promise(resolve=>{finish=()=>resolve({ok:true});}));
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const moved=f.move(OTHER.accountId,EXECUTOR.accountId);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await moved).toMatchObject({currentAccountId:OTHER.accountId});
    const held=f.dispatch();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await held).toMatchObject({action:'wait',reason:'Чат переходит на другой аккаунт / The chat is moving to another account'});
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(await f.dispatch()).toEqual({action:'proceed'});
    expect(f.stop).toHaveBeenCalledTimes(1);
  });
});
