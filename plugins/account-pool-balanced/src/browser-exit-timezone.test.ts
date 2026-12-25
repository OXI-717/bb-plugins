import http from 'node:http';
import net from 'node:net';
import {afterEach,expect,it} from 'vitest';
import {countryTimezone,extractBrowserLaunchErrorCode,resolveExitTimezone,type ExitTimezoneOptions,type GeoAttemptDiagnostic} from './browser-profiles.js';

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
async function fixture(options:{country?:string;allowed?:string[]}={}){
  const origin=await listen(http.createServer((q,r)=>{
    if(q.url==='/geo')r.end(JSON.stringify({timezone:'Europe/Oslo'}));
    else r.end(`fl=1\nip=192.0.2.1\nloc=${options.country??'NL'}\ncolo=XYZ\n`);
  }));
  const allowed=options.allowed??['provider.test'],seen:string[]=[];
  const exit=http.createServer();
  exit.on('connect',(q,client)=>{
    const name=q.url!.split(':')[0]!;seen.push(name);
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
it('knows a country only when all of its clocks agree for the coming year',()=>{
  const now=Date.UTC(2026,11,25);
  expect(countryTimezone('NL',now)).toBe('Europe/Amsterdam');
  expect(countryTimezone('DE',now)).toBe('Europe/Berlin');
  expect(countryTimezone('SG',now)).toBe('Asia/Singapore');
  for(const country of ['US','RU','ES','PT','BR','AU','XX','T1','','../x'])expect(countryTimezone(country,now)).toBeNull();
});
