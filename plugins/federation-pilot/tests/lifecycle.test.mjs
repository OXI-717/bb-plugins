import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mountFederation} from '../lifecycle.mjs';
// mountFederation() returns before the configuration is read; let the background read finish.
const settle=()=>new Promise(resolve=>setImmediate(resolve));
// A page with a manual clock: advance(ms) fires due timers in order.
function fakePage(){
 const timers=new Map(),transports=[];let id=0,now=0;
 const win={fetch:async()=>{},setTimeout:(fn,ms)=>{timers.set(++id,{fn,at:now+ms});return id;},clearTimeout:id=>timers.delete(id)};
 return {win,timers,transports,
  createTransport:({config})=>{const transport={config,state:{},disposed:false,dispose(){transport.disposed=true;}};transports.push(transport);return transport;},
  async advance(ms){
   const until=now+ms;
   for(;;){
    await settle();
    const due=[...timers].filter(([,t])=>t.at<=until).sort((a,b)=>a[1].at-b[1].at)[0];
    if(!due)break;
    timers.delete(due[0]);now=due[1].at;due[1].fn();
   }
   now=until;
  }};
}
test('open tabs follow enable/write/disable changes and release all state on abort',async()=>{
 const signal=new AbortController();const timers=new Map();let id=0,config=null,created=0,disposed=0;
 const win={fetch:async()=>{},setTimeout:fn=>{timers.set(++id,fn);return id},clearTimeout:id=>timers.delete(id)};
 const tick=async()=>{const [id,fn]=timers.entries().next().value;timers.delete(id);await fn();await settle()};
 const dispose=await mountFederation({signal:signal.signal,generation:1},win,'test',{
  readConfig:async()=>config,createTransport:()=>({state:{},dispose:()=>disposed++,knownRemoteIds:new Set([++created])})
 });
 await settle();assert.equal(created,0);assert.equal(timers.size,1);
 config={enabled:true,allowWrites:false};await tick();assert.equal(created,1);
 await tick();assert.equal(created,1);
 config={enabled:true,allowWrites:true};await tick();assert.equal(created,2);assert.equal(disposed,1);
 config=null;await tick();assert.equal(disposed,2);assert.equal(win.__federationPilot,undefined);
 config={enabled:true,allowWrites:true};await tick();assert.equal(created,3);
 signal.abort();dispose();assert.equal(disposed,3);assert.equal(timers.size,0);assert.equal(win.__federationPilotMount,undefined);
});
test('late config response cannot install after generation abort',async()=>{
 const signal=new AbortController();let resolve,created=0;
 const pending=new Promise(r=>resolve=r);
 const {win,timers}=fakePage();
 const mounting=mountFederation({signal:signal.signal},win,'test',{readConfig:()=>pending,createTransport:()=>{created++;}});
 signal.abort();resolve({enabled:true});await mounting;await settle();
 assert.equal(created,0);assert.equal(timers.size,0,'must not schedule');assert.equal(win.__federationPilotMount,undefined);
});
test('same configuration retries after transient transport installation failure',async()=>{
 const signal=new AbortController();let timer,tries=0;
 const win={fetch:async()=>{},setTimeout:fn=>(timer=fn,1),clearTimeout:()=>{}};
 const old=console.warn;console.warn=()=>{};
 try{
  const dispose=await mountFederation({signal:signal.signal},win,'test',{readConfig:async()=>({enabled:true}),createTransport:()=>{if(++tries===1)throw Error('transient');return {state:{},dispose(){}};}});
  await settle();assert.equal(tries,1);await timer();assert.equal(tries,2);assert.ok(win.__federationPilot);dispose();
 }finally{console.warn=old;}
});
test('removing one configured server rebuilds a single transport with the remaining connection',async()=>{
 const signal=new AbortController();let timer,disposed=0,config={enabled:true,servers:[{serverId:'alpha'},{serverId:'beta'}]};const installed=[];
 const win={fetch:async()=>{},setTimeout:fn=>(timer=fn,1),clearTimeout:()=>{}};
 const dispose=await mountFederation({signal:signal.signal},win,'test',{readConfig:async()=>config,createTransport:({config})=>{installed.push(config.servers.map(s=>s.serverId));return {state:{},dispose:()=>disposed++};}});
 await settle();config={enabled:true,servers:[{serverId:'beta'}]};await timer();assert.deepEqual(installed,[['alpha','beta'],['beta']]);assert.equal(disposed,1);dispose();assert.equal(disposed,2);
});
test('mount returns before the server answers the first configuration request',async()=>{
 const signal=new AbortController(),page=fakePage();
 const mounting=mountFederation({signal:signal.signal},page.win,'test',{readConfig:()=>new Promise(()=>{}),createTransport:page.createTransport});
 const outcome=await Promise.race([mounting,new Promise(resolve=>setTimeout(resolve,200,'still waiting'))]);
 assert.equal(typeof outcome,'function','BB gives a content script 10 seconds, the server may need longer');
 outcome();
});
test('a first answer slower than the BB mount limit still starts federation',async()=>{
 const signal=new AbortController(),page=fakePage();let answer,reads=0;
 const dispose=await mountFederation({signal:signal.signal,generation:7},page.win,'test',{
  readConfig:()=>{reads++;return new Promise(resolve=>{answer=resolve;});},createTransport:page.createTransport});
 await page.advance(20_000);
 assert.equal(reads,1,'one request at a time');assert.equal(page.win.__federationPilot,undefined);
 answer({enabled:true});await settle();
 assert.equal(page.transports.length,1);assert.equal(page.win.__federationPilot.state,page.transports[0].state);
 assert.equal(page.win.__federationPilot.generation,7);
 dispose();assert.equal(page.timers.size,0);
});
test('a request that never answers is cancelled and asked again, before and after federation started',async()=>{
 const signal=new AbortController(),page=fakePage(),requests=[],old=console.warn,warnings=[];console.warn=(...args)=>warnings.push(args.join(' '));
 try{
  // The reader ignores its signal on purpose: the limit must not depend on it.
  const dispose=await mountFederation({signal:signal.signal},page.win,'test',{
   readConfig:({signal})=>new Promise(resolve=>requests.push({signal,resolve})),createTransport:page.createTransport});
  await page.advance(35_000);
  assert.equal(requests.length,2);assert.equal(requests[0].signal.aborted,true);assert.equal(requests[1].signal.aborted,false);
  assert.match(warnings[0],/no answer in 30000 ms/);
  requests[0].resolve({enabled:true,stale:true});await settle();
  assert.equal(page.transports.length,0,'an answer after the limit is ignored');
  requests[1].resolve({enabled:true});await settle();
  assert.equal(page.transports.length,1);
  await page.advance(40_000);
  assert.equal(requests.length,4);assert.equal(requests[2].signal.aborted,true);
  assert.equal(page.transports[0].disposed,false,'a lost refresh keeps the working transport');
  dispose();
 }finally{console.warn=old;}
});
for(const [name,stop] of [['dispose',(signal,dispose)=>dispose()],['abort',signal=>signal.abort()]])
 test(`${name} during the first request cancels it and leaves nothing behind`,async()=>{
  const signal=new AbortController(),page=fakePage(),old=console.warn,warnings=[];let answer,request;console.warn=(...args)=>warnings.push(args);
  try{
   const dispose=await mountFederation({signal:signal.signal},page.win,'test',{
    readConfig:({signal})=>{request=signal;return new Promise(resolve=>{answer=resolve;});},createTransport:page.createTransport});
   assert.ok(page.win.__federationPilotMount);
   stop(signal,dispose);
   assert.equal(request.aborted,true);assert.equal(page.win.__federationPilotMount,undefined);assert.equal(page.timers.size,0);
   answer({enabled:true});await page.advance(60_000);
   assert.equal(page.transports.length,0);assert.equal(page.win.__federationPilot,undefined);assert.equal(page.timers.size,0);
   assert.deepEqual(warnings,[]);
  }finally{console.warn=old;}
 });
test('a repeated mount during the first request adds no second transport and the page can mount again later',async()=>{
 const signal=new AbortController(),page=fakePage(),answers=[];
 const deps={readConfig:()=>new Promise(resolve=>answers.push(resolve)),createTransport:page.createTransport};
 const dispose=await mountFederation({signal:signal.signal},page.win,'test',deps);
 assert.equal(await mountFederation({signal:signal.signal},page.win,'test',deps),undefined);
 assert.equal(answers.length,1);
 answers[0]({enabled:true});await settle();
 assert.equal(await mountFederation({signal:signal.signal},page.win,'test',deps),undefined);
 assert.equal(page.transports.length,1);
 dispose();assert.equal(page.transports[0].disposed,true);
 const again=await mountFederation({signal:signal.signal},page.win,'test',deps);
 answers[1]({enabled:true});await settle();
 assert.equal(page.transports.length,2);again();
});
test('an answer that arrives in the same tick as dispose installs nothing',async()=>{
 const signal=new AbortController(),page=fakePage();let answer;
 const dispose=await mountFederation({signal:signal.signal},page.win,'test',{
  readConfig:()=>new Promise(resolve=>{answer=resolve;}),createTransport:page.createTransport});
 answer({enabled:true});dispose();await page.advance(60_000);
 assert.equal(page.transports.length,0);assert.equal(page.win.__federationPilot,undefined);assert.equal(page.timers.size,0);
});
