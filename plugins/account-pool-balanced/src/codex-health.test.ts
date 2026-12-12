import {expect,it} from 'vitest';
import {CodexHealth} from './codex-health.js';

it('isolates projects, aggregates across models and permits one recovery probe at each step',()=>{
  let now=0;
  const health=new CodexHealth(()=>now);
  const start=(model='one')=>health.begin('project','account',model,true);
  start()!('early');
  start()!('neutral');
  start('two')!('early');
  expect(health.blocked('other','account','one')).toBe(false);
  expect(health.blocked('project','other','one')).toBe(false);
  for(const seconds of [30,60,120,300,300]){
    now+=seconds*1000-1;
    expect(start()).toBeNull();
    now+=seconds*100+2;
    const probe=start()!;
    expect(start()).toBeNull();
    probe('early');
  }
  now+=331000;
  start()!('completed');
  expect(start()).not.toBeNull();
});

it('tracks late failures and accepts a confirmed scoped recovery',()=>{
  const h=new CodexHealth(()=>0);
  const route=['p','a','m'] as const;
  const send=()=>h.begin(...route,false)!;
  send()('late'); send()('late');
  expect(h.blocked(...route)).toBe(false);
  send()('late');
  expect(h.blocked(...route)).toBe(true);
  send()('completed');
  expect(h.blocked(...route)).toBe(false);
});
