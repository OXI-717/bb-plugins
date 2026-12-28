import type {BbPluginApi} from '@get-bb/plugin-sdk';

/** Longer than a normal stop, shorter than the 10 s BB gives a dispatch hook. */
const HOLD_MS=7_000;

/** BB names the account of a chat for every message, but its ACP bridge does not always use that. When the
 * process of a chat failed to start, the bridge keeps the launch and repeats it, old account included, until the
 * chat is stopped. So a chat whose account has changed is stopped once, and so is one whose key ended in the archive. That takes nothing from it: the next
 * message starts its process as after any pause. A running answer is never touched. */
export function registerNativeThreadRelease(bb:BbPluginApi){
  const due=new Set<string>(),running=new Map<string,Promise<void>>();
  const stop=async(threadId:string)=>{
    const {status}=await bb.sdk.threads.get({threadId});
    // Stopping it now would cut an answer off.
    if(status!=='idle'&&status!=='error')return;
    // First, so that another change during the stop asks for one more.
    due.delete(threadId);
    try{await bb.sdk.threads.stop({threadId});}catch(error){due.add(threadId);throw error;}
  };
  const settle=(threadId:string):Promise<void>|undefined=>{
    const current=running.get(threadId);
    // It may have read the status before the answer ended, so what is still due then is checked again.
    if(current)return current.then(()=>settle(threadId));
    if(!due.has(threadId))return undefined;
    const run=stop(threadId).catch(()=>bb.log.warn('Account Pooler could not unload a chat whose next start needs new settings; it is repeated before the next message.'))
      .finally(()=>running.delete(threadId));
    running.set(threadId,run);
    return run;
  };
  /** False when it is still going on after the hold. */
  const settled=async(threadId:string)=>{
    const run=settle(threadId);
    if(!run)return true;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([run.then(()=>true),new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),HOLD_MS);})]);}
    finally{clearTimeout(timer);}
  };
  for(const name of ['thread.idle','thread.failed'] as const)bb.events.on(name,({thread})=>settle(thread.id));
  bb.events.on('thread.deleted',({thread})=>{due.delete(thread.id);});
  return {
    /** The same, but nobody waits: the chat is stopped before its next message. */
    note:(threadId:string)=>{due.add(threadId);},
    /** The next launch of this chat needs another account. */
    request:(threadId:string)=>{due.add(threadId);return settled(threadId);},
    /** Ends the process of an idle chat now. False when an answer runs or the stop was refused. */
    unload:async(threadId:string)=>{
      const before=due.has(threadId);
      due.add(threadId);await settled(threadId);
      if(!due.has(threadId))return true;
      // Not done now, so not later either: nothing has been moved.
      if(!before)due.delete(threadId);
      return false;
    },
    /** Before a message starts a turn: the only moment when no answer can begin in between. */
    settled,
  };
}
export type NativeThreadRelease=ReturnType<typeof registerNativeThreadRelease>;
