/** The browser side of an SSH exit: a private Unix socket that only the account browser's supervisor uses. */
import net from 'node:net';
import {lstat,mkdir,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ExitStreams,type ExitFrame} from './browser-exit-wire.js';

export const PULL_WAIT_MS=15_000;
const SETUP_MS=5_000;
export interface ExitHostTimes {
  /** For the browser to start after the tunnel. */
  browserMs:number;
  /** For the supervisor to come back after its connection ended. */
  returnMs:number;
  /** Without a call from the server the tunnel has no other end. */
  serverMs:number;
}
const TIMES:ExitHostTimes={browserMs:90_000,returnMs:3_000,serverMs:45_000};

interface Tunnel {key:string;tunnelId:string}
interface Exit {
  tunnelId:string;server:net.Server;socketPath:string;streams:ExitStreams;
  holds:Set<net.Socket>;browser?:NodeJS.Timeout;peer?:NodeJS.Timeout;
}

/** The supervisor keeps one connection that starts with HOLD while its browser lives. The others are CONNECT requests. */
function classify(socket:net.Socket,hold:()=>void,connect:(first:Buffer)=>void){
  let bytes=Buffer.alloc(0);
  const timer=setTimeout(()=>socket.destroy(),SETUP_MS);
  const data=(chunk:Buffer)=>{
    bytes=Buffer.concat([bytes,chunk]);
    const text=bytes.toString('latin1',0,8);
    if(!text.startsWith('HOLD\n')&&bytes.length<8)return;
    clearTimeout(timer);socket.off('data',data);
    if(text.startsWith('HOLD\n'))hold();
    else if(text==='CONNECT ')connect(bytes);
    else socket.destroy();
  };
  socket.on('error',()=>{}).on('close',()=>clearTimeout(timer)).on('data',data);
}

export class BrowserExitHost {
  private readonly exits=new Map<string,Exit>();
  /** Tunnels that ended because the browser closed. Any other unknown tunnel is an error the server may recover from. */
  private readonly finished=new Set<string>();
  private tail:Promise<unknown>=Promise.resolve();
  private nextStream=0;
  constructor(private readonly times=TIMES,private readonly root=tmpdir(),private readonly prefix='bb-pool-exit-'){}

  /** Answers for `browserExitMethods`. */
  readonly handlers={
    browserExitStart:async({key,tunnelId}:Tunnel)=>{await this.start(key,tunnelId);return {started:true as const};},
    browserExitPull:async({key,tunnelId}:Tunnel,{signal}:{signal?:AbortSignal})=>this.pull(key,tunnelId,signal),
    browserExitPush:async({key,tunnelId,frames}:Tunnel&{frames:ExitFrame[]})=>this.push(key,tunnelId,frames),
    browserExitStop:async({key,tunnelId}:Tunnel)=>this.stop(key,tunnelId),
  };

  /** Where the browser's supervisor connects, while the tunnel is up. */
  socketPath(key:string):string|undefined{return this.exits.get(key)?.socketPath;}

  start(key:string,tunnelId:string):Promise<void>{
    const run=this.tail.then(async()=>{
      const current=this.exits.get(key);
      if(current){
        current.streams.end();current.streams=new ExitStreams();current.tunnelId=tunnelId;
        this.expectServer(key,current);
        if(!current.holds.size)this.expectBrowser(key,current,this.times.browserMs);
        return;
      }
      const directory=path.join(this.root,this.prefix+key),socketPath=path.join(directory,'s');
      if(Buffer.byteLength(socketPath)>103)throw Error('The temporary directory path is too long for a browser exit.');
      await mkdir(directory,{recursive:true,mode:0o700});
      const info=await lstat(directory);
      if(!info.isDirectory()||(info.mode&0o077)!==0||(process.getuid&&info.uid!==process.getuid()))throw Error('Unsafe browser exit directory.');
      // Left by a worker that is gone.
      await unlink(socketPath).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
      const server=net.createServer();
      const exit:Exit={tunnelId,server,socketPath,streams:new ExitStreams(),holds:new Set()};
      server.on('connection',socket=>classify(socket,()=>{
        exit.holds.add(socket);clearTimeout(exit.browser);socket.resume();
        socket.once('close',()=>{
          exit.holds.delete(socket);
          if(!exit.holds.size&&this.exits.get(key)===exit)this.expectBrowser(key,exit,this.times.returnMs);
        });
      },first=>{exit.streams.attach(++this.nextStream,socket,first);}));
      await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,()=>{server.off('error',reject);resolve();});});
      server.on('error',()=>{});
      this.exits.set(key,exit);
      this.expectServer(key,exit);this.expectBrowser(key,exit,this.times.browserMs);
    });
    this.tail=run.catch(()=>undefined);
    return run;
  }
  async pull(key:string,tunnelId:string,signal?:AbortSignal):Promise<{open:boolean;frames:ExitFrame[]}>{
    const exit=this.current(key,tunnelId);
    if(!exit)return {open:false,frames:[]};
    this.expectServer(key,exit);
    const frames=await exit.streams.next(PULL_WAIT_MS,signal);
    return {open:!this.finished.has(tunnelId),frames};
  }
  push(key:string,tunnelId:string,frames:readonly ExitFrame[]):{open:boolean}{
    const exit=this.current(key,tunnelId);
    exit?.streams.receive(frames);
    return {open:!!exit};
  }
  stop(key:string,tunnelId:string):{stopped:boolean}{
    const exit=this.exits.get(key);
    if(!exit||exit.tunnelId!==tunnelId||exit.holds.size)return {stopped:false};
    this.finish(key,exit);return {stopped:true};
  }
  dispose(){for(const [key,exit] of [...this.exits])this.close(key,exit);}

  private current(key:string,tunnelId:string):Exit|null{
    const exit=this.exits.get(key);
    if(exit?.tunnelId===tunnelId)return exit;
    if(this.finished.has(tunnelId))return null;
    throw Error('Browser exit tunnel is not active.');
  }
  private expectBrowser(key:string,exit:Exit,ms:number){
    clearTimeout(exit.browser);
    exit.browser=setTimeout(()=>this.finish(key,exit),ms);
    exit.browser.unref();
  }
  private expectServer(key:string,exit:Exit){
    clearTimeout(exit.peer);
    exit.peer=setTimeout(()=>this.close(key,exit),this.times.serverMs);
    exit.peer.unref();
  }
  private finish(key:string,exit:Exit){
    this.finished.add(exit.tunnelId);
    for(const id of this.finished){if(this.finished.size<=64)break;this.finished.delete(id);}
    this.close(key,exit);
  }
  private close(key:string,exit:Exit){
    if(this.exits.get(key)===exit)this.exits.delete(key);
    clearTimeout(exit.browser);clearTimeout(exit.peer);
    exit.server.close(); // Also removes the socket file.
    for(const socket of exit.holds)socket.destroy();
    exit.streams.end();
  }
}
