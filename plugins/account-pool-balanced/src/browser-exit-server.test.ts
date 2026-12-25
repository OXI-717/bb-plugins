/** The button and the command through the whole plugin, with an exit that only this machine can reach. */
import {mkdtempSync,rmSync} from 'node:fs';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {afterEach,expect,it,vi} from 'vitest';
import {AccountEgress} from './account-egress.js';
import {BrowserExitHost} from './browser-exit-host.js';
import * as accountBrowser from './browser-profiles.js';
import type {PoolKvStorage} from './core-storage.js';
import {createAccountPoolPlugin} from './server.js';
import {vpnProof} from './vpn-test-fixture.js';

const cleanup:Array<()=>unknown>=[];
afterEach(async()=>{vi.restoreAllMocks();vi.unstubAllEnvs();for(const close of cleanup.splice(0).reverse())await close();});
const profile={id:'node-one',version:1,label:'Synthetic exit',node:'node-one',hostIds:['pool-host'],transport:'ssh-connect' as const,endpoint:'http://127.0.0.1:19081',
  dns:'remote' as const,ipv4:true as const,ipv6:false as const,failure:'closed' as const,expectedExit:['192.0.2.1'],assurance:'proxy-enforced' as const};

it('opens the browser of an account on an SSH exit through that exit only, on the Mac and on the server',async()=>{
  const asked:string[]=[];let admit=true;
  const exit=net.createServer(socket=>{socket.on('error',()=>{});socket.once('data',chunk=>{
    asked.push(/^CONNECT ([^:]+):/.exec(chunk.toString('latin1'))?.[1]??'other');
    if(!admit){socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');return;}
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    socket.once('data',()=>socket.end('HTTP/1.1 200 OK\r\nContent-Length: 30\r\nConnection: close\r\n\r\n{"timezone":"Europe/Helsinki"}'));
  });});
  await new Promise<void>(resolve=>exit.listen(0,'127.0.0.1',resolve));cleanup.push(()=>new Promise<void>(resolve=>exit.close(()=>resolve())));
  const dataDir=mkdtempSync(path.join(tmpdir(),'pool-exit-server-'));cleanup.push(()=>rmSync(dataDir,{recursive:true,force:true}));
  const mac=new BrowserExitHost({browserMs:20_000,returnMs:200,serverMs:45_000},dataDir),opened:Record<string,unknown>[]=[];cleanup.push(()=>mac.dispose());
  let stopBrowser=()=>{};
  vi.stubEnv('POOL_BROWSER_GEO_URL','http://geo.example/');
  const local=vi.spyOn(accountBrowser,'openAccountBrowser').mockImplementation(async({exit})=>{
    const held=net.connect({path:exit!.socketPath},()=>held.write('HOLD\n'));held.on('error',()=>{}).resume();cleanup.push(()=>held.destroy());
    return {profileName:'Synthetic',profileDirectory:'Profile 1',timezone:'Europe/Helsinki',url:'about:blank'} as never;
  });
  /** One address asked by the browser beside the server. */
  const visit=(socketPath:string)=>new Promise<string>(resolve=>{let got='';
    const s=net.connect({path:socketPath},()=>s.write('CONNECT claude.ai:443 HTTP/1.1\r\n\r\n'));
    s.on('data',chunk=>{got+=chunk;s.destroy();}).on('error',()=>{}).on('close',()=>resolve(got.slice(0,12)));});
  const host=createFakePluginHost({pluginId:'account-pool-balanced',dataDir,sdk:{
    system:{config:async()=>({primaryHostId:'pool-host'}) as never,providerStates:async()=>({providers:[]})},
    hosts:{get:async({hostId}:{hostId:string})=>makeHostResponse({id:hostId}),list:async()=>[makeHostResponse({id:'mac-browser',status:'connected'})]},
    plugins:{list:async()=>({plugins:[]})},
  },experimental_callHostRpc:async({method,input})=>{
    const {key,tunnelId,frames}=input as {key:string;tunnelId:string;frames:never[]};
    if(method==='browserExitStart'){await mac.start(key,tunnelId);return {started:true};}
    if(method==='browserExitPull')return mac.pull(key,tunnelId);
    if(method==='browserExitPush')return mac.push(key,tunnelId,frames);
    if(method==='browserExitStop')return mac.stop(key,tunnelId);
    if(method!=='open')throw Error('Unexpected host call');
    opened.push(input as Record<string,unknown>);
    // The supervisor's own connection, which lasts as long as the browser.
    const held=net.connect({path:mac.socketPath((input as {exitKey:string}).exitKey)!},()=>held.write('HOLD\n'));
    held.on('error',()=>{}).resume();
    const {exits}=mac as unknown as {exits:Map<string,{holds:Set<unknown>}>},count=opened.length;
    await vi.waitFor(()=>expect([...exits.values()][0]?.holds.size).toBe(count));
    const others=stopBrowser;stopBrowser=()=>{others();held.destroy();};
    return {opened:true};
  }});
  cleanup.push(()=>host.harness.lifecycle.dispose());
  await createAccountPoolPlugin({vpnPayload:async (now:number)=>vpnProof(now,'connected'),usageUrl:'data:application/json,{}',fetch:async()=>Response.json({})} as never)(host.bb);
  const {behavior}=host.harness,call=(method:string,input:unknown)=>behavior.callRpc(method,input);
  const created=await behavior.runCli(['account','add','--provider','claude','--draft','--email','person@example.test','--label','Synthetic']);
  expect(created.exitCode).toBe(0);
  const accountId=/[0-9a-f]{8}-[0-9a-f-]{27}/.exec(created.stdout??'')![0];
  const endpoint=`http://127.0.0.1:${(exit.address() as net.AddressInfo).port}`;
  await call('egress.configure',{...profile,endpoint});
  await call('egress.bind',{accountId,ref:{id:profile.id,version:1}});

  // On the server itself, from the page and from the command line.
  await call('browser.open',{accountId});
  expect((await behavior.runCli(['browser','open',accountId])).exitCode).toBe(0);
  expect(local).toHaveBeenCalledTimes(2);
  const beside=local.mock.calls[0]![0].exit!;
  for(const [options] of local.mock.calls){expect(options).toMatchObject({exit:{timezone:'Europe/Helsinki'},routedAccountIds:[accountId]});expect(options).not.toHaveProperty('proxyUrl');}
  expect(asked.splice(0).sort()).toEqual(['claude.ai','geo.example']); // The second click asks nothing again.
  expect(await visit(beside.socketPath)).toBe('HTTP/1.1 200');expect(asked.splice(0)).toEqual(['claude.ai']);

  await call('config.set',{browserHostId:'mac-browser'});
  await call('browser.open',{accountId});
  await call('browser.open',{accountId});
  expect(asked.sort()).toEqual(['claude.ai','geo.example']);
  expect(opened).toHaveLength(2);expect(opened[1]).toEqual(opened[0]);
  expect(opened[0]).toMatchObject({timezone:'Europe/Helsinki',exitKey:expect.stringMatching(/^[a-f0-9]{24}$/)});
  expect(JSON.stringify(opened)).not.toContain('127.0.0.1');

  // The account gets another exit while the browser is open.
  admit=false;
  await call('egress.configure',{...profile,endpoint,version:2});
  await call('egress.bind',{accountId,ref:{id:profile.id,version:2}});
  const before=asked.length;
  expect(await visit(beside.socketPath)).toBe('');expect(asked).toHaveLength(before);
  await expect(call('browser.open',{accountId})).rejects.toThrow('Полностью закройте его');
  stopBrowser();
  await vi.waitFor(async()=>{await expect(call('browser.open',{accountId})).rejects.toThrow('без которых вход не работает: claude.ai.');},{timeout:10_000,interval:100});
  expect(opened).toHaveLength(2);expect(local).toHaveBeenCalledTimes(2);
},30_000);

it('gives a browser its exit and the timezone set for that version, without touching the registry',async()=>{
  const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222',ref={id:profile.id,version:1};
  const values=new Map<string,unknown>();
  const kv:PoolKvStorage={get:async k=>structuredClone(values.get(k)) as never,set:async(k,v)=>{values.set(k,structuredClone(v));},delete:async k=>{values.delete(k);},list:async()=>[...values.keys()]};
  const start=async()=>{const e=new AccountEgress(kv,async()=>'pool-host',async()=>true);cleanup.push(()=>e.close());await e.initialize();return e;};
  const e=await start();
  await e.configure(profile);await e.configure({...profile,version:2});
  expect(await e.browserExit(a)).toBeUndefined();
  await e.bind(a,ref);await e.bind(b,ref);
  const before=await kv.get('account-egress-v1'),first=(await e.browserExit(a))!;
  expect(first).toEqual({proxyUrl:'http://127.0.0.1:19081/',serverKey:expect.stringMatching(/^[a-f0-9]{24}$/)});
  expect((await e.browserExit(b))!.serverKey).not.toBe(first.serverKey);
  await e.setTimezone(ref,'Europe/Madrid');
  await expect(e.setTimezone(ref,'Mars/Base')).rejects.toThrow('IANA');
  await expect(e.setTimezone({...ref,version:3},'Europe/Madrid')).rejects.toThrow('not found');
  // An earlier version of the plugin still reads this registry.
  expect(await kv.get('account-egress-v1')).toEqual(before);
  const restarted=await start();
  expect(await restarted.browserExit(a)).toEqual({...first,timezone:'Europe/Madrid'});
  expect(restarted.displaySnapshot().timezones).toEqual({'node-one:1':'Europe/Madrid'});
  expect(restarted.serverExit(a,first.serverKey!)?.port).toBe('19081');expect(restarted.serverExit(b,first.serverKey!)).toBeNull();
  await restarted.bind(a,{...ref,version:2});
  expect(restarted.serverExit(a,first.serverKey!)).toBeNull();expect((await restarted.browserExit(a))!.timezone).toBeUndefined();
  await restarted.setTimezone(ref,null);expect(restarted.displaySnapshot()).not.toHaveProperty('timezones');
});
