import {randomBytes} from 'node:crypto';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {readFile,writeFile} from 'node:fs/promises';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {createBrowserRouter,createMacBrowserHandlers} from './browser-host.js';
import {BrowserExitHost} from './browser-exit-host.js';
import {BrowserExitTunnels,type ExitCall} from './browser-exit-tunnels.js';
import {browserExitMethods} from './browser-exit-wire.js';
import {handoffBrowser,startBrowserTransport,type TransportLaunch} from './browser-transport.js';
import {BrowserLaunchError,openAccountBrowser} from './browser-profiles.js';
import {browserFixture} from './browser-test-fixture.js';
import {EgressUnavailable,type BrowserExit} from './account-egress.js';

const account={id:'11111111-1111-4111-8111-111111111111',provider:'claude' as const,email:'person@example.test',label:'Synthetic'};
const key='a'.repeat(24),otherKey='b'.repeat(24);
const cleanup:Array<()=>unknown>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
const until=(check:()=>unknown,timeout=8000)=>vi.waitFor(async()=>{expect(await check()).toBeTruthy();},{timeout,interval:20});
const temp=()=>{const dir=mkdtempSync(path.join(tmpdir(),'pool-exit-'));cleanup.push(()=>rmSync(dir,{recursive:true,force:true}));return dir;};

async function listen(serve:(socket:net.Socket)=>void){
  const sockets=new Set<net.Socket>();
  const server=net.createServer(socket=>{sockets.add(socket);socket.on('error',()=>{}).on('close',()=>sockets.delete(socket));serve(socket);});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const close=()=>new Promise<void>(r=>{for(const s of sockets)s.destroy();server.close(()=>r());});
  cleanup.push(close);
  return {port:(server.address() as net.AddressInfo).port,sockets,close};
}
/** A CONNECT exit that echoes, and refuses every name outside its list. */
async function fakeExit(allowed=['provider.test']){
  const requests:string[]=[];
  const exit=await listen(socket=>socket.once('data',first=>{
    const target=/^CONNECT ([^ ]+):443 /.exec(first.toString('latin1'))?.[1]??'';requests.push(target);
    if(!allowed.includes(target)){socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');return;}
    socket.write('HTTP/1.1 200 OK\r\n\r\n');socket.pipe(socket);
  }));
  return {...exit,requests};
}
/** Both machines in one process. Host calls go through the real schemas and JSON. */
function machines(port:number,times?:Partial<{browserMs:number;returnMs:number;serverMs:number}>){
  const root=temp(),limits={browserMs:20_000,returnMs:200,serverMs:45_000,...times},stored=new Map<string,unknown>();
  const state={assigned:key as string|null,online:true,mac:new BrowserExitHost(limits,root),calls:[] as string[],events:[] as string[],port};
  const json=(value:unknown)=>JSON.parse(JSON.stringify(value));
  const call=(async(method:keyof typeof browserExitMethods,raw:unknown,{signal}:{signal:AbortSignal})=>{
    state.calls.push(method);
    if(!state.online)throw Error('host offline');
    const input=browserExitMethods[method].input.parse(json(raw)) as {key:string;tunnelId:string;frames:never[]},{mac}=state;
    const answer=method==='browserExitStart'?(await mac.start(input.key,input.tunnelId),{started:true}):
      method==='browserExitPull'?await mac.pull(input.key,input.tunnelId,signal):
      method==='browserExitPush'?mac.push(input.key,input.tunnelId,input.frames):mac.stop(input.key,input.tunnelId);
    if(!state.online)throw Error('host offline');
    return browserExitMethods[method].output.parse(json(answer));
  }) as unknown as ExitCall;
  const server=()=>{
    const tunnels=new BrowserExitTunnels({call,retryMs:[20,40,80,160,320,640,1000,1000,1000],
      endpoint:(id,wanted)=>id===account.id&&wanted===state.assigned?new URL(`http://127.0.0.1:${state.port}/`):null,
      assigned:async(id,wanted)=>id===account.id&&wanted===state.assigned,onEvent:event=>state.events.push(event),
      kv:{get:async name=>stored.get(name) as never,set:async(name,value)=>{stored.set(name,json(value));}}});
    cleanup.push(()=>tunnels.dispose());return tunnels;
  };
  cleanup.push(()=>state.mac.dispose());
  /** The worker process dies: its sockets close, its memory is gone. */
  const restartMac=()=>{state.mac.dispose();state.mac=new BrowserExitHost(limits,root);};
  const starts=()=>state.calls.filter(method=>method==='browserExitStart').length;
  return {state,server,restartMac,starts,stored,ensure:(tunnels:BrowserExitTunnels,wanted=key,hostId='mac')=>
    tunnels.ensure({accountId:account.id,hostId,key:wanted,timezone:async()=>'Europe/Amsterdam'})};
}
/** A stand-in for the browser: a process that lives until it is killed and records its arguments. */
async function browser(exitSocket:string):Promise<{launch:TransportLaunch;port():Promise<number>;opened():Promise<number>;quit():Promise<void>}>{
  const root=temp(),executable=path.join(root,'browser');
  await writeFile(executable,`#!${process.execPath}
const fs=require('node:fs'),root=process.argv.find(a=>a.startsWith('--user-data-dir=')).slice(16);
let first=false;try{fs.writeFileSync(root+'/pid',String(process.pid),{flag:'wx'});first=true;}catch{}
fs.appendFileSync(root+'/calls',JSON.stringify(process.argv.slice(2))+'\\n');
if(first){setInterval(()=>{},1000);setTimeout(()=>process.exit(0),60000);}
`,{mode:0o700});
  const launch:TransportLaunch={root,executable,exitSocket,socketPath:path.join(root,'c.sock'),profileDirectory:'Profile 1',profileDirectories:['Profile 1'],
    routeKey:'route',timezone:'Europe/Amsterdam',url:'about:blank',settleMs:150,env:{PATH:process.env.PATH}};
  const calls=async()=>(await readFile(root+'/calls','utf8').catch(()=>'')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line) as string[]);
  const quit=async()=>{try{process.kill(Number(await readFile(root+'/pid','utf8')),'SIGTERM');}catch{/* Already gone. */}await until(()=>!existsSync(launch.socketPath));};
  cleanup.push(quit);
  return {launch,quit,opened:async()=>(await calls()).length,port:async()=>{
    await until(async()=>(await calls()).length);
    return Number(new URL((await calls())[0]!.find(a=>a.startsWith('--proxy-server='))!.slice(15)).port);
  }};
}
/** What the browser sees for one HTTPS address: the echo of its bytes, or how the connection ended. */
function visit(port:number,name:string,body=Buffer.from('hello')):Promise<{status:string;echo:Buffer}>{
  return new Promise(resolve=>{
    let got=Buffer.alloc(0),head=-1;
    const socket=net.connect(port,'127.0.0.1',()=>socket.write(`CONNECT ${name}:443 HTTP/1.1\r\nHost: ${name}:443\r\n\r\n`));
    const done=()=>{socket.destroy();resolve({status:head<0?'closed':got.toString('latin1',9,12),echo:head<0?Buffer.alloc(0):got.subarray(head+4)});};
    socket.setTimeout(20_000,done);socket.on('error',()=>{}).on('close',done).on('data',chunk=>{
      got=Buffer.concat([got,chunk]);
      if(head<0){head=got.indexOf('\r\n\r\n');if(head>=0)socket.write(body);}
      if(head>=0&&got.length-head-4>=body.length)done();
    });
  });
}

it('carries the browser on the other machine through the assigned exit and ends with the browser',async()=>{
  const exit=await fakeExit(),m=machines(exit.port),tunnels=m.server();
  expect(await m.ensure(tunnels)).toEqual({created:true,timezone:'Europe/Amsterdam'});
  const b=await browser(m.state.mac.socketPath(key)!);
  await startBrowserTransport(b.launch);
  const port=await b.port();
  expect(await visit(port,'provider.test')).toEqual({status:'200',echo:Buffer.from('hello')});
  // The exit's own list decides; a refused name has no other way out.
  expect((await visit(port,'elsewhere.test')).status).toBe('closed');
  expect(exit.requests).toEqual(['provider.test','elsewhere.test']);

  // A second click joins the same tunnel and the same browser.
  expect(await m.ensure(tunnels)).toEqual({created:false,timezone:'Europe/Amsterdam'});
  expect(await handoffBrowser(b.launch)).toBe(true);
  expect(m.starts()).toBe(1);expect(tunnels.size).toBe(1);

  const socketPath=b.launch.exitSocket!;
  await b.quit();
  await until(()=>tunnels.size===0);
  expect(existsSync(socketPath)).toBe(false);
  await until(()=>exit.sockets.size===0);
  await until(()=>JSON.stringify([...m.stored.values()])==='[[]]');
  expect(m.state.events).toEqual([]);
},30_000);

it('moves several megabytes both ways, in order, on parallel connections',async()=>{
  const exit=await fakeExit(),m=machines(exit.port),tunnels=m.server();await m.ensure(tunnels);
  const b=await browser(m.state.mac.socketPath(key)!);await startBrowserTransport(b.launch);const port=await b.port();
  const bodies=[randomBytes(4_000_000),randomBytes(1_500_000),randomBytes(3)];
  const answers=await Promise.all(bodies.map(body=>visit(port,'provider.test',body)));
  answers.forEach((answer,i)=>expect(answer.echo.equals(bodies[i]!)).toBe(true));
},30_000);

it('a tunnel lost during work closes the connections, never goes direct, and returns by itself',async()=>{
  const direct=await listen(socket=>socket.end('direct')),exit=await fakeExit(['127.0.0.1','provider.test']);
  const m=machines(exit.port),tunnels=m.server();await m.ensure(tunnels);
  const b=await browser(m.state.mac.socketPath(key)!);await startBrowserTransport(b.launch);const port=await b.port();
  const running=net.connect(port,'127.0.0.1',()=>running.write('CONNECT provider.test:443 HTTP/1.1\r\n\r\n'));
  let ended=false;running.on('error',()=>{}).on('close',()=>{ended=true;});
  await new Promise(r=>running.once('data',r));

  m.state.online=false;m.restartMac();
  await until(()=>ended);
  // The address is reachable from this machine, and still nothing arrives there.
  const reach=()=>new Promise<string>(resolve=>{let got='';const s=net.connect(port,'127.0.0.1',()=>s.write(`CONNECT 127.0.0.1:${direct.port} HTTP/1.1\r\n\r\n`));
    s.on('data',c=>{got+=c;}).on('error',()=>{}).on('close',()=>resolve(got));});
  let connections=0;const count=setInterval(()=>{connections=Math.max(connections,direct.sockets.size);},1);
  expect(await reach()).toBe('');
  m.state.online=true;
  await until(()=>m.state.events.includes('restored'));
  await until(async()=>(await visit(port,'provider.test')).status==='200');
  clearInterval(count);
  expect(connections).toBe(0);expect(m.state.events).toEqual(['lost','restored']);expect(tunnels.size).toBe(1);
},30_000);

it('returns after an update of the plugin, on the same exit only',async()=>{
  const exit=await fakeExit(),m=machines(exit.port),before=m.server();await m.ensure(before);
  const b=await browser(m.state.mac.socketPath(key)!);await startBrowserTransport(b.launch);const port=await b.port();
  await until(()=>m.stored.size);
  before.dispose();m.restartMac();
  expect((await visit(port,'provider.test')).status).toBe('closed');
  const after=m.server();await after.resume();
  await until(async()=>(await visit(port,'provider.test')).status==='200');
  expect(await m.ensure(after)).toEqual({created:false,timezone:'Europe/Amsterdam'});

  // The account moves to another exit while its browser is open.
  m.state.assigned=otherKey;const used=exit.requests.length;
  expect((await visit(port,'provider.test')).status).toBe('closed');expect(exit.requests).toHaveLength(used);
  await expect(m.ensure(after,otherKey)).rejects.toMatchObject({code:'close_browser_first'});
  after.dispose();m.restartMac();
  const changed=m.server();await changed.resume();
  expect(changed.size).toBe(0);
  await m.ensure(changed,otherKey);
  expect((await visit(port,'provider.test')).status).toBe('closed');expect(exit.requests).toHaveLength(used);
},30_000);

it('two clicks at once make one tunnel; a failed launch leaves none',async()=>{
  const exit=await fakeExit(),m=machines(exit.port),tunnels=m.server();
  const both=await Promise.all([m.ensure(tunnels),m.ensure(tunnels)]);
  expect(both.map(item=>item.created).sort()).toEqual([false,true]);expect(m.starts()).toBe(1);
  await tunnels.release(account.id,'mac');
  await until(()=>tunnels.size===0);expect(m.state.mac.socketPath(key)).toBeUndefined();
  m.state.online=false;
  await expect(m.ensure(tunnels)).rejects.toMatchObject({code:'exit_tunnel_unavailable'});
  await until(()=>tunnels.size===0);
});

it('drops a tunnel whose browser never came, and one whose server is gone',async()=>{
  const exit=await fakeExit(),m=machines(exit.port,{browserMs:100}),tunnels=m.server();
  await m.ensure(tunnels);await until(()=>tunnels.size===0);
  const mac=new BrowserExitHost({browserMs:20_000,returnMs:200,serverMs:100},temp());cleanup.push(()=>mac.dispose());
  await mac.start(key,'22222222-2222-4222-8222-222222222222');
  await until(()=>mac.socketPath(key)===undefined);
  await expect(mac.pull(key,'22222222-2222-4222-8222-222222222222')).rejects.toThrow('not active');
});

it('admits only a browser with CONNECT, and keeps its socket private',async()=>{
  const {stat}=await import('node:fs/promises');
  const mac=new BrowserExitHost(undefined,temp());cleanup.push(()=>mac.dispose());
  const tunnelId='22222222-2222-4222-8222-222222222222';await mac.start(key,tunnelId);
  const file=mac.socketPath(key)!;expect((await stat(path.dirname(file))).mode&0o777).toBe(0o700);
  await new Promise<void>(r=>{const s=net.connect({path:file},()=>s.write('GET http://provider.test/ HTTP/1.1\r\n\r\n'));s.on('error',()=>{}).on('close',()=>r()).resume();});
  // A server never lets the other machine receive a connection request.
  expect(()=>mac.push(key,tunnelId,[['o',1]])).toThrow('Unexpected');
});

it('refuses a browser with two routes, and a legacy browser with an exit',async()=>{
  const b=await browser('/nonexistent/exit');
  await expect(startBrowserTransport({...b.launch,proxyUrl:'http://proxy.example:1/'})).rejects.toThrow();
  const {profileDirectories:_all,...legacy}=b.launch;
  await expect(startBrowserTransport(legacy)).rejects.toThrow('assigned exit');
  expect(await b.opened()).toBe(0);
});

it('starts the separate browser of the account on the tunnel, with the timezone of the exit',async()=>{
  const box=await browserFixture(),launches:TransportLaunch[]=[],fetcher=vi.fn();
  const options={...box,accounts:[account],query:account.id,routedAccountIds:[account.id],pluginId:'synthetic',exists:()=>true,listRunning:async()=>[],
    readVpn:async()=>({state:'connected',assurance:'verified_ipv4'}) as never,platformName:'linux' as const,fetcher,transportImpl:async(launch:TransportLaunch)=>{launches.push(launch);}};
  const exit={key,socketPath:'/synthetic/exit',timezone:'Europe/Amsterdam'};
  expect((await openAccountBrowser({...options,exit})).profileDir).toContain('Pool Routed Accounts/'+account.id);
  await openAccountBrowser({...options,exit:{...exit,key:otherKey}});
  expect(launches[0]).toMatchObject({exitSocket:'/synthetic/exit',timezone:'Europe/Amsterdam'});expect(launches[0]).not.toHaveProperty('proxyUrl');
  // An open browser of one exit does not accept a click meant for another.
  expect(launches[1]!.routeKey).not.toBe(launches[0]!.routeKey);
  expect(fetcher).not.toHaveBeenCalled(); // This machine would report its own country.
  await expect(openAccountBrowser(options)).rejects.toMatchObject({code:'proxy_required'});
  await expect(openAccountBrowser({...options,exit:{...exit,timezone:'Mars/Base'}})).rejects.toMatchObject({code:'exit_geo_unavailable'});
  expect(launches).toHaveLength(2);
});

const sshExit:BrowserExit={proxyUrl:'http://127.0.0.1:19081/',serverKey:key};
function router(more:Partial<Parameters<typeof createBrowserRouter>[0]>={}){
  const callHost=vi.fn(async(_method:string,_input:unknown,_host:string):Promise<unknown>=>({opened:true}));
  const localOpen=vi.fn(async()=>({}) as never),release=vi.fn(async()=>{});
  const ensure=vi.fn(async(input:{timezone:()=>Promise<string>})=>({created:true,timezone:await input.timezone()}));
  const exitTimezone=vi.fn(async()=>'Europe/Amsterdam');
  const value=createBrowserRouter({getHostId:()=>'mac',listHosts:async()=>[{id:'mac',status:'connected'},{id:'server',status:'connected'}],
    accounts:async()=>[account],routedAccountIds:()=>[account.id],exitForAccount:async()=>sshExit,
    exitTimezone,tunnels:{ensure,release},callHost,localOpen,localList:async()=>[],...more});
  return {value,callHost,localOpen,ensure,release,exitTimezone};
}
const message=async(run:Promise<unknown>)=>String(await run.then(()=>'opened',error=>error.message));

it('sends another machine the tunnel instead of the server address',async()=>{
  const f=router();await f.value.open(account.id);
  expect(f.callHost.mock.calls).toEqual([['open',{accounts:[account],routedAccountIds:[account.id],accountId:account.id,exitKey:key,timezone:'Europe/Amsterdam'},'mac']]);
  expect(JSON.stringify(f.callHost.mock.calls)).not.toContain('19081');expect(f.localOpen).not.toHaveBeenCalled();
});
it('uses the tunnel on the machine of the pool too, in both ways to select it',async()=>{
  const here=router({getHostId:()=>'server'});await here.value.open(account.id);
  expect(here.callHost.mock.calls[0]?.[1]).toMatchObject({exitKey:key});expect(here.callHost.mock.calls[0]?.[1]).not.toHaveProperty('proxyUrl');
  const local=router({getHostId:()=>null});await local.value.open(account.id);
  expect(local.localOpen).toHaveBeenCalledWith(account.id,undefined,{exitKey:key,timezone:'Europe/Amsterdam'});expect(local.callHost).not.toHaveBeenCalled();
  const failing=router({getHostId:()=>null,localOpen:async()=>{throw new BrowserLaunchError('browser_exited','x');}});
  await expect(failing.value.open(account.id)).rejects.toMatchObject({code:'browser_exited'});
  expect(failing.release).toHaveBeenCalledWith(account.id,'pool-server');
});
it('passes the timezone of an HTTP exit to the other machine without a tunnel',async()=>{
  const f=router({exitForAccount:async()=>({proxyUrl:'http://proxy.example:1/',timezone:'Europe/Madrid'})});await f.value.open(account.id);
  expect(f.callHost.mock.calls[0]?.[1]).toMatchObject({proxyUrl:'http://proxy.example:1/',timezone:'Europe/Madrid'});expect(f.ensure).not.toHaveBeenCalled();
});
it.each([
  ['exit_timezone_ambiguous','bb pool egress timezone'],['exit_refused','список разрешённых доменов'],['proxy_unreachable','SSH-туннель'],
  ['exit_geo_unavailable','часовой пояс'],['exit_tunnel_unavailable','Проверьте, что она в сети'],
] as const)('names %s and never launches a browser',async(code,text)=>{
  const f=router({exitTimezone:async()=>{throw new BrowserLaunchError(code,'private detail');}});
  const shown=await message(f.value.open(account.id));
  expect(shown).toContain(text);expect(shown).toContain('другим маршрутом он не запускается');
  expect(shown).not.toMatch(/private detail|Assigned account egress|\[browser:/);
  expect(f.callHost).not.toHaveBeenCalled();expect(f.localOpen).not.toHaveBeenCalled();
});
it('names the closed sign-in addresses, also when the other machine found them, and repeats nothing else',async()=>{
  const refusal=Error('Remote RPC: private-host does not admit: cdn.openai.com, sentinel.openai.com, private.example [browser:exit_hosts_closed]');
  const remote=router({exitForAccount:async()=>({proxyUrl:'http://proxy.example:1/'}),callHost:vi.fn(async()=>{throw refusal;})});
  const server=router({exitTimezone:async()=>{throw refusal;}});
  for(const f of [remote,server]){
    const shown=await message(f.value.open(account.id));
    expect(shown).toContain('вход не работает: cdn.openai.com, sentinel.openai.com. Откройте');expect(shown).not.toContain('private');
  }
  expect(server.callHost).not.toHaveBeenCalled();
});
it.each([['profile_missing','нет в реестре'],['host_mismatch','не разрешён для машины'],['secret_mismatch','адрес прокси']] as const)(
  'explains an unusable assignment: %s',async(reason,text)=>{
  const f=router({exitForAccount:async()=>{throw new EgressUnavailable(reason);}});
  expect(await message(f.value.open(account.id))).toContain(text);
  expect(f.callHost).not.toHaveBeenCalled();expect(f.localOpen).not.toHaveBeenCalled();
});
it('gives up a new tunnel after a failed launch, and keeps one that a browser already uses',async()=>{
  const failing=async()=>{throw Error('RPC failed [browser:close_browser_first]');};
  const fresh=router({callHost:failing});
  expect(await message(fresh.value.open(account.id))).toContain('Полностью закройте его');expect(fresh.release).toHaveBeenCalledWith(account.id,'mac');
  const joined=router({callHost:failing,tunnels:{ensure:async()=>({created:false,timezone:'Europe/Amsterdam'}),release:fresh.release}});
  fresh.release.mockClear();await message(joined.value.open(account.id));expect(fresh.release).not.toHaveBeenCalled();
});
it('the other machine opens nothing without its end of the tunnel',async()=>{
  const open=vi.fn(async(_options:unknown)=>({}));
  const deps={platform:()=>'darwin',dataDir:()=>'/synthetic/bb',registryExists:async()=>true,readEvidence:async()=>({state:'connected',assurance:'verified_ipv4'}),open,list:async()=>[]};
  const input={accounts:[account],routedAccountIds:[account.id],accountId:account.id,exitKey:key,timezone:'Europe/Amsterdam'};
  await expect(createMacBrowserHandlers(deps).open(input)).rejects.toMatchObject({code:'exit_tunnel_unavailable'});expect(open).not.toHaveBeenCalled();
  await createMacBrowserHandlers(deps,()=>'/synthetic/exit').open(input);
  expect(open.mock.calls[0]?.[0]).toMatchObject({exit:{key,socketPath:'/synthetic/exit',timezone:'Europe/Amsterdam'},proxyUrl:undefined});
  await expect(createMacBrowserHandlers(deps,()=>'/x').open({...input,proxyUrl:'http://proxy.example:1/'})).rejects.toThrow();
});
