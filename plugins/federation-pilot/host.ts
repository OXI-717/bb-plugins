import {boundedFrame} from './realtime-frame.ts';
import {proxyScope,validRequestPath} from './policy.ts';
import {isImagePath} from './image-format.ts';
import {requestStop} from './stop-transport.ts';
import {requestSend} from './send-transport.ts';
import {randomUUID} from 'node:crypto';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createServer, connect as connectTcp } from 'node:net';
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { promisify } from 'node:util';
import { assertSafeSshConfig, SSH_OPTIONS } from './ssh-policy.ts';
import { hostContract, hostSignals } from './contract.ts';
import {createTunnelCache} from './tunnel-cache.ts';

// The SSH child belongs to this host worker. No shell, enrollment or agent runs.
const socketDestinations=new Map<string,string>();
const socketGenerations=new Map<string,string>();
const runFile=promisify(execFile);
const sockets = new Map<string, WebSocket>();
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const address=server.address();
  if (!address || typeof address==='string') throw Error('No local tunnel port');
  await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
  return address.port;
}
async function listening(port:number): Promise<boolean> {
  return new Promise(resolve=>{
    const socket=connectTcp(port,'127.0.0.1');
    const done=(ok:boolean)=>{socket.destroy();resolve(ok);};
    socket.setTimeout(150,()=>done(false));socket.once('error',()=>done(false));socket.once('connect',()=>done(true));
  });
}
let retain:()=>{dispose():Promise<void>};
const tunnels=createTunnelCache({listening,open:async(key,signal)=>{
 const split=key.lastIndexOf(':'),target=key.slice(0,split),port=Number(key.slice(split+1));
 const generation=randomUUID();const lease=retain();let child:ChildProcess|null=null,closed=false;
 const close=()=>{if(closed)return;closed=true;child?.kill('SIGTERM');void lease.dispose();};
 signal.addEventListener('abort',close,{once:true});
 try{
  const result=await runFile('ssh',['-G',target],{timeout:5000,maxBuffer:256*1024,signal});
  assertSafeSshConfig(result.stdout);
  const localPort=await freePort();signal.throwIfAborted();
  child=spawn('ssh',['-N','-T',...SSH_OPTIONS,'-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=8',
   '-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2','-o','ControlMaster=no','-o','ControlPath=none',
   '-L',`127.0.0.1:${localPort}:127.0.0.1:${port}`,target],{stdio:['ignore','ignore','pipe']});
  let failed=false;child.once('error',()=>{failed=true;close();});
  child.once('exit',()=>{failed=true;close();for(const [id,s]of sockets)if(socketGenerations.get(id)===generation)s.close(4001,'SSH disconnected');});
  child.stderr?.resume();
  const deadline=Date.now()+10000;
  while(Date.now()<deadline&&!failed&&!signal.aborted){
   if(await listening(localPort))return {port:localPort,generation,alive:()=>!failed&&!closed,close:()=>{signal.removeEventListener('abort',close);close();},pinned:()=>[...socketGenerations.values()].includes(generation)};
   await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw Error('federation:ssh_unavailable');
 }catch{close();signal.removeEventListener('abort',close);throw Error('federation:ssh_unavailable');}
}});
function ensureTunnel(target:string,port:number){return tunnels.get(`${target}:${port}`);}


export default experimental_defineHostEntry({
  contract:hostContract,
  experimental_signals:hostSignals,
  handlers:{
    async reconcile({keys}){tunnels.reconcile(keys);return {ok:true};},
    async sendMessage({sshTarget,port:remotePort,...input},context){
      retain=()=>context.experimental_retainWorker();
      const signal=AbortSignal.any([context.signal,context.lifecycle.signal,AbortSignal.timeout(20000)]);
      signal.throwIfAborted();
      const {port}=await ensureTunnel(sshTarget,remotePort);
      signal.throwIfAborted();
      return {delivery:await requestSend(port,input,signal)};
    },
    async stop(input,context){
      retain=()=>context.experimental_retainWorker();
      const signal=AbortSignal.any([context.signal,context.lifecycle.signal,AbortSignal.timeout(20000)]);
      signal.throwIfAborted();
      const {port}=await ensureTunnel(input.sshTarget,input.port);
      return requestStop(port,input.threadId,signal);
    },
    async request(input,context){
      retain=()=>context.experimental_retainWorker();
      if(input.body!==null||!validRequestPath(input.method,input.path)) throw Error('Invalid upstream path');
      if(!proxyScope(input.method,input.path,null)){
        const url=new URL(input.path,'http://remote.invalid');
        const image=input.method==='GET'&&/^\/api\/v1\/projects\/proj_[a-z0-9]+\/attachments\/content$/.test(url.pathname)
          &&[...url.searchParams.keys()].length===1&&isImagePath(url.searchParams.get('path')??'');
        if(!image)throw Error('Unsupported upstream read');
      }
      const tunnel=await ensureTunnel(input.sshTarget,input.port);const port=tunnel.port;
      let response:Response;try{response=await fetch(`http://127.0.0.1:${port}${input.path}`,{
        method:input.method,redirect:'error',
        signal:AbortSignal.any([context.signal,context.lifecycle.signal,AbortSignal.timeout(20000)]),
      });
      }catch{tunnels.invalidate(`${input.sshTarget}:${input.port}`,tunnel.generation);throw Error('federation:remote_bb_unavailable');}
      const chunks:Uint8Array[]=[];let size=0;
      if(response.body){
        const reader=response.body.getReader();
        for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;
          if(size>4*1024*1024){await reader.cancel();throw Error('Pilot response limit is 4 MiB');}chunks.push(part.value);}
      }
      return {status:response.status,contentType:response.headers.get('content-type')??'application/octet-stream',bodyBase64:Buffer.concat(chunks).toString('base64')};
    },
    async connect(input,context){
      retain=()=>context.experimental_retainWorker();
      if(sockets.has(input.id)) throw Error('Duplicate connection');
      const tunnel=await ensureTunnel(input.sshTarget,input.port);const port=tunnel.port;
      const lease=context.experimental_retainWorker();
      const ws=new WebSocket(`ws://127.0.0.1:${port}/ws`);
      sockets.set(input.id,ws);socketGenerations.set(input.id,tunnel.generation!);socketDestinations.set(input.id,`${input.sshTarget}:${input.port}`);
      const close=()=>{try{ws.close(1000,'Plugin lifecycle ended');}catch{}};
      context.lifecycle.signal.addEventListener('abort',close,{once:true});
      ws.addEventListener('message',e=>{
        const data=boundedFrame(String(e.data));
        if(data!==null) void context.experimental_emitSignal('frame',{id:input.id,data}).catch(()=>{});
      });
      ws.addEventListener('close',()=>{
        sockets.delete(input.id);socketDestinations.delete(input.id);socketGenerations.delete(input.id);lease.dispose();context.lifecycle.signal.removeEventListener('abort',close);
        void context.experimental_emitSignal('closed',{id:input.id}).catch(()=>{});
      },{once:true});
      try{
        await new Promise<void>((resolve,reject)=>{
          const timer=setTimeout(()=>{close();reject(Error('Upstream socket timed out'));},10000);
          ws.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});
          ws.addEventListener('error',()=>{clearTimeout(timer);reject(Error('Upstream socket unavailable'));},{once:true});
          ws.addEventListener('close',()=>{clearTimeout(timer);reject(Error('Upstream socket closed'));},{once:true});
        });
        return {id:input.id};
      }catch(e){close();throw e;}
    },
    async send({id,data}){const ws=sockets.get(id);if(!ws||ws.readyState!==1)return {ok:false};ws.send(data);return {ok:true};},
    async disconnect({id}){sockets.get(id)?.close(1000,'Client closed');return {ok:true};},
  },
  async dispose(){for(const socket of sockets.values())socket.close();sockets.clear();tunnels.dispose();socketDestinations.clear();socketGenerations.clear();},
});
