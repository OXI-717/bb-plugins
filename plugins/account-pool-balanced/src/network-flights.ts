import type {PoolMaintenance} from './maintenance.js';
import type {PoolProvider} from './contracts.js';
import {linkSignals} from './linked-signal.js';
import {GuardRequiredError} from './network-errors.js';

/**
 * How long responses that were already admitted may continue while the Guard cannot be
 * read at all (timeout or failed call). An explicit refusal, an invalid decision or missing
 * VPN evidence is never tolerated, and new requests are refused from the first failed read.
 */
export const GUARD_UNREADABLE_GRACE_MS = 30_000;
/** The Guard gave no answer. It did not refuse, and nothing indicates the network changed. */
export function guardUnreadable(error:unknown):boolean {
  return error instanceof GuardRequiredError && error.code==='VPN_GUARD_UNAVAILABLE' &&
    (error.failureReason==='timeout'||error.failureReason==='rpc_failed');
}

/**
 * When a request ends because the plugin stops. An open response may finish. A login refresh
 * may finish too, because the provider has possibly replaced the old token already.
 */
export type StopRule='at-once'|'before-response'|'never';

/** How long open responses go on when no other version of the plugin has started. */
const SUCCESSOR_WAIT_MS=30_000;
type OpenResponses={active:Map<AbortController,PoolProvider>;keeper:object|null};
/**
 * An update leaves responses of the previous version open. All versions in this process share
 * the list, so the running one checks the network for every response and can stop it.
 */
export function processOpenResponses():OpenResponses {
  const key=Symbol.for('bb-plugin-account-pool-balanced/open-responses/1');
  const scope=globalThis as unknown as Record<symbol,OpenResponses|undefined>;
  return scope[key]??={active:new Map(),keeper:null};
}

/** Outside the class: this wait must not keep the stopped version, only the shared list. */
function endWithoutSuccessor(open:OpenResponses,keeper:object):void {
  setTimeout(()=>{
    if(open.keeper!==keeper)return;
    for(const controller of [...open.active.keys()])controller.abort(new Error('Account Pooler stopped before the upstream response completed.'));
  },SUCCESSOR_WAIT_MS).unref();
}

export type StreamIdentity={requestId:string;threadId:string|null};
export type CursorStream={requestId:string;threadId:string;bytesRead:number;contentType:string};

export class NetworkFlights {
  private readonly active:Map<AbortController,PoolProvider>;
  private readonly cursorBodies=new Map<AbortController,CursorStream>();
  private readonly unreadableSince=new Map<PoolProvider,number>();
  private inherited:AbortController[]=[];
  /** Stands for this version in the shared list, which outlives it. */
  private readonly keeper={};
  cursorStreams(threadId:string):CursorStream[]{return [...this.cursorBodies.values()].filter(s=>s.threadId===threadId).map(s=>({...s}));}
  interruptCursorStream(requestId:string,threadId:string):boolean {
    for(const [owner,stream] of this.cursorBodies) if(stream.requestId===requestId&&stream.threadId===threadId&&stream.bytesRead>0){
      owner.abort(new Error('Controlled Cursor stream interruption'));return true;
    }
    return false;
  }
  constructor(private readonly upstream:typeof fetch,private readonly stopped:()=>AbortSignal,private readonly check:(provider:PoolProvider)=>Promise<void>,private readonly selectFetch:(provider:PoolProvider,model:boolean)=>typeof fetch=()=>upstream,private maintenance?:PoolMaintenance,private readonly now:()=>number=Date.now,
    /** The pool's own requirement that holds without the Guard (its last answer, local VPN evidence). */
    private readonly withoutGuard:(provider:PoolProvider)=>Promise<void>=async()=>{},
    private readonly open:OpenResponses={active:new Map(),keeper:null}) {this.active=open.active;}
  /** This version checks the open responses from now on, including those of the previous one. */
  start():void{this.open.keeper=this.keeper;this.inherited=[...this.active.keys()];}
  /** Ends the responses of the previous version, which the hub of this version does not know. */
  interruptInherited(reason:unknown):void{for(const controller of this.inherited.splice(0))controller.abort(reason);}
  /** Without a successor nobody would check the network for the responses that are still open. */
  stop():void{endWithoutSuccessor(this.open,this.keeper);}
  /**
   * Null while an unanswered Guard read is still inside the grace for running responses;
   * otherwise the reason to stop them. Guard silence never suspends the pool's own
   * requirement: when that fails, its error is the reason, with no allowance.
   */
  private async refusal(provider:PoolProvider,error:unknown):Promise<unknown> {
    if(!guardUnreadable(error)){this.unreadableSince.delete(provider);return error;}
    try{await this.withoutGuard(provider);}catch(own){this.unreadableSince.delete(provider);return own;}
    const now=this.now(),since=this.unreadableSince.get(provider)??now;
    this.unreadableSince.set(provider,since);
    return now-since<GUARD_UNREADABLE_GRACE_MS?null:error;
  }
  get size(){return this.active.size;}
  async enforce() {
    for(const provider of new Set(this.active.values())) {
      try {await this.check(provider);this.unreadableSince.delete(provider);} catch(error) {
        const reason=await this.refusal(provider,error);
        if(reason===null)continue;
        for(const [controller,current] of this.active) if(current===provider) controller.abort(reason);
      }
    }
    // A provider with no running response has nothing to tolerate: start afresh next time.
    for(const provider of this.unreadableSince.keys())if(![...this.active.values()].includes(provider))this.unreadableSince.delete(provider);
  }
  async fetch(provider:PoolProvider,input:RequestInfo|URL,init?:RequestInit,onStop:StopRule='at-once',admit?: (send:()=>Promise<Response>)=>Promise<Response>,requestCheck?:()=>Promise<void>, accountFetch?:typeof fetch,onBodyError?:(error:unknown,bytesRead:number)=>void,identity?:StreamIdentity):Promise<Response> {
    const maintenanceSignal=this.maintenance?.signal;
    this.maintenance?.assertAllowed();
    const check=requestCheck??(()=>this.check(provider));
    await check();
    const owner=new AbortController();
    const stopped=onStop==='before-response'?this.stopped():undefined;
    const {signal,release:unlink}=linkSignals(owner.signal,maintenanceSignal,onStop==='at-once'?this.stopped():undefined,init?.signal,input instanceof Request?input.signal:undefined);
    if(stopped?.aborted)unlink();
    signal.throwIfAborted();
    stopped?.throwIfAborted();
    const refuse=()=>owner.abort(stopped!.reason);
    stopped?.addEventListener('abort',refuse,{once:true});
    this.active.set(owner,provider);
    let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
    let downstream:ReadableStreamDefaultController<Uint8Array>|undefined;
    let finished=false,bytesRead=0;
    const report=(error:unknown)=>{try{onBodyError?.(error,bytesRead);}catch{/* Diagnostics cannot change forwarding. */}};
    // Until here, the end of the body, every source can still end the response.
    const release=()=>{this.cursorBodies.delete(owner);this.active.delete(owner);signal.removeEventListener('abort',abort);unlink();};
    const abort=()=>{
      if(finished)return;
      if(reader&&owner.signal.aborted)report(signal.reason);
      finished=true;
      downstream?.error(signal.reason);
      void reader?.cancel(signal.reason).catch(()=>undefined);
      release();
    };
    signal.addEventListener('abort',abort,{once:true});
    let response:Response|undefined;
    try {
      // A request with the access of an account goes to the address it was made for and nowhere else.
      const send=()=>{signal.throwIfAborted();this.maintenance?.assertAllowed();return (accountFetch??this.selectFetch(provider,onStop==='before-response'))(input,{...init,redirect:'error',signal});};
      response=await (admit?admit(send):send());
      signal.throwIfAborted();
      // The request was admitted by a successful check just before dispatch. If the
      // repeat read merely gets no answer, the periodic enforcement decides within its grace.
      try{await check();}catch(error){const reason=await this.refusal(provider,error);if(reason!==null)throw reason;}
      signal.throwIfAborted();
      stopped?.removeEventListener('abort',refuse);
      if(!response.body){finished=true;release();return response;}
      reader=response.body.getReader();
      const cursorBody=provider==='cursor'&&identity?.threadId?{requestId:identity.requestId,threadId:identity.threadId,bytesRead:0,contentType:['text/event-stream','application/connect+proto','application/connect+json'].includes(response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()??'')?response.headers.get('content-type')!.split(';')[0]!.trim().toLowerCase():'other'}:undefined;
      if(cursorBody)this.cursorBodies.set(owner,cursorBody);
      const body=new ReadableStream<Uint8Array>({
        start(controller){downstream=controller;},
        async pull(controller){
          try {
            const next=await reader!.read();if(finished)return;
            if(next.done){finished=true;release();controller.close();}else {bytesRead+=next.value.byteLength;if(cursorBody)cursorBody.bytesRead=bytesRead;controller.enqueue(next.value);}
          } catch(error){if(!finished){report(error);finished=true;release();controller.error(error);}}
        },
        cancel(reason){
          // The transport hears the owner only while they are linked.
          finished=true;owner.abort(reason);release();
          // Abort can already have errored the reader. Cleanup must not mask
          // the HTTP status or delay the caller if the source never settles.
          void reader!.cancel(reason).catch(()=>undefined);
        },
      });
      return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
    } catch(error) {
      stopped?.removeEventListener('abort',refuse);
      finished=true;owner.abort(error);release();
      void response?.body?.cancel(error).catch(()=>undefined);
      throw error;
    }
  }
}
