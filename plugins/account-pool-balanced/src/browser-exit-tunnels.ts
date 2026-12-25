/** The server side of an SSH exit used by an account browser. */
import {randomUUID} from 'node:crypto';
import net from 'node:net';
import {setTimeout as wait} from 'node:timers/promises';
import {z} from 'zod';
import {BrowserLaunchError,ianaTimezone} from './browser-profiles.js';
import {PULL_WAIT_MS} from './browser-exit-host.js';
import {ExitStreams,browserExitMethods,exitKeySchema,type ExitFrame} from './browser-exit-wire.js';
import type {PoolKvStorage} from './core-storage.js';

const KEY='browser-exit-tunnels-v1';
/** Longer than the wait on the other machine, so a quiet tunnel is not a broken one. */
const PULL_TIMEOUT_MS=PULL_WAIT_MS+15_000, CALL_TIMEOUT_MS=20_000;
/** A short network break or a plugin update on the other machine. After that the owner opens the browser again. */
const RETRY_MS=[500,1_000,2_000,5_000,10_000,15_000,30_000,30_000,30_000,30_000,30_000,30_000];
/** A tunnel that breaks sooner than this counts as another failed attempt. */
const STABLE_MS=30_000;
const MAX_TUNNELS=32;
/** In place of a machine: the browser runs beside the pool server, and so does its end of the tunnel. */
export const POOL_SERVER='pool-server';

const savedSchema=z.array(z.object({
  accountId:z.uuid(),hostId:z.string().min(1).max(160),key:exitKeySchema,
  timezone:z.string().refine(value=>ianaTimezone(value)!==null),
}).strict()).max(MAX_TUNNELS);
type Saved=z.infer<typeof savedSchema>[number];
type Methods=typeof browserExitMethods;
export type ExitCall=<M extends keyof Methods>(method:M,input:z.input<Methods[M]['input']>,
  options:{hostId:string;timeoutMs:number;signal:AbortSignal})=>Promise<z.output<Methods[M]['output']>>;

export interface ExitTunnelDeps {
  call:ExitCall;
  /** Loopback address of the account's exit, or null once the account no longer uses the exit with this key. */
  endpoint(accountId:string,key:string):URL|null;
  /** The full check of the assignment, also of the machine the pool runs on. Before every connection to the other machine. */
  assigned(accountId:string,key:string):Promise<boolean>;
  kv:Pick<PoolKvStorage,'get'|'set'>;
  onEvent?(event:'lost'|'restored'|'abandoned'):void;
  retryMs?:readonly number[];
}
interface Tunnel extends Saved {
  tunnelId:string;abort:AbortController;
  /** Settles when the other machine listens. Replaced on every reconnection. */
  ready:Promise<void>;
  /** Skips the pause before the next attempt. */
  hurry:()=>void;
}
const place=(accountId:string,hostId:string)=>`${hostId}\n${accountId}`;

export class BrowserExitTunnels {
  private readonly live=new Map<string,Tunnel>();
  private disposed=false;
  private tail:Promise<unknown>=Promise.resolve();
  constructor(private readonly deps:ExitTunnelDeps){}
  get size(){return this.live.size;}

  /** The one tunnel of this account on this machine. A second click joins it. */
  async ensure(input:{accountId:string;hostId:string;key:string;timezone:()=>Promise<string>}):Promise<{created:boolean;timezone:string}>{
    const {accountId,hostId,key}=input,at=place(accountId,hostId);
    const joined=()=>{
      const found=this.live.get(at),tunnel=found?.abort.signal.aborted?undefined:found;
      // The open browser belongs to the previous exit. It is never moved to another one.
      if(tunnel&&tunnel.key!==key)throw new BrowserLaunchError('close_browser_first','The account browser still uses its previous exit.');
      return tunnel;
    };
    let tunnel=joined(),created=false;
    if(!tunnel){
      const timezone=await input.timezone();
      tunnel=joined();
      if(!tunnel){tunnel=this.run({accountId,hostId,key,timezone});created=true;}
    }
    tunnel.hurry();
    try{await tunnel.ready;}
    catch{
      if(created)tunnel.abort.abort();
      throw new BrowserLaunchError('exit_tunnel_unavailable','The browser machine did not accept the exit tunnel.');
    }
    return {created,timezone:tunnel.timezone};
  }
  /** After a failed launch. A browser that is already open keeps its tunnel. */
  async release(accountId:string,hostId:string):Promise<void>{
    const tunnel=this.live.get(place(accountId,hostId));
    if(!tunnel)return;
    const {key,tunnelId}=tunnel;
    const answer=await this.deps.call('browserExitStop',{key,tunnelId},{hostId,timeoutMs:CALL_TIMEOUT_MS,signal:tunnel.abort.signal}).catch(()=>null);
    if(answer?.stopped)tunnel.abort.abort();
  }
  /** A plugin update leaves the browsers open. Their tunnels come back on the same address and the same exit. */
  async resume():Promise<void>{
    const saved=savedSchema.safeParse(await this.deps.kv.get(KEY));
    if(this.disposed||!saved.success)return;
    for(const item of saved.data){
      const assigned=await this.deps.assigned(item.accountId,item.key).catch(()=>false);
      if(this.disposed)return;
      if(assigned&&!this.live.has(place(item.accountId,item.hostId)))this.run(item).ready.catch(()=>undefined);
    }
    this.save();
  }
  /** Leaves the saved list for the next version of the plugin. */
  dispose(){
    this.disposed=true;
    for(const tunnel of this.live.values())tunnel.abort.abort();
  }

  private save(){
    if(this.disposed)return;
    const list=[...this.live.values()].slice(-MAX_TUNNELS).map(({accountId,hostId,key,timezone})=>({accountId,hostId,key,timezone}));
    // Without the record only the return after an update is lost.
    this.tail=this.tail.then(()=>this.deps.kv.set(KEY,list)).catch(()=>undefined);
  }
  private run(saved:Saved):Tunnel{
    const {accountId,hostId,key,timezone}=saved;
    const tunnel:Tunnel={accountId,hostId,key,timezone,tunnelId:'',abort:new AbortController(),ready:Promise.resolve(),hurry:()=>{}};
    tunnel.ready=this.start(tunnel);
    this.live.set(place(accountId,hostId),tunnel);
    this.save();
    void this.carry(tunnel).finally(()=>{
      tunnel.abort.abort();
      if(this.live.get(place(accountId,hostId))===tunnel)this.live.delete(place(accountId,hostId));
      this.save();
    });
    return tunnel;
  }
  private async start(tunnel:Tunnel):Promise<void>{
    if(!await this.deps.assigned(tunnel.accountId,tunnel.key))throw Error('The exit is no longer assigned.');
    tunnel.abort.signal.throwIfAborted();
    tunnel.tunnelId=randomUUID();
    await this.deps.call('browserExitStart',{key:tunnel.key,tunnelId:tunnel.tunnelId},
      {hostId:tunnel.hostId,timeoutMs:CALL_TIMEOUT_MS,signal:tunnel.abort.signal});
  }
  private async carry(tunnel:Tunnel):Promise<void>{
    const {signal}=tunnel.abort,pauses=this.deps.retryMs??RETRY_MS;
    let failures=0,lost=false;
    while(!signal.aborted){
      try{
        await tunnel.ready;
        const began=performance.now();
        if(lost){lost=false;this.deps.onEvent?.('restored');}
        try{await this.pump(tunnel);return;/* The browser closed. */}
        finally{if(performance.now()-began>STABLE_MS)failures=0;}
      }catch{/* The reason may name the machine; the event is enough. */}
      if(signal.aborted)return;
      if(!lost){lost=true;this.deps.onEvent?.('lost');}
      if(failures>=pauses.length||!this.deps.endpoint(tunnel.accountId,tunnel.key)){this.deps.onEvent?.('abandoned');return;}
      const pause=new AbortController();
      const next=wait(pauses[failures++]!,undefined,{signal:AbortSignal.any([signal,pause.signal]),ref:false}).catch(()=>undefined)
        .then(()=>{signal.throwIfAborted();return this.start(tunnel);});
      next.catch(()=>undefined);
      tunnel.ready=next;tunnel.hurry=()=>pause.abort();
    }
  }
  private async pump(tunnel:Tunnel):Promise<void>{
    const {key,tunnelId,hostId}=tunnel,stop=new AbortController();
    const signal=AbortSignal.any([tunnel.abort.signal,stop.signal]);
    const streams=new ExitStreams(()=>{
      // A changed assignment closes the exit to new connections of a browser that is still open.
      const endpoint=this.deps.endpoint(tunnel.accountId,key);
      return endpoint?net.connect({host:'127.0.0.1',port:Number(endpoint.port),family:4}):null;
    });
    const pull=async()=>{
      while(true){
        signal.throwIfAborted();
        const answer=await this.deps.call('browserExitPull',{key,tunnelId},{hostId,timeoutMs:PULL_TIMEOUT_MS,signal});
        streams.receive(answer.frames);
        if(!answer.open)return;
      }
    };
    const push=async()=>{
      while(true){
        const frames:ExitFrame[]=await streams.next(60_000,signal);
        signal.throwIfAborted();
        if(!frames.length)continue;
        if(!(await this.deps.call('browserExitPush',{key,tunnelId,frames},{hostId,timeoutMs:CALL_TIMEOUT_MS,signal})).open)return;
      }
    };
    const both=[pull(),push()];
    // The slower call may answer much later when the other machine is gone.
    for(const side of both)side.catch(()=>undefined);
    try{await Promise.race(both);}
    finally{stop.abort();streams.end();}
  }
}
