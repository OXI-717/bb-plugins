import net from 'node:net';
import tls from 'node:tls';
import {z} from 'zod';
import type {PoolKvStorage} from './core-storage.js';
import type {NativeAccounts} from './native-accounts.js';
import {nativeEgressRefSchema,nativeSetEgressInputSchema,type NativeEgressRef,type NativeEgressView,type NativeSetEgressResult} from './native-egress-wire.js';

const KEY='native-egress-v1';
/** One stable loopback port per account. */
export const NATIVE_EGRESS_PORTS={first:18460,count:32};
const HEADER_LIMIT=8192, SETUP_MS=10_000, IDLE_MS=10*60_000, MAX_CONNECTIONS=160;
/** Hosts of the official client that carry the account's identity. They leave only through the chosen exit. */
const ACCOUNT_HOSTS:ReadonlySet<string>=new Set([
  'accounts.google.com','antigravity-unleash.goog','antigravity.google.com','api.ipify.org','cloudcode-pa.googleapis.com',
  'daily-cloudcode-pa.googleapis.com','firebaselogging-pa.googleapis.com','jetski-webchannel.googleapis.com',
  'oauth2.googleapis.com','play.googleapis.com','www.googleapis.com',
]);
const GOOGLE=/(^|\.)(google\.com|googleapis\.com|goog|gstatic\.com|googleusercontent\.com)$/;
const gatewaySchema=z.string().refine(value=>{
  try{const u=new URL(value);return u.origin===value&&u.protocol==='http:'&&u.hostname==='127.0.0.1'&&!!u.port;}catch{return false;}
},'Use http://127.0.0.1:<port>');
const stateSchema=z.object({
  schema:z.literal(1),
  /** Local gateway for the tools' own sites. Without it only account hosts are reachable. */
  workGateway:gatewaySchema.nullable(),
  routes:z.record(z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),z.object({ref:nativeEgressRefSchema.nullable(),port:z.number().int().min(1).max(65535)}).strict()),
}).strict();
type State=z.infer<typeof stateSchema>;

export interface NativeEgressDeps {
  hostId():Promise<string|null>;
  accounts():Promise<NativeAccounts>;
  /** Runs the change while no session can start. */
  holdAdmission<T>(run:(accounts:NativeAccounts)=>Promise<T>):Promise<T>;
  /** The profile can be newly assigned on this host. */
  assignable(ref:NativeEgressRef,hostId:string):boolean;
  /** The machines of this account give it its exit. Pooler assigns none. */
  ownExit?(accountId:string):boolean;
  /** Proxy address with its credentials. Throws when the profile is unusable on this host. */
  target(ref:NativeEgressRef):Promise<URL>;
  onError?:(event:{accountId:string;stage:'listen'|'exit';code:string}) => void;
}
class Refused extends Error {constructor(readonly status:'403 Forbidden'|'503 Service Unavailable',readonly code:string){super(code);}}
const errorCode=(error:unknown)=>error instanceof Refused?error.code:
  z.object({code:z.string().regex(/^[A-Z_]{1,40}$/)}).safeParse(error).data?.code??'failed';

/** Read one header block. Bytes after it belong to the tunnel. */
function readHeader(socket:net.Socket,signal:AbortSignal):Promise<{head:string;rest:Buffer}>{
  return new Promise((resolve,reject)=>{
    let bytes=Buffer.alloc(0);
    const done=(finish:()=>void)=>{
      socket.off('data',data).off('close',closed).off('error',closed);
      signal.removeEventListener('abort',closed);
      finish();
    };
    const closed=()=>done(()=>reject(new Refused('503 Service Unavailable','closed')));
    const data=(chunk:Buffer)=>{
      bytes=Buffer.concat([bytes,chunk]);
      const end=bytes.indexOf('\r\n\r\n');
      if(end<0&&bytes.length<=HEADER_LIMIT)return;
      if(end<0||end>HEADER_LIMIT)return done(()=>reject(new Refused('403 Forbidden','header')));
      socket.pause();
      done(()=>resolve({head:bytes.toString('latin1',0,end),rest:bytes.subarray(end+4)}));
    };
    if(signal.aborted||socket.destroyed)return closed();
    socket.on('data',data).once('close',closed).once('error',closed);
    signal.addEventListener('abort',closed,{once:true});
    socket.resume();
  });
}
function parseTarget(head:string):string{
  const host=/^CONNECT ([A-Za-z0-9.-]{1,253}):443 HTTP\/1\.1(?:\r\n|$)/.exec(head)?.[1]?.toLowerCase();
  // A name with a letter in its last label is never a numeric address.
  if(!host||!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(host))throw new Refused('403 Forbidden','target');
  return host;
}
async function openTunnel(proxy:URL,host:string,signal:AbortSignal):Promise<{socket:net.Socket;rest:Buffer}>{
  const secure=proxy.protocol==='https:',port=Number(proxy.port||(secure?443:80));
  const socket=secure?tls.connect({host:proxy.hostname,port,servername:proxy.hostname}):net.connect({host:proxy.hostname,port});
  const abort=()=>socket.destroy();
  signal.addEventListener('abort',abort,{once:true});
  try{
    await new Promise<void>((resolve,reject)=>{
      socket.once(secure?'secureConnect':'connect',resolve).once('error',reject).once('close',()=>reject(new Refused('503 Service Unavailable','closed')));
      if(signal.aborted)abort();
    });
    const user=decodeURIComponent(proxy.username),password=decodeURIComponent(proxy.password);
    const auth=user||password?`Proxy-Authorization: Basic ${Buffer.from(`${user}:${password}`).toString('base64')}\r\n`:'';
    socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n${auth}\r\n`);
    const {head,rest}=await readHeader(socket,signal);
    const status=/^HTTP\/1\.[01] (\d{3})(?: |\r\n|$)/.exec(head)?.[1];
    // The proxy's own reply may name its realm, so only a fixed code goes on.
    if(status!=='200')throw new Refused(status==='503'?'503 Service Unavailable':'403 Forbidden',`status_${status??'invalid'}`);
    return {socket,rest};
  }catch(error){socket.on('error',()=>{}).destroy();throw error;}
  finally{signal.removeEventListener('abort',abort);}
}

/**
 * The exit of an official Antigravity account, chosen like the exit of any other
 * account. The client keeps its own Google sign-in and TLS; the pool gives it a
 * local CONNECT address and holds the exit's credentials. A failed exit closes
 * the connection: there is no direct or second route for account hosts.
 */
export class NativeEgress {
  private state:State={schema:1,workGateway:null,routes:{}};
  private listeners=new Map<string,{server:net.Server;sockets:Set<net.Socket>;retry?:NodeJS.Timeout}>();
  private connected=new Map<string,number>();
  private tail:Promise<unknown>=Promise.resolve();
  private closed=false;
  constructor(private readonly kv:Pick<PoolKvStorage,'get'|'set'>,private readonly deps:NativeEgressDeps,private readonly now=Date.now,
    private readonly ports=NATIVE_EGRESS_PORTS){}

  async initialize(){
    const stored=await this.kv.get(KEY);
    if(stored!=null)this.state=stateSchema.parse(stored);
    for(const accountId of Object.keys(this.state.routes))this.listen(accountId);
  }
  private serial<T>(run:()=>Promise<T>):Promise<T>{
    const next=this.tail.then(run);this.tail=next.catch(()=>undefined);return next;
  }
  private async save(next:State){const parsed=stateSchema.parse(next);await this.kv.set(KEY,parsed);this.state=parsed;}

  async view(accountId:string):Promise<NativeEgressView|null>{
    const [hostId,{accounts}]=await Promise.all([this.deps.hostId(),this.deps.accounts()]);
    const account=accounts.find(item=>item.accountId===accountId);
    return account?this.describe(accountId,hostId!==null&&!this.deps.ownExit?.(accountId)&&account.executors.some(e=>e.hostId===hostId)):null;
  }
  private describe(accountId:string,supported:boolean):NativeEgressView{
    const route=this.state.routes[accountId];
    return {supported,ref:route?.ref??null,port:route?.port??null,
      listening:this.listeners.get(accountId)?.server.listening??false,lastConnectedAt:this.connected.get(accountId)??null};
  }
  set(value:unknown):Promise<NativeSetEgressResult>{
    const {accountId,ref:wanted}=nativeSetEgressInputSchema.parse(value);
    return this.assign(accountId,async()=>wanted);
  }
  /** The profile is made only once the account can take it, so a refusal leaves no credential behind. */
  setProxy(accountId:string,create:(current:NativeEgressRef|null)=>Promise<NativeEgressRef>){return this.assign(accountId,create,true);}
  bindings(){return Object.fromEntries(Object.entries(this.state.routes).flatMap(([accountId,{ref}])=>ref?[[accountId,ref]]:[]));}
  private assign(accountId:string,choose:(current:NativeEgressRef|null)=>Promise<NativeEgressRef|null>,creates=false):Promise<NativeSetEgressResult>{
    return this.serial<NativeSetEgressResult>(async()=>{
      const hostId=await this.deps.hostId();
      // One session never mixes two exits, so none may start between the check and the change.
      return this.deps.holdAdmission<NativeSetEgressResult>(async({accounts})=>{
        const account=accounts.find(item=>item.accountId===accountId);
        if(!account)return {state:'refused',code:'account-not-found'};
        if(!hostId||this.deps.ownExit?.(accountId)||!account.executors.some(e=>e.hostId===hostId))return {state:'refused',code:'unsupported-host'};
        const current=this.state.routes[accountId],busy=account.active+account.queued+account.uncertain>0;
        if(creates&&busy)return {state:'refused',code:'account-busy'};
        const ref=await choose(current?.ref??null);
        if(current?.ref?.id===ref?.id&&current?.ref?.version===ref?.version)return {state:'saved',egress:this.describe(accountId,true)};
        if(busy)return {state:'refused',code:'account-busy'};
        if(ref&&!this.deps.assignable(ref,hostId))return {state:'refused',code:'profile-unavailable'};
        // An account that left the registry gives its port back.
        const removed=Object.keys(this.state.routes).filter(id=>!accounts.some(item=>item.accountId===id));
        const routes=Object.fromEntries(Object.entries(this.state.routes).filter(([id])=>!removed.includes(id)));
        const used=new Set(Object.values(routes).map(route=>route.port));
        const port=current?.port??Array.from({length:this.ports.count},(_,i)=>this.ports.first+i).find(value=>!used.has(value));
        if(!port)return {state:'refused',code:'port-limit'};
        await this.save({...this.state,routes:{...routes,[accountId]:{ref,port}}});
        for(const id of [...removed,accountId]){this.connected.delete(id);await this.stop(id);}
        this.listen(accountId);
        return {state:'saved',egress:this.describe(accountId,true)};
      });
    });
  }
  /** Closes the address of every account that left the registry and gives its port back. */
  dropRemoved(){return this.serial(async()=>{
    const {accounts}=await this.deps.accounts();
    const removed=Object.keys(this.state.routes).filter(id=>!accounts.some(item=>item.accountId===id));
    if(!removed.length)return;
    // The address closes even when the record cannot be written; the next start tries again.
    for(const id of removed){this.connected.delete(id);await this.stop(id);}
    await this.save({...this.state,routes:Object.fromEntries(Object.entries(this.state.routes).filter(([id])=>!removed.includes(id)))});
  });}
  setWorkGateway(value:string|null){return this.serial(async()=>{
    await this.save({...this.state,workGateway:value===null?null:gatewaySchema.parse(value)});
    return {workGateway:this.state.workGateway};
  });}
  snapshot(){return structuredClone(this.state);}

  private listen(accountId:string){
    const route=this.state.routes[accountId];
    if(this.closed||!route?.ref)return;
    const sockets=new Set<net.Socket>();
    const server=net.createServer({pauseOnConnect:true},client=>{
      sockets.add(client);client.once('close',()=>sockets.delete(client)).on('error',()=>{});
      void this.serve(accountId,client,sockets);
    });
    server.maxConnections=MAX_CONNECTIONS;
    const entry:{server:net.Server;sockets:Set<net.Socket>;retry?:NodeJS.Timeout}={server,sockets};
    this.listeners.set(accountId,entry);
    // The previous plugin instance may still hold the port while it shuts down.
    server.on('error',error=>{
      this.report(accountId,'listen',error);
      if(this.closed||this.listeners.get(accountId)!==entry)return;
      entry.retry=setTimeout(()=>server.listen(route.port,'127.0.0.1'),2000);
      entry.retry.unref();
    });
    server.listen(route.port,'127.0.0.1');
  }
  private report(accountId:string,stage:'listen'|'exit',error:unknown){
    try{this.deps.onError?.({accountId,stage,code:errorCode(error)});}catch{/* Diagnostics cannot change routing. */}
  }
  private async serve(accountId:string,client:net.Socket,sockets:Set<net.Socket>){
    const setup=new AbortController(),timer=setTimeout(()=>setup.abort(),SETUP_MS);
    const gone=()=>setup.abort();
    client.once('close',gone);
    let account=false;
    try{
      const {head,rest}=await readHeader(client,setup.signal),host=parseTarget(head);
      account=ACCOUNT_HOSTS.has(host);
      let proxy:URL;
      if(account){
        const ref=this.state.routes[accountId]?.ref;
        if(!ref)throw new Refused('503 Service Unavailable','unassigned');
        proxy=await this.deps.target(ref);
      }else{
        // An unlisted Google host never takes the route of ordinary sites.
        if(GOOGLE.test(host)||!this.state.workGateway)throw new Refused('403 Forbidden','target');
        proxy=new URL(this.state.workGateway);
      }
      const upstream=await openTunnel(proxy,host,setup.signal);
      if(client.destroyed){upstream.socket.destroy();return;}
      const {socket}=upstream;
      sockets.add(socket);
      socket.once('close',()=>{sockets.delete(socket);client.destroy();}).on('error',()=>client.destroy());
      client.once('close',()=>socket.destroy());
      for(const side of [client,socket])side.setKeepAlive(true,30_000).setTimeout(IDLE_MS,()=>{side.destroy();});
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if(upstream.rest.length)client.write(upstream.rest);
      if(rest.length)socket.write(rest);
      client.pipe(socket);socket.pipe(client);
      if(account)this.connected.set(accountId,this.now());
    }catch(error){
      if(account&&!client.destroyed)this.report(accountId,'exit',error);
      const status=error instanceof Refused?error.status:'503 Service Unavailable';
      if(!client.destroyed)client.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    }finally{clearTimeout(timer);client.off('close',gone);}
  }
  private async stop(accountId:string){
    const entry=this.listeners.get(accountId);if(!entry)return;
    this.listeners.delete(accountId);
    clearTimeout(entry.retry);
    const done=new Promise<void>(resolve=>entry.server.close(()=>resolve()));
    for(const socket of entry.sockets)socket.destroy();
    await done;
  }
  /** Frees the ports for the next plugin version. Open tunnels finish, so an update does not cut a running answer. */
  close(){
    this.closed=true;
    for(const entry of this.listeners.values()){clearTimeout(entry.retry);entry.server.close();}
    this.listeners.clear();
  }
}
