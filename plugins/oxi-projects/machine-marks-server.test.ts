import {createServer,type RequestListener} from 'node:http';
import type {AddressInfo} from 'node:net';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {ZodError} from 'zod';
import {createFakePluginHost,makeHostResponse,makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {setupMachineMarks} from './machine-marks-server';
const cleanups:Array<()=>Promise<void>>=[];afterEach(async()=>{for(const fn of cleanups.splice(0))await fn();});
function host(settings:Record<string,string>={},sdk:any={hosts:{list:async()=>[makeHostResponse({id:'host_a',name:'Example'})]}}){const h=createFakePluginHost({pluginId:'oxi-projects',settings,sdk});setupMachineMarks(h.bb);cleanups.push(()=>h.harness.lifecycle.dispose());return h.harness;}
it('starts disabled and saves only a valid explicit configuration',async()=>{
 const h=host();const view:any=await h.behavior.callRpc('machineMarksRead',{});expect(view.config.enabled).toBe(false);expect(view.hosts[0].name).toBe('Example');
 const config={enabled:true,hosts:{host_a:{kind:'local'}}};await h.behavior.callRpc('machineMarksSave',{config,revision:view.revision});
 expect((await h.behavior.callRpc('machineMarksRead',{}) as any).config).toEqual(config);
 await expect(h.behavior.callRpc('machineMarksSave',{config,revision:view.revision})).rejects.toThrow(/изменились/);
});
it('reports corrupt storage without overwriting it and refuses stale repair',async()=>{
 const h=host({threadMachineMarks:'broken'});const view:any=await h.behavior.callRpc('machineMarksRead',{});expect(view.config).toBeNull();expect(view.error).toMatch(/повреждена/);
 await expect(h.behavior.callRpc('machineMarksSave',{config:{enabled:true,hosts:{host_a:{kind:'invalid'}}},revision:view.revision})).rejects.toThrow();
 expect((await h.behavior.callRpc('machineMarksRead',{}) as any).config).toBeNull();
});
it('does not turn roster failure into a successful empty list',async()=>{
 const h=host({}, {hosts:{list:async()=>{throw Error('private upstream details');}}});
 await expect(h.behavior.callRpc('machineMarksRead',{})).rejects.toThrow(/список машин/);
});
it('returns a genuinely empty roster as a successful empty list',async()=>{
 const h=host({}, {hosts:{list:async()=>[]}});
 expect(await h.behavior.callRpc('machineMarksRead',{})).toMatchObject({hosts:[],error:null});
 expect(h.inspection.logEntries).toEqual([]);
});
describe('machineMarksConfig',()=>{
 it('returns only the configuration and revision without listing machines',async()=>{
  const list=vi.fn(async()=>{throw Error('roster unavailable');});
  const config={enabled:true,hosts:{host_a:{kind:'local'}}};
  const h=host({threadMachineMarks:JSON.stringify(config)}, {hosts:{list}});
  const view:any=await h.behavior.callRpc('machineMarksConfig',{});
  expect(view).toEqual({config,revision:expect.stringMatching(/^[a-f0-9]{64}$/)});
  expect(list).not.toHaveBeenCalled();
  // The editor stays strict in the same state.
  await expect(h.behavior.callRpc('machineMarksRead',{})).rejects.toThrow(/список машин/);
  expect(list).toHaveBeenCalledTimes(1);
 });
 it('shares its revision with the editor and follows saves',async()=>{
  const h=host();const before:any=await h.behavior.callRpc('machineMarksConfig',{});
  expect((await h.behavior.callRpc('machineMarksRead',{}) as any).revision).toBe(before.revision);
  const config={enabled:true,hosts:{}};await h.behavior.callRpc('machineMarksSave',{config,revision:before.revision});
  const after:any=await h.behavior.callRpc('machineMarksConfig',{});expect(after.config).toEqual(config);expect(after.revision).not.toBe(before.revision);
 });
 it('reports corrupt storage as a null configuration',async()=>{
  expect(await host({threadMachineMarks:'broken'}).behavior.callRpc('machineMarksConfig',{})).toMatchObject({config:null});
 });
});

const SECRET='private-upstream-details';
// Same shape as the BB SDK: the response body is present in both `message` and `body`.
const httpError=(status:number)=>Object.assign(Error(`HTTP ${status}: ${SECRET}`),{name:'BbHttpError',status,code:null,body:{message:SECRET}});
const named=(name:string)=>Object.assign(Error(SECRET),{name});
async function rosterFailure(list:(args:{signal:AbortSignal})=>Promise<unknown>){
 const h=host({}, {hosts:{list}});
 const error:any=await h.behavior.callRpc('machineMarksRead',{}).then(()=>{throw Error('expected a failure');},e=>e);
 return {error,logs:h.inspection.logEntries as Array<{level:string;message:string}>};
}
describe('machine roster failure diagnostics',()=>{
 afterEach(()=>{vi.restoreAllMocks();});
 it.each<[string,()=>unknown,string,string?]>([
  ['HTTP status',()=>httpError(503),'http_503'],
  ['foreign cancellation',()=>named('AbortError'),'cancelled'],
  ['BB client timeout',()=>named('BbRequestTimeoutError'),'transport_timeout'],
  ['socket timeout',()=>new TypeError('fetch failed',{cause:Object.assign(Error(SECRET),{code:'UND_ERR_HEADERS_TIMEOUT'})}),'transport_timeout','UND_ERR_HEADERS_TIMEOUT'],
  ['malformed JSON',()=>new SyntaxError(SECRET),'invalid_response'],
  ['unexpected JSON shape',()=>new ZodError([{code:'custom',path:[],message:SECRET,input:SECRET}]),'invalid_response'],
  ['wrapped refused connection',()=>Error(SECRET,{cause:new TypeError('fetch failed',{cause:Object.assign(Error(SECRET),{code:'ECONNREFUSED'})})}),'network','ECONNREFUSED'],
  ['fetch failure without a code',()=>new TypeError('fetch failed'),'network'],
  ['fetch failure with an unrecognized code',()=>new TypeError('fetch failed',{cause:Object.assign(Error(SECRET),{code:'PRIVATE_TOKEN'})}),'network'],
  ['unrecognized code',()=>Object.assign(Error(SECRET),{code:'PRIVATE_TOKEN'}),'unknown'],
  ['programming error',()=>new TypeError(SECRET),'unknown'],
  ['non-error value',()=>SECRET,'unknown'],
 ])('classifies %s without exposing the upstream response',async(_name,make,category,code)=>{
  const {error,logs}=await rosterFailure(async()=>{throw make();});
  expect(error.message).toBe(`Не удалось получить список машин (${category}). Повторите загрузку.`);
  expect(logs).toHaveLength(1);expect(logs[0].level).toBe('warn');
  expect(logs[0].message).toMatch(new RegExp(`^Machine roster read failed: category=${category}${code?` code=${code}`:''} durationMs=\\d+ loopPauseMs=\\d+$`));
  expect(`${JSON.stringify(logs)}${error.stack}`).not.toMatch(/private-upstream|PRIVATE_TOKEN/);
  // BB logs the whole cause chain, so a raw cause would publish the response body.
  expect(error.cause).toBeUndefined();
 });
 it('reports an invalid roster entry without leaking it',async()=>{
  const {logs,error}=await rosterFailure(async()=>[{id:'host_a',name:{secret:SECRET}}]);
  expect(logs[0]?.message).toContain('category=invalid_response ');
  expect(JSON.stringify(logs)+error.message).not.toContain(SECRET);
 });
 it('keeps the five-second deadline and recognizes it as its own timeout',async()=>{
  const native=AbortSignal.timeout.bind(AbortSignal);const timeout=vi.spyOn(AbortSignal,'timeout').mockImplementation(()=>native(20));
  // The transport never settles, even after cancellation.
  const {logs}=await rosterFailure(()=>new Promise(()=>{}));
  expect(timeout.mock.calls).toEqual([[5000]]);
  expect(logs[0].message).toContain('category=own_timeout ');
 });
 it('stops measuring the event loop once a read settles',async()=>{
  const started=vi.spyOn(globalThis,'setInterval'),stopped=vi.spyOn(globalThis,'clearInterval');
  await host().behavior.callRpc('machineMarksRead',{});await rosterFailure(async()=>{throw Error('unavailable');});
  const probes=started.mock.results.map(result=>result.value);
  expect(probes).toHaveLength(2);for(const probe of probes)expect(stopped).toHaveBeenCalledWith(probe);
 });
 it('recovers on the next read and logs only the failure',async()=>{
  const list=vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(httpError(500)).mockResolvedValueOnce([makeHostResponse({id:'host_a',name:'Example'})]);
  const h=host({}, {hosts:{list}});await h.behavior.callRpc('machineMarksRead',{});
  await expect(h.behavior.callRpc('machineMarksRead',{})).rejects.toThrow(/http_500/);
  expect((await h.behavior.callRpc('machineMarksRead',{}) as any).hosts).toHaveLength(1);
  expect(h.inspection.logEntries).toHaveLength(1);
 });
});
describe('machine roster failures over loopback HTTP',()=>{
 afterEach(()=>{vi.restoreAllMocks();});
 const listen=async(handler:RequestListener)=>{
  const server=createServer(handler);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  cleanups.push(()=>new Promise(resolve=>{server.closeAllConnections();server.close(()=>resolve());}));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/hosts`;
 };
 const load=async(url:string,signal:AbortSignal)=>{const response=await fetch(url,{signal});if(!response.ok)throw httpError(response.status);return response.json();};
 it.each<[string,RequestListener,string]>([
  ['an HTTP error',(_,res)=>{res.statusCode=500;res.end(SECRET);},'http_500'],
  ['a dropped connection',req=>{req.socket.destroy();},'network'],
  ['a truncated body',(_,res)=>{res.writeHead(200,{'content-length':'100'});res.write('[');setImmediate(()=>res.destroy());},'network'],
  ['a non-JSON body',(_,res)=>{res.end(`<p>${SECRET}</p>`);},'invalid_response'],
 ])('distinguishes %s',async(_name,handler,category)=>{
  const url=await listen(handler);const {logs}=await rosterFailure(({signal})=>load(url,signal));
  expect(logs[0].message).toContain(`category=${category} `);expect(logs[0].message).not.toContain(SECRET);
 });
 it('recognizes its own timeout while the body is still arriving',async()=>{
  const url=await listen((_,res)=>{res.writeHead(200);res.write('[');});const native=AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal,'timeout').mockImplementation(()=>native(150));
  const {logs}=await rosterFailure(({signal})=>load(url,signal));expect(logs[0].message).toContain('category=own_timeout ');
 });
 it('shows a stalled local process as the cause of a timeout against a healthy service',async()=>{
  const url=await listen((_,res)=>{res.end('[]');});const native=AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal,'timeout').mockImplementation(()=>native(100));
  const {logs}=await rosterFailure(({signal})=>{
   const pending=load(url,signal);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300);return pending;
  });
  const [,category,pause]=/category=(\S+) .*loopPauseMs=(\d+)/.exec(logs[0].message)!;
  expect(category).toBe('own_timeout');expect(Number(pause)).toBeGreaterThanOrEqual(250);
 });
 it('does not blame the local process when the service itself is slow',async()=>{
  const url=await listen(()=>{});const native=AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal,'timeout').mockImplementation(()=>native(400));
  const {logs}=await rosterFailure(({signal})=>load(url,signal));
  const [,category,duration,pause]=/category=(\S+) durationMs=(\d+) loopPauseMs=(\d+)/.exec(logs[0].message)!;
  expect(category).toBe('own_timeout');expect(Number(pause)).toBeLessThan(Number(duration)/2);
 });
});
it('uses the thread environment rather than the server or current project host',async()=>{
 const h=host({}, {threads:{get:async()=>makeThreadResponse({environmentId:null})}});
 expect(await h.behavior.callRpc('machineMarkThread',{threadId:'thr_a'})).toEqual({host:null});
 expect(h.inspection.sdk.callsTo('hosts.list')).toHaveLength(0);
});
it('serializes concurrent settings saves so only one stale snapshot wins',async()=>{
 const h=host();const view:any=await h.behavior.callRpc('machineMarksRead',{});
 const r=await Promise.allSettled([h.behavior.callRpc('machineMarksSave',{config:{enabled:true,hosts:{}},revision:view.revision}),h.behavior.callRpc('machineMarksSave',{config:{enabled:true,hosts:{host_b:{kind:'other'}}},revision:view.revision})]);
 expect(r.filter(x=>x.status==='fulfilled')).toHaveLength(1);
});
