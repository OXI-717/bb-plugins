import test from 'node:test';
import assert from 'node:assert/strict';
import {createFailureLog,DEFAULT_COOLDOWN_STEPS_MS} from '../failure-log.ts';

test('coalesces identical failure bursts with bounded exponential backoff',()=>{
 let now=1_000_000;
 const log=createFailureLog({now:()=>now});
 assert.equal(log.recordFailure('default','SSH unavailable'),'Federation request failed (default): SSH unavailable');
 // Burst of 6 identical failures within 15s cooldown -> all suppressed.
 for(let i=0;i<6;i++){
  now+=500;
  assert.equal(log.recordFailure('default','SSH unavailable'),null);
 }
 // Just before 15s boundary -> still suppressed (7th suppressed).
 now=1_000_000+14_999;
 assert.equal(log.recordFailure('default','SSH unavailable'),null);
 // At 15s boundary -> emits summary with 7 suppressed, advances to 30s cooldown.
 now=1_000_000+15_000;
 assert.equal(log.recordFailure('default','SSH unavailable'),'Federation request failed (default): SSH unavailable (7 suppressed)');
 // Inside 30s cooldown -> suppressed.
 now+=29_999;
 assert.equal(log.recordFailure('default','SSH unavailable'),null);
 // At 30s -> emits with 1 suppressed, advances to 60s.
 now+=1;
 assert.equal(log.recordFailure('default','SSH unavailable'),'Federation request failed (default): SSH unavailable (1 suppressed)');
 // Advance through 60s -> 120s -> 300s -> stays capped at 300s.
 const expectedSteps=[60_000,120_000,300_000,300_000];
 for(const step of expectedSteps){
  now+=step-1;
  assert.equal(log.recordFailure('default','SSH unavailable'),null);
  now+=1;
  assert.equal(log.recordFailure('default','SSH unavailable'),'Federation request failed (default): SSH unavailable (1 suppressed)');
 }
 // Single failure after full cooldown with 0 suppressed omits suffix.
 now+=300_000;
 assert.equal(log.recordFailure('default','SSH unavailable'),'Federation request failed (default): SSH unavailable');
 assert.deepEqual([...DEFAULT_COOLDOWN_STEPS_MS],[15_000,30_000,60_000,120_000,300_000]);
});

test('reason change emits immediately with prior suppressed count and resets backoff',()=>{
 let now=10_000;
 const log=createFailureLog({now:()=>now});
 assert.equal(log.recordFailure('default','SSH unavailable'),'Federation request failed (default): SSH unavailable');
 now+=1_000;
 assert.equal(log.recordFailure('default','SSH unavailable'),null);
 now+=1_000;
 assert.equal(log.recordFailure('default','SSH unavailable'),null);
 // Escalate backoff once first.
 now=10_000+15_000;
 assert.equal(log.recordFailure('default','SSH unavailable'),'Federation request failed (default): SSH unavailable (2 suppressed)');
 now+=5_000;
 assert.equal(log.recordFailure('default','SSH unavailable'),null);
 // Reason flips inside 30s cooldown -> emits immediately and resets backoff to 15s.
 now+=1_000;
 assert.equal(
  log.recordFailure('default','Bridge machine offline'),
  'Federation request failed (default): Bridge machine offline (prior SSH unavailable: 1 suppressed)',
 );
 now+=14_999;
 assert.equal(log.recordFailure('default','Bridge machine offline'),null);
 now+=1;
 assert.equal(log.recordFailure('default','Bridge machine offline'),'Federation request failed (default): Bridge machine offline (1 suppressed)');
});

test('recovery reports suppressed count, deduplicates, and resets backoff for next outage',()=>{
 let now=50_000;
 const log=createFailureLog({now:()=>now});
 assert.equal(log.recordRecovery('default'),null);
 assert.equal(log.recordFailure('default','Remote BB unavailable'),'Federation request failed (default): Remote BB unavailable');
 now+=100;
 assert.equal(log.recordFailure('default','Remote BB unavailable'),null);
 now+=100;
 assert.equal(log.recordFailure('default','Remote BB unavailable'),null);
 assert.equal(log.recordRecovery('default'),'Federation connection recovered (default) after Remote BB unavailable (2 suppressed)');
 // Second recovery is a no-op.
 assert.equal(log.recordRecovery('default'),null);
 // Next outage starts immediately at step 0.
 now+=100;
 assert.equal(log.recordFailure('default','Remote BB unavailable'),'Federation request failed (default): Remote BB unavailable');
 assert.equal(log.recordRecovery('default'),'Federation connection recovered (default) after Remote BB unavailable');
});

test('isolates servers, enforces bounded capacity, sanitizes invalid IDs, and supports forget/clear',()=>{
 let now=1_000;
 const log=createFailureLog({now:()=>now,maxServers:2});
 assert.equal(log.recordFailure('alpha','SSH unavailable'),'Federation request failed (alpha): SSH unavailable');
 assert.equal(log.recordFailure('beta','Bridge machine offline'),'Federation request failed (beta): Bridge machine offline');
 assert.equal(log.size(),2);
 // Adding a third server evicts oldest ('alpha').
 assert.equal(log.recordFailure('gamma','Remote BB unavailable'),'Federation request failed (gamma): Remote BB unavailable');
 assert.equal(log.size(),2);
 // 'alpha' was evicted so logging again emits immediately.
 assert.equal(log.recordFailure('alpha','SSH unavailable'),'Federation request failed (alpha): SSH unavailable');
 // Invalid / control-char server IDs collapse to 'unknown'.
 assert.equal(log.recordFailure('','Bridge worker unavailable'),'Federation request failed (unknown): Bridge worker unavailable');
 assert.equal(log.recordFailure('bad\nserver','Bridge worker unavailable'),null);
 log.forget('unknown');
 assert.equal(log.recordFailure('bad\rserver','Bridge worker unavailable'),'Federation request failed (unknown): Bridge worker unavailable');
 log.clear();
 assert.equal(log.size(),0);
});
