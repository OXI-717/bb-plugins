/**
 * Carries the account browser's connections between its Mac and the pool server
 * over BB's own authenticated host calls. An SSH exit listens on the server's
 * loopback only: the Mac receives neither its address nor any key, and no port opens.
 */
import type {Socket} from 'node:net';
import {setImmediate as endOfTurn} from 'node:timers/promises';
import {z} from 'zod';

/** Largest piece of one connection, and of one call, before base64. */
const CHUNK_BYTES=64*1024, BATCH_BYTES=256*1024;
/** Unsent bytes that pause every source, and undelivered bytes that pause one peer stream. */
const QUEUE_BYTES=1024*1024, STREAM_BYTES=256*1024;
/** A peer that ignores the pause cannot fill the memory. */
const STREAM_LIMIT_BYTES=16*1024*1024;
const MAX_STREAMS=256, MAX_FRAMES=4096;

const stream=z.number().int().positive();
/** o: open, d: data, c: closed, p: pause the source, r: resume it. */
const frameSchema=z.union([
  z.tuple([z.literal('d'),stream,z.string().max(Math.ceil(CHUNK_BYTES/3)*4)]),
  z.tuple([z.enum(['o','c','p','r']),stream]),
]);
export type ExitFrame=z.infer<typeof frameSchema>;
const frames=z.array(frameSchema).max(MAX_FRAMES);

/** Names one account on one version of one exit. It is an identifier, not a credential. */
export const exitKeySchema=z.string().regex(/^[a-f0-9]{24}$/);
const tunnel={key:exitKeySchema,tunnelId:z.uuid()};
export const browserExitMethods={
  /** Listen for the browser. A repeated start continues the same address under a new tunnel. */
  browserExitStart:{input:z.object(tunnel).strict(),output:z.object({started:z.literal(true)}).strict()},
  /** Bytes from the browser. `open: false` means the browser has closed. */
  browserExitPull:{input:z.object(tunnel).strict(),output:z.object({open:z.boolean(),frames}).strict()},
  browserExitPush:{input:z.object({...tunnel,frames}).strict(),output:z.object({open:z.boolean()}).strict()},
  /** Drop a tunnel that no browser uses. */
  browserExitStop:{input:z.object(tunnel).strict(),output:z.object({stopped:z.boolean()}).strict()},
};

interface Entry {socket:Socket;peerPaused:boolean;askedPause:boolean}

/** One end of the tunnel. Both ends run the same code; only the server opens connections on request. */
export class ExitStreams {
  private readonly entries=new Map<number,Entry>();
  private queue:ExitFrame[]=[];
  private queued=0;
  private held=false;
  private ended=false;
  private wake:(()=>void)|null=null;
  /** `open` answers the peer's request for a connection; null refuses it. */
  constructor(private readonly open:(()=>Socket|null)|null=null){}
  get size(){return this.entries.size;}

  attach(id:number,socket:Socket,first?:Buffer):boolean {
    socket.on('error',()=>{});
    if(this.ended||this.entries.size>=MAX_STREAMS){socket.destroy();return false;}
    const entry:Entry={socket,peerPaused:false,askedPause:false};
    this.entries.set(id,entry);
    socket.on('data',chunk=>this.data(id,chunk));
    socket.on('close',()=>{if(this.entries.get(id)===entry){this.entries.delete(id);this.push(['c',id]);}});
    if(!this.open)this.push(['o',id]);
    if(first?.length)this.data(id,first);
    if(this.held)socket.pause();
    return true;
  }
  private push(frame:ExitFrame){
    if(this.ended)return;
    this.queue.push(frame);this.wake?.();
  }
  private data(id:number,chunk:Buffer){
    if(this.ended)return;
    this.queued+=chunk.length;
    for(let at=0;at<chunk.length;at+=CHUNK_BYTES)this.push(['d',id,chunk.subarray(at,at+CHUNK_BYTES).toString('base64')]);
    if(!this.held&&this.queued>QUEUE_BYTES){this.held=true;for(const {socket} of this.entries.values())socket.pause();}
  }
  receive(incoming:readonly ExitFrame[]){
    for(const frame of incoming){
      if(this.ended)return;
      const [kind,id]=frame;
      if(kind==='o'){
        // Only the browser's side starts connections.
        if(!this.open||this.entries.has(id))throw Error('Unexpected tunnel frame');
        const socket=this.open();
        if(!socket||!this.attach(id,socket))this.push(['c',id]);
        continue;
      }
      const entry=this.entries.get(id);
      if(!entry)continue; // Already closed here; the peer learns that from its own `c`.
      const {socket}=entry;
      if(kind==='d'){
        const flushed=socket.write(Buffer.from(frame[2],'base64'));
        if(socket.writableLength>STREAM_LIMIT_BYTES)socket.destroy();
        else if(!flushed&&!entry.askedPause&&socket.writableLength>STREAM_BYTES){
          entry.askedPause=true;this.push(['p',id]);
          socket.once('drain',()=>{entry.askedPause=false;if(this.entries.get(id)===entry)this.push(['r',id]);});
        }
      }else if(kind==='c'){this.entries.delete(id);socket.destroySoon();}
      else if(kind==='p'){entry.peerPaused=true;socket.pause();}
      else{entry.peerPaused=false;if(!this.held)socket.resume();}
    }
  }
  private take():ExitFrame[]{
    let bytes=0,count=0;
    while(count<this.queue.length&&count<MAX_FRAMES&&bytes<BATCH_BYTES){
      const frame=this.queue[count++]!;
      if(frame[0]==='d')bytes+=Buffer.byteLength(frame[2],'base64');
    }
    this.queued-=bytes;
    if(this.held&&this.queued<QUEUE_BYTES/2){
      this.held=false;
      for(const {socket,peerPaused} of this.entries.values())if(!peerPaused)socket.resume();
    }
    return this.queue.splice(0,count);
  }
  /** The next batch, or an empty one after `waitMs`, an abort or the end. */
  async next(waitMs:number,signal?:AbortSignal):Promise<ExitFrame[]>{
    if(!this.queue.length&&!this.ended&&!signal?.aborted)await new Promise<void>(resolve=>{
      const done=()=>{clearTimeout(timer);signal?.removeEventListener('abort',done);this.wake=null;resolve();};
      const timer=setTimeout(done,waitMs);
      signal?.addEventListener('abort',done,{once:true});
      this.wake=done;
    });
    // One burst of small reads travels in one call.
    if(this.queue.length)await endOfTurn();
    return this.take();
  }
  /** Cut every connection. Lost bytes cannot be replayed, so nothing survives a broken tunnel. */
  end(){
    this.ended=true;this.queue=[];this.queued=0;
    for(const {socket} of this.entries.values())socket.destroy();
    this.entries.clear();this.wake?.();
  }
}
