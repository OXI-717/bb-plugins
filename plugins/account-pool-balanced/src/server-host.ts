import {closeSync,constants,fstatSync,openSync,readSync} from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {withSignals} from './linked-signal.js';
import {confirmsNativeHost} from './native-guard.js';

/** What BB itself reads, on every request, to name the machine its server runs on. */
const HOST_ID_FILE='host-id';
const MAX_NAME_BYTES=128;
const recordOf=z.object({id:z.string()});
/**
 * Why a read of the registry did not confirm the machine it asked for. `late` and `failed`: no
 * answer. `offline`: known, but not connected and active. `refused`: missing, denied, or an
 * answer about another machine.
 */
export type HostProblem='late'|'failed'|'offline'|'refused';
const denial=z.object({status:z.number().optional(),code:z.string().optional(),body:z.unknown().optional()});
const coded=z.object({code:z.string().optional(),body:z.object({code:z.string().optional()}).optional()});
const isAbort=z.object({name:z.literal('AbortError')});
/** Line by line the judgement of `directConnected` in VPN Guard (admission-catalog.ts, remote-evidence.ts). */
function problemOf(error:unknown):HostProblem {
  const denied=denial.safeParse(error).data;
  if(denied&&([401,403,404,410].includes(denied.status??0)||
    [denied.code,z.object({code:z.string()}).safeParse(denied.body).data?.code].some(code=>code==='host_not_found'||code==='host_unavailable')))return 'refused';
  const parsed=coded.safeParse(error).data,code=parsed?.body?.code??parsed?.code,message=error instanceof Error?error.message:'';
  if(code==='command_timeout'||code==='host_rpc_timeout'||/deadline|timed out|timeout/i.test(message))return 'late';
  if(message==='Host is not connected')return 'failed';
  return code==='request_cancelled'||isAbort.safeParse(error).success?'late':'failed';
}
/** Longer than any single request waits, so one that gives up does not discard BB's answer. */
export const HOST_LOOKUP_TIMEOUT_MS=15_000;

export interface ServerHostAccess {
  /** BB's own answer. It also waits for every remote access provider, up to 5 seconds. */
  config:(signal:AbortSignal)=>Promise<string|null>;
  /** Live registry record. BB refuses a removed machine. */
  host:(hostId:string,signal:AbortSignal)=>Promise<unknown>;
  dataDir:()=>string;
  lifetime:AbortSignal;
}

/**
 * Synchronous like BB's own read: a few bytes, and no extra turns of a busy event loop.
 * Null when there is no file. Anything BB should not read here either is an error.
 */
function readName(file:string):string|null {
  let fd:number;
  // Neither follow a link nor wait for a pipe.
  try {fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
  catch(error) {
    if((error as NodeJS.ErrnoException).code==='ENOENT')return null;
    throw Error('Pool server machine file is unusable');
  }
  try {
    const buffer=Buffer.alloc(MAX_NAME_BYTES+2);
    const size=fstatSync(fd).isFile()?readSync(fd,buffer,0,buffer.length,0):0;
    const name=buffer.toString('utf8',0,size).trim();
    if(size===buffer.length||!/^[A-Za-z0-9_-]+$/.test(name))throw Error('Pool server machine file is unusable');
    return name;
  } finally {closeSync(fd);}
}

function abortable<T>(operation:Promise<T>,signal:AbortSignal):Promise<T> {
  // A caller may leave before the shared answer fails.
  operation.catch(()=>undefined);
  if(signal.aborted)return Promise.reject(signal.reason);
  return new Promise<T>((resolve,reject)=>{
    const abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    void operation.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
  });
}

/**
 * Names the machine this server runs on. Every call observes it afresh: the file BB reads,
 * then the live registry record. No answer and no permission is kept.
 *
 * `system.config` gives the same name but answers only after checking all remote access
 * providers, which may run external commands. It stays the authority on what the file means:
 * the file is used only after BB has given the same name in this process.
 */
export function serverHostReader(access:ServerHostAccess) {
  let confirmed:string|null=null;
  // BB gave another name than the file. Ask BB every time until the two agree.
  let disputed:string|null=null;
  let confirming:Promise<void>|null=null;
  const named=()=>readName(path.join(access.dataDir(),HOST_ID_FILE));
  const bounded=<T>(work:(signal:AbortSignal)=>Promise<T>)=>withSignals([access.lifetime,AbortSignal.timeout(HOST_LOOKUP_TIMEOUT_MS)],work);
  function learn(answer:string|null) {
    const name=named();
    if(name===null)return;
    if(name===answer){confirmed=name;disputed=null;}
    else{confirmed=null;disputed=name;}
  }
  // Learns only what the file means. Its answer may predate a caller, so it is never returned.
  function confirm():Promise<void> {
    return confirming??=bounded(async signal=>learn(await abortable(access.config(signal),signal))).finally(()=>{confirming=null;});
  }
  async function observe(connected:boolean,signal?:AbortSignal,note?:(hostId:string,problem:HostProblem)=>void):Promise<string|null> {
    if(!signal)return bounded(own=>observe(connected,own,note));
    signal.throwIfAborted();
    const name=named();
    if(name!==null&&name!==confirmed&&name!==disputed)await abortable(confirm(),signal);
    let current:string|null=name;
    if(current===null||current!==confirmed) {
      current=await abortable(access.config(signal),signal);
      learn(current);
      if(current===null)return null;
    }
    // Only the registry can tell that the machine is gone. BB's configuration names it even then.
    const asked=current;
    const record=await abortable(access.host(asked,signal),signal).catch(error=>{note?.(asked,problemOf(error));throw error;});
    signal.throwIfAborted();
    const found=connected?confirmsNativeHost(record,current):recordOf.safeParse(record).data?.id===current;
    if(!found)note?.(asked,recordOf.safeParse(record).data?.id===asked?'offline':'refused');
    return found&&named()===name?current:null;
  }
  return {
    /** Ask BB in advance, so the first request does not wait for it. A failure is not remembered. */
    async warm():Promise<void> {
      try {
        if(named()!==null)await confirm();
      } catch {/* The first request asks again. */}
    },
    /** For Guard: null unless the machine is connected and active now. `note` learns why the registry did not confirm it. */
    connected:(signal?:AbortSignal,note?:(hostId:string,problem:HostProblem)=>void)=>observe(true,signal,note),
    /** For account routes: the machine's identity, whether or not its daemon is connected. */
    identity:(signal?:AbortSignal)=>observe(false,signal),
  };
}
