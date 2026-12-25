import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {afterEach,expect,it,vi} from 'vitest';
import {GUARD_UNREADABLE_GRACE_MS} from './network-flights.js';
import {createAccountPoolPlugin} from './server.js';

// The whole Pooler with an open response and a synthetic Guard of either version.
const machine='host_poolserver';
type Answer='direct'|'connected'|'late'|'failed'|'offline'|'manual'|'restore'|'vpn-lost'|'absent';
const unanswered={late:'timeout',failed:'check_failed',offline:'host_unavailable'} as const;
const refused={manual:'manual_block',restore:'restore_required','vpn-lost':'vpn_unavailable',absent:'vpn_unavailable'} as const;
function reply(method:string,answer:Answer){
  const v5=method==='networkDecisionV5';
  const base={schema:`bb-vpn-guard/network-decision/${v5?5:2}`,hostId:machine};
  if(answer==='direct'||answer==='connected')return {...base,allowed:true,...(v5?{temporary:false}:{}),reason:answer};
  if(answer==='late'||answer==='failed'||answer==='offline')
    return v5?{...base,allowed:false,temporary:true,reason:unanswered[answer]}:{...base,allowed:false,reason:'vpn_unavailable'};
  return {...base,allowed:false,...(v5?{temporary:false}:{}),reason:refused[answer]};
}

const cleanups:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{vi.restoreAllMocks();for(const clean of cleanups.splice(0).reverse())await clean();});

async function pool(guardVersion:'current'|'before-v5'='current'){
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'pool-guard-late-'));
  cleanups.push(()=>fs.rm(dataDir,{recursive:true,force:true}));
  await fs.writeFile(path.join(dataDir,'host-id'),machine);
  let steady:Answer='direct',next:Answer[]=[],now=1_800_000_000_000;
  const calls:string[]=[];
  const host=createFakePluginHost({pluginId:'account-pool-balanced',dataDir,sdk:{
    hosts:{list:async()=>[makeHostResponse({id:machine})],get:async({hostId}:{hostId:string})=>makeHostResponse({id:hostId})},
    system:{providerStates:async()=>({providers:[]}),config:async()=>({primaryHostId:machine})},
    plugins:{list:async()=>({plugins:[]}),callRpc:async({method}:{method:string})=>{
      calls.push(method);
      if(guardVersion==='before-v5'&&method==='networkDecisionV5')throw Object.assign(Error('unknown method'),{status:404,code:'unknown_method'});
      return reply(method,next.shift()??steady);
    }},
  } as never});
  cleanups.push(()=>host.harness.lifecycle.dispose());
  const lines:string[]=[];
  for(const level of ['debug','info','warn'] as const)vi.spyOn(host.bb.log,level).mockImplementation(line=>{lines.push(`${level} ${line}`);});
  const upstream=vi.fn<typeof fetch>(async()=>new Response(new ReadableStream<Uint8Array>({
    start(controller){controller.enqueue(new TextEncoder().encode('event: ping\ndata: {"type":"ping"}\n\n'));}}),
  {headers:{'content-type':'text/event-stream'}}));
  await createAccountPoolPlugin({usageUrl:'data:application/json,{}',fetch:upstream,fetchIpv4:upstream,now:()=>now})(host.bb);
  const hub=host.harness.behavior.runService('hub');
  cleanups.push(async()=>{hub.controller.abort();await hub.done;});
  const rpc=host.harness.behavior.callRpc;
  await rpc('account.add',{provider:'claude',source:{kind:'api-key',apiKey:'synthetic'},label:null,priority:100});
  await rpc('config.set',{vpnGuardEnabled:true,vpnOnlyProviders:[]});
  const file=path.join(dataDir,'client.token');
  const issued=await host.harness.behavior.runCli(['client','add','fixture','--project','project-one','--output',file]);
  expect(issued.exitCode,issued.stderr).toBe(0);
  const token=(await fs.readFile(file,'utf8')).trim().split('=').at(-1)!;
  const request=()=>host.harness.behavior.fetchHttp('POST','/v1/messages',{headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
    body:JSON.stringify({model:'claude-sonnet-5',max_tokens:1,stream:true,messages:[{role:'user',content:'hello'}]})});
  /** One round of the periodic check, which the service otherwise repeats every second. */
  const enforce=async()=>{
    const service=host.harness.behavior.runService('network-policy');
    service.controller.abort();await service.done;await new Promise(resolve=>setTimeout(resolve,0));
  };
  const open=async()=>{
    const response=await request();expect(response.status).toBe(200);
    const reader=response.body!.getReader();await reader.read();
    const result={outcome:'open'};
    // An interrupted event stream ends with an error event or with a failed read.
    void reader.read().then(({value})=>{result.outcome=`ended ${new TextDecoder().decode(value)}`;},error=>{result.outcome=String((error as Error).message);});
    cleanups.push(()=>reader.cancel().catch(()=>undefined));
    return result;
  };
  const permissions=()=>lines.filter(line=>line.includes('Account Pooler Guard permission'))
    .map(line=>({level:line.split(' ')[0],event:JSON.parse(line.slice(line.indexOf('{'))) as {attempt:number;outcome:string;reason?:string}}))
    .map(({level,event})=>[level,event.attempt,event.outcome,event.reason]);
  return {upstream,calls,request,open,enforce,permissions,
    guard:(answer:Answer,...first:Answer[])=>{steady=answer;next=first;calls.length=0;lines.length=0;},
    later:(ms:number)=>{now+=ms;}};
}

it.each(['late','failed','offline'] as const)('keeps an open response when the check of a direct machine is %s',async answer=>{
  const f=await pool(),response=await f.open();
  f.guard(answer);await f.enforce();
  expect(f.calls.length).toBeGreaterThan(0);
  expect(response.outcome).toBe('open');
  // The machine is confirmed again, so the next silence gets the whole allowance.
  f.guard('direct');await f.enforce();
  f.later(GUARD_UNREADABLE_GRACE_MS*2);
  f.guard(answer);await f.enforce();
  expect(response.outcome).toBe('open');
});

it('repeats an unanswered check once and tells lateness, a failed read, an offline machine and a refusal apart',async()=>{
  const f=await pool();await f.open();
  f.guard('direct','late');await f.enforce();
  expect(f.permissions()).toEqual([['debug',1,'timeout','timeout'],['debug',2,'direct','direct']]);
  expect(f.calls).toHaveLength(2);
  f.guard('late');await f.enforce();
  expect(f.permissions()).toEqual([['debug',1,'timeout','timeout'],['warn',2,'timeout','timeout']]);
  f.guard('failed');await f.enforce();
  expect(f.permissions()).toEqual([['debug',1,'rpc_failed','check_failed'],['warn',2,'rpc_failed','check_failed']]);
  // The catalog did answer: the machine is not connected. Asking again at once adds nothing.
  f.guard('offline');await f.enforce();
  expect(f.permissions()).toEqual([['warn',1,'rpc_failed','host_unavailable']]);
  f.guard('manual');await f.enforce();
  expect(f.permissions()).toEqual([['warn',1,'blocked','manual_block']]);
});

it('ends an open response once the machine stays unconfirmed for the whole allowance',async()=>{
  const f=await pool(),response=await f.open();
  f.guard('late');await f.enforce();
  f.later(GUARD_UNREADABLE_GRACE_MS-1);await f.enforce();
  expect(response.outcome).toBe('open');
  f.later(1);await f.enforce();
  expect(response.outcome).toContain('VPN_GUARD_UNAVAILABLE');
});

it('sends a new request after a successful repeat and refuses it temporarily without one',async()=>{
  const f=await pool();
  for(const answer of ['late','failed'] as const){
    f.upstream.mockClear();f.guard('direct',answer);await f.open();
    expect(f.upstream).toHaveBeenCalledTimes(1);
  }
  for(const answer of ['late','failed','offline'] as const){
    f.upstream.mockClear();f.guard(answer);
    const response=await f.request();
    expect(response.status).toBe(503);
    expect(response.headers.get('x-bb-pool-error')).toBe('VPN_GUARD_UNAVAILABLE');
    expect(response.headers.get('retry-after')).toBe('10');
    expect(f.upstream).not.toHaveBeenCalled();
  }
});

it.each(['manual','restore','absent','vpn-lost'] as const)('ends open responses and refuses new ones at once on a refusal: %s',async answer=>{
  const f=await pool();
  f.guard(answer==='vpn-lost'?'connected':'direct');
  const response=await f.open();
  f.guard(answer);await f.enforce();
  expect(response.outcome).toContain('VPN_GUARD_BLOCKED');
  // A refusal is never asked for twice.
  expect(f.calls).toHaveLength(1);
  f.upstream.mockClear();
  expect((await f.request()).headers.get('x-bb-pool-error')).toBe('VPN_GUARD_BLOCKED');
  expect(f.upstream).not.toHaveBeenCalled();
});

it('lets a manual block end a response that was going on without confirmation',async()=>{
  const f=await pool(),response=await f.open();
  f.guard('late');await f.enforce();
  expect(response.outcome).toBe('open');
  // The repeat finds the block.
  f.guard('manual','late');await f.enforce();
  expect(response.outcome).toContain('VPN_GUARD_BLOCKED');
});

it('works with a Guard that has no V5 as before and does not ask for the unknown method every time',async()=>{
  const f=await pool('before-v5'),response=await f.open();
  expect(f.calls.filter(method=>method==='networkDecisionV5')).toHaveLength(1);
  f.guard('direct');await f.enforce();
  expect(f.calls).toEqual(['networkDecisionV2']);
  expect(response.outcome).toBe('open');
  // Its V2 answer does not say whether the check was late, so it stays a refusal.
  f.guard('late');await f.enforce();
  expect(response.outcome).toContain('VPN_GUARD_BLOCKED');
});
