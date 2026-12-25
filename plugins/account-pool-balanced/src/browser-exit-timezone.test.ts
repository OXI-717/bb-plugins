import {mkdtempSync,rmSync} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {checkBrowserExit,closedSignInHosts,countryTimezone,extractBrowserLaunchErrorCode,openAccountBrowser,resolveExitTimezone,type ExitTimezoneOptions,type GeoAttemptDiagnostic} from './browser-profiles.js';

const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
const listen=async(server:net.Server)=>{
  const sockets=new Set<net.Socket>();
  server.on('connection',(s:net.Socket)=>{sockets.add(s);s.on('error',()=>{}).on('close',()=>sockets.delete(s));});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  cleanup.push(()=>new Promise<void>(r=>{for(const s of sockets)s.destroy();server.close(()=>r());}));
  return (server.address() as net.AddressInfo).port;
};
/** An origin with a geo service and a provider address, and an exit that opens only the listed names. */
async function fixture(options:{country?:string;allowed?:string[];failing?:string[]}={}){
  const origin=await listen(http.createServer((q,r)=>{
    if(q.url==='/geo')r.end(JSON.stringify({timezone:'Europe/Oslo'}));
    else r.end(`fl=1\nip=192.0.2.1\nloc=${options.country??'NL'}\ncolo=XYZ\n`);
  }));
  const allowed=options.allowed??['provider.test'],seen:string[]=[];
  const exit=http.createServer();
  exit.on('connect',(q,client)=>{
    const name=q.url!.split(':')[0]!;seen.push(name);
    if(options.failing?.includes(name)){client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');return;}
    if(!allowed.includes(name)){client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');return;}
    const up=net.connect(origin,'127.0.0.1',()=>{client.write('HTTP/1.1 200 OK\r\n\r\n');client.pipe(up);up.pipe(client);});
    up.on('error',()=>client.destroy());client.on('error',()=>up.destroy());
  });
  const port=await listen(exit),log:string[]=[],diagnostics:GeoAttemptDiagnostic[]=[];
  const input:ExitTimezoneOptions={provider:'claude',proxyUrl:`http://127.0.0.1:${port}/`,geoTimeoutMs:3000,
    geoUrls:['http://geo-one.test/geo','http://geo-two.test/geo'],traceUrls:['http://provider.test/cdn-cgi/trace'],
    logGeo:line=>log.push(line),onGeoDiagnostic:entry=>diagnostics.push(entry)};
  return {seen,log,diagnostics,input,run:(more:Partial<ExitTimezoneOptions>={})=>resolveExitTimezone({...input,...more})};
}
const code=async(run:Promise<unknown>)=>extractBrowserLaunchErrorCode(await run.then(()=>null,error=>error));

it('prefers a geolocation service that the exit admits',async()=>{
  const f=await fixture({allowed:['geo-one.test','provider.test']});
  expect(await f.run()).toBe('Europe/Oslo');expect(f.seen).toEqual(['geo-one.test']);
});
it('reads the country from the provider when the exit admits only its domains',async()=>{
  const f=await fixture();
  expect(await f.run()).toBe('Europe/Amsterdam');
  expect(f.seen).toEqual(['geo-one.test','geo-two.test','provider.test']);
  expect(f.diagnostics.map(d=>d.outcome)).toEqual(['proxy_connect','proxy_connect','ok']);
  expect(f.log.join()).not.toMatch(/192\.0\.2\.1|provider\.test|127\.0\.0\.1/);
});
it('refuses to choose between the timezones of one country, until the operator names one',async()=>{
  const f=await fixture({country:'US'});
  expect(await code(f.run())).toBe('exit_timezone_ambiguous');
  f.seen.length=0;
  expect(await f.run({timezone:'America/Denver'})).toBe('America/Denver');
  // The exit is still checked, and the closed services are not asked.
  expect(f.seen).toEqual(['provider.test']);
});
it('does not take an unknown country for an answer',async()=>{
  expect(await code((await fixture({country:'XX'})).run())).toBe('exit_geo_unavailable');
});
it('separates an exit that refuses the provider from one that is down, also with a named timezone',async()=>{
  const closed=await fixture({allowed:[]});
  expect(await code(closed.run())).toBe('exit_refused');
  expect(await code(closed.run({timezone:'Europe/Oslo'}))).toBe('exit_refused');
  const probe=net.createServer();await new Promise<void>(r=>probe.listen(0,'127.0.0.1',r));
  const {port}=probe.address() as net.AddressInfo;await new Promise<void>(r=>probe.close(()=>r()));
  const down={proxyUrl:`http://127.0.0.1:${port}/`};
  expect(await code(closed.run(down))).toBe('proxy_unreachable');
  expect(await code(closed.run({...down,timezone:'Europe/Oslo'}))).toBe('proxy_unreachable');
});
const openAi=['auth.openai.com','auth-cdn.oaistatic.com','cdn.openai.com','sentinel.openai.com','chatgpt.com'];
it('names every closed address that the sign-in needs, before any other reason',async()=>{
  const f=await fixture({allowed:['auth.openai.com','chatgpt.com']});
  const error=await checkBrowserExit({...f.input,provider:'codex'}).then(()=>null,e=>e);
  expect(extractBrowserLaunchErrorCode(error)).toBe('exit_hosts_closed');
  expect(closedSignInHosts(error)).toEqual(['auth-cdn.oaistatic.com','cdn.openai.com','sentinel.openai.com']);
  expect(f.seen).toEqual(expect.arrayContaining(openAi));
  // A timezone set by the operator does not skip the check.
  expect(await code(checkBrowserExit({...f.input,provider:'codex',timezone:'Europe/Oslo'}))).toBe('exit_hosts_closed');
});
it('opens on an exit that admits the sign-in, and does not call a passing failure a closed address',async()=>{
  const f=await fixture({allowed:[...openAi,'provider.test'],failing:['cdn.openai.com']});
  expect(await checkBrowserExit({...f.input,provider:'codex'})).toBe('Europe/Amsterdam');
});
it('keeps the reason of an exit that is down',async()=>{
  const probe=net.createServer();await new Promise<void>(r=>probe.listen(0,'127.0.0.1',r));
  const {port}=probe.address() as net.AddressInfo;await new Promise<void>(r=>probe.close(()=>r()));
  expect(await code(checkBrowserExit({...(await fixture()).input,provider:'codex',proxyUrl:`http://127.0.0.1:${port}/`}))).toBe('proxy_unreachable');
});
it('starts no browser through an exit of either kind that closes the sign-in',async()=>{
  const f=await fixture({allowed:['provider.test']}),dataDir=mkdtempSync(path.join(tmpdir(),'pool-exit-hosts-')),transportImpl=vi.fn(async()=>{});
  cleanup.push(async()=>rmSync(dataDir,{recursive:true,force:true}));
  const id='11111111-1111-4111-8111-111111111111';
  await expect(openAccountBrowser({...f.input,accounts:[{id,provider:'codex',label:'Synthetic',email:null}],query:id,dataDir,heliumRoot:path.join(dataDir,'helium'),
    pluginId:'account-pool-balanced',platformName:'linux',readVpn:async()=>({state:'connected',assurance:'verified_ipv4'}) as never,listRunning:async()=>[],exists:()=>true,transportImpl}))
    .rejects.toMatchObject({code:'exit_hosts_closed'});
  expect(transportImpl).not.toHaveBeenCalled();
});
it('knows a country only when all of its clocks agree for the coming year',()=>{
  const now=Date.UTC(2026,11,25);
  expect(countryTimezone('NL',now)).toBe('Europe/Amsterdam');
  expect(countryTimezone('DE',now)).toBe('Europe/Berlin');
  expect(countryTimezone('SG',now)).toBe('Asia/Singapore');
  for(const country of ['US','RU','ES','PT','BR','AU','XX','T1','','../x'])expect(countryTimezone(country,now)).toBeNull();
});
