import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import type {GuardDiagnostic} from './guard-network.js';
import {NativePollLog} from './native-poll-log.js';

beforeEach(()=>{vi.useFakeTimers();});
afterEach(()=>{vi.useRealTimers();});

function fixture(){
  const lines:Array<{level:string;text:string}>=[];
  const log=new NativePollLog((level,text)=>{lines.push({level,text});});
  let next=0;
  const requestId=()=>`00000000-0000-4000-8000-${String(++next).padStart(12,'0')}`;
  const poll=(durationMs=12,hostId='host-one')=>{
    const id=requestId();
    log.poll({status:200,code:'native-guard-check',action:'poll',hostId,requestId:id,checkId:id,durationMs});
    return id;
  };
  const refuse=(code='native-guard-unavailable')=>log.poll({status:503,code,action:'poll',hostId:'host-one',requestId:requestId(),guard:'timeout'});
  const guard=(event:Partial<GuardDiagnostic>)=>log.guard('host-one',{checkId:requestId(),provider:'agy',attempt:1,stage:'guard-rpc',hostId:null,
    outcome:'allowed',reason:'connected',durationMs:5,deadlineMs:7750,deadlineOverrunMs:0,stageMs:{},...event});
  return {log,lines,poll,refuse,guard};
}
const payload=(text:string)=>JSON.parse(text.slice(text.indexOf('{')));

it('writes one summary a minute for ordinary successful polls and cuts their volume by over 90%',()=>{
  const f=fixture();
  let before=0;
  for(let second=0;second<600;second+=2){
    for(let index=0;index<3;index++){
      f.guard({});
      const id=f.poll(10+index);
      before+=Buffer.byteLength('Account Pooler native poll correlation '+JSON.stringify({
        status:200,code:'native-guard-check',action:'poll',hostId:'host-one',requestId:id,checkId:id}));
    }
    vi.advanceTimersByTime(2000);
  }
  f.log.close();
  expect(f.lines.length).toBeGreaterThanOrEqual(9);
  expect(f.lines.length).toBeLessThanOrEqual(11);
  expect(f.lines.every(line=>line.level==='debug'&&line.text.startsWith('Account Pooler native poll summary '))).toBe(true);
  const after=f.lines.reduce((total,line)=>total+Buffer.byteLength(line.text),0);
  expect(after).toBeLessThan(before*0.1);
  // Nothing is lost: the summaries account for every poll.
  const events=f.lines.map(line=>payload(line.text));
  expect(events.reduce((total,event)=>total+event.polls,0)).toBe(900);
  expect(events[0]).toMatchObject({windowMs:60000,maxMs:12,hosts:[{hostId:'host-one',maxMs:12,decision:'connected'}]});
});

it('writes refused and slow polls at once with their request IDs',()=>{
  const f=fixture();
  f.poll();
  f.refuse();
  expect(f.lines).toHaveLength(1);
  expect(f.lines[0]).toMatchObject({level:'warn',text:expect.stringContaining('native admission rejected')});
  f.poll();
  f.lines.length=0;
  f.poll(999);
  expect(f.lines).toEqual([]);
  const id=f.poll(1000);
  expect(f.lines).toEqual([{level:'debug',text:expect.stringContaining(id)}]);
  expect(f.lines[0]!.text).toContain('native poll correlation');
});

it('writes the first admitted poll after a Guard refusal, then returns to summaries',()=>{
  const f=fixture();
  f.refuse('native-guard-blocked');
  f.lines.length=0;
  const recovered=f.poll();
  expect(f.lines).toHaveLength(1);
  expect(f.lines[0]!.text).toContain(recovered);
  f.poll();
  expect(f.lines).toHaveLength(1);
});

it('writes a changed Guard decision at once even when the check is fast',()=>{
  const f=fixture();
  f.guard({});
  f.guard({});
  expect(f.lines).toEqual([]);
  f.guard({outcome:'direct',reason:'direct'});
  expect(f.lines).toHaveLength(1);
  expect(f.lines[0]!.text).toContain('"previousDecision":"connected"');
  f.guard({outcome:'direct',reason:'direct'});
  expect(f.lines).toHaveLength(1);
  f.guard({outcome:'blocked',reason:'manual_block'});
  f.guard({outcome:'direct',reason:'direct'});
  expect(f.lines).toHaveLength(3);
});

it('writes slow and failed checks at once and does not treat a cancelled caller as a decision',()=>{
  const f=fixture();
  f.guard({});
  f.guard({durationMs:1000});
  f.guard({outcome:'timeout',reason:'cancelled'});
  expect(f.lines).toHaveLength(2);
  f.guard({});
  expect(f.lines).toHaveLength(2);
});

it('separates hosts, bounds their number and flushes the last window on close',()=>{
  const f=fixture();
  for(let index=0;index<70;index++)f.poll(index,`host-${index}`);
  f.log.close();
  expect(f.lines).toHaveLength(1);
  const event=payload(f.lines[0]!.text);
  expect(event.polls).toBe(70);
  expect(event.hosts).toHaveLength(65);
  expect(event.hosts.at(-1)).toEqual({hostId:null,polls:6,maxMs:69});
  expect(vi.getTimerCount()).toBe(0);
  f.log.close();
  expect(f.lines).toHaveLength(1);
});

it('starts no window for a poll that ends after the close',()=>{
  const f=fixture();
  f.poll(1);
  f.log.close();
  f.poll(2);
  expect(vi.getTimerCount()).toBe(0);
  f.log.close();
  expect(f.lines).toHaveLength(1);
});

it('does not take a check settled by another one for a changed decision',()=>{
  const f=fixture();
  f.guard({});
  f.guard({outcome:'superseded',reason:undefined});
  f.guard({});
  expect(f.lines.filter(line=>line.text.includes('previousDecision'))).toEqual([]);
  f.log.close();
});
