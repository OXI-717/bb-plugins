import test from 'node:test';import assert from 'node:assert/strict';
import {createRecovery,retryDelay} from '../recovery.ts';import {createTunnelCache} from '../tunnel-cache.ts';
function clock(){let time=0,id=0;const timers=new Map();return {now:()=>time,setTimer(fn,ms){timers.set(++id,{fn,ms});return id;},clearTimer(id){timers.delete(id);},timers,advance(ms){time+=ms;},async tick(){const [id,t]=timers.entries().next().value;timers.delete(id);time+=t.ms;t.fn();await new Promise(r=>setImmediate(r));}};}
test('single flight, stable backoff, recovery, GET bounded, POST once, disposal',async()=>{const c=clock();let probes=0,offline=true;const r=createRecovery({...c,probe:async()=>{probes++;if(offline)throw Error('federation:ssh_unavailable');},notify:async()=>{}});await Promise.all([r.check().catch(()=>{}),r.check().catch(()=>{})]);assert.equal(probes,1);const deadline=r.state.retryAt;for(let i=0;i<10;i++)await assert.rejects(r.run('GET',async()=>{}));assert.equal(r.state.retryAt,deadline);offline=false;await c.tick();assert.equal(r.state.status,'connected');let gets=0;await assert.rejects(r.run('GET',async()=>{gets++;throw Error();}));assert.equal(gets,2);await r.check();let posts=0;await assert.rejects(r.run('POST',async()=>{posts++;throw Error('ambiguous');}));assert.equal(posts,1);r.dispose();assert.equal(c.timers.size,0);});
test('notification failure retries, successful delivery deduplicates, recovery resets',async()=>{const c=clock();let offline=true,n=0;const r=createRecovery({...c,probe:async()=>{if(offline)throw Error('federation:bridge_offline');},notify:async()=>{if(++n===1)throw Error();}});await r.check().catch(()=>{});c.advance(120000);await r.check().catch(()=>{});await new Promise(r=>setImmediate(r));await r.check().catch(()=>{});await new Promise(r=>setImmediate(r));await r.check().catch(()=>{});assert.equal(n,2);offline=false;await r.check();offline=true;await r.check().catch(()=>{});c.advance(120000);await r.check().catch(()=>{});assert.equal(n,3);r.dispose();});
test('bounded replacement, single flight, pinned idle and disposal',async()=>{const c=clock();let opens=0,closes=0,healthy=true;const cache=createTunnelCache({...c,listening:async()=>healthy,open:async()=>{opens++;return {port:1,alive:()=>true,close:()=>closes++,pinned:()=>true};}});await Promise.all([cache.get('test:1'),cache.get('test:1')]);assert.equal(opens,1);await c.tick();assert.equal(closes,0);healthy=false;await assert.rejects(cache.get('test:1'));assert.equal(opens,2);cache.dispose();assert.equal(c.timers.size,0);});
test('backoff cap',()=>{for(let i=0;i<100;i++)assert.ok(retryDelay(i,()=>1)<=60000);});

test('old tunnel exit and old WS cleanup cannot invalidate replacement',async()=>{let n=0;const live=new Set(),sockets=new Map();const cache=createTunnelCache({listening:async port=>live.has(port),open:async()=>{const port=++n;live.add(port);return {port,generation:String(port),alive:()=>live.has(port),close(){live.delete(port);for(const [id,generation]of sockets)if(generation===String(port))sockets.delete(id);}};}});const old=await cache.get('test:1');sockets.set('old',old.generation);live.delete(old.port);const next=await cache.get('test:1');sockets.set('new',next.generation);old.close();cache.invalidate('test:1',old.generation);assert.ok(sockets.has('new'));assert.equal((await cache.get('test:1')).generation,next.generation);assert.ok(live.has(next.port));cache.dispose();});

test('ordinary WS close preserves in-flight HTTP; rearmed pinned idle timer eventually releases tunnel',async()=>{const c=clock();let pinned=true,closes=0,finishHttp;const cache=createTunnelCache({...c,listening:async()=>true,open:async()=>({port:1,generation:'one',alive:()=>true,pinned:()=>pinned,close(){closes++;}})});const resource=await cache.get('test:1');await c.tick();assert.equal(closes,0);assert.equal(c.timers.size,1);const http=new Promise(resolve=>finishHttp=()=>resolve(resource.port));pinned=false;assert.equal(closes,0);finishHttp();assert.equal(await http,1);assert.equal(closes,0);await c.tick();assert.equal(closes,1);assert.equal(c.timers.size,0);cache.dispose();});

test('onRecovered ignores intermediate and background probes while only a read action keeps failing',async()=>{
 const c=clock();
 let probeOffline=false,recovered=0;
 const r=createRecovery({...c,probe:async()=>{if(probeOffline)throw Error('federation:ssh_unavailable');},notify:async()=>{},onRecovered:()=>{recovered++;}});
 await r.check();
 assert.equal(recovered,0);
 // Action keeps failing even though health probe succeeds (e.g. oversized payload).
 for(let i=0;i<3;i++){
  await assert.rejects(r.run('GET',async()=>{throw Error('Response exceeded limit');}),/federation:bridge_unavailable/);
  await c.tick(); // Background retry probe succeeds too, but probe itself never failed.
 }
 assert.equal(recovered,0);
 // Real probe outage: deferred until retried action succeeds, or emitted when background probe recovers.
 probeOffline=true;
 await assert.rejects(r.check(),/federation:ssh_unavailable/);
 probeOffline=false;
 c.advance(2000);
 // Probe recovers inside run(), but the read action still fails -> no false recovery notification.
 await assert.rejects(r.run('GET',async()=>{throw Error('Response exceeded limit');}),/federation:bridge_unavailable/);
 assert.equal(recovered,0);
 // A later unrelated run() after that failed attempt must not fire a leaked deferred probe recovery.
 c.advance(2000);
 assert.equal(await r.run('GET',async()=>'ok'),'ok');
 assert.equal(recovered,0);
 // Real probe outage followed by background recovery -> emits once.
 probeOffline=true;
 await assert.rejects(r.check(),/federation:ssh_unavailable/);
 probeOffline=false;
 await c.tick();
 assert.equal(recovered,1);
 // Real probe outage recovered inside run() with a succeeding action -> emits once after action succeeds.
 probeOffline=true;
 await assert.rejects(r.check(),/federation:ssh_unavailable/);
 probeOffline=false;
 c.advance(2000);
 assert.equal(await r.run('GET',async()=>'ok'),'ok');
 assert.equal(recovered,2);
 r.dispose();
});
