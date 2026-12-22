import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {MAX_TRACKED_HOSTS,POLL_SUMMARY_INTERVAL_MS,pollLog,type PollSummary} from './poll-log.js';

const quick={hostId:'host-alpha',allowed:true,reason:'direct',elapsedMs:3,queuedMs:0};
function setup() {
  const summaries:PollSummary[]=[];
  return {summaries,log:pollLog(summary=>{summaries.push(summary);})};
}
beforeEach(()=>{vi.useFakeTimers();});
afterEach(()=>{vi.useRealTimers();});

it('reports the count, p95, maximum and latest decision of each window separately',()=>{
  const {log,summaries}=setup();
  log.record(quick);
  for(let ms=1;ms<=100;ms++)expect(log.record({...quick,elapsedMs:ms})).toBeNull();
  vi.advanceTimersByTime(POLL_SUMMARY_INTERVAL_MS);
  for(let index=0;index<3;index++)log.record({...quick,elapsedMs:200.4});
  vi.advanceTimersByTime(POLL_SUMMARY_INTERVAL_MS);
  expect(summaries).toEqual([
    {windowMs:60_000,polls:100,p95Ms:96,maxMs:100,reason:'direct',reasons:{direct:100}},
    {windowMs:60_000,polls:3,p95Ms:200.4,maxMs:200.4,reason:'direct',reasons:{direct:3}},
  ]);
  log.close();
});

it.each([
  ['handler time',{elapsedMs:250}],
  ['delivery time',{queuedMs:250}],
  ['a denial',{allowed:false,reason:'timeout'}],
])('requests an immediate line for %s',(_name,change)=>{
  const {log,summaries}=setup();
  log.record({...quick,...change});
  expect(log.record({...quick,...change})).toEqual({});
  vi.advanceTimersByTime(POLL_SUMMARY_INTERVAL_MS);
  expect(summaries).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps one timer and a bounded number of machines over a large volume',()=>{
  const {log,summaries}=setup();
  for(let index=0;index<=MAX_TRACKED_HOSTS;index++)log.record({...quick,hostId:`host-${index}`});
  // The oldest machine was forgotten; the most recent one was not.
  expect(log.record({...quick,hostId:`host-${MAX_TRACKED_HOSTS}`})).toBeNull();
  expect(log.record({...quick,hostId:'host-0'})).toEqual({});
  for(let index=0;index<50_000;index++)log.record({...quick,hostId:'host-0'});
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(POLL_SUMMARY_INTERVAL_MS);
  expect(summaries).toMatchObject([{polls:50_001}]);
  expect(vi.getTimerCount()).toBe(0);
});

it('stays silent after close',()=>{
  const {log,summaries}=setup();
  log.record(quick);log.record(quick);
  log.close();
  expect(vi.getTimerCount()).toBe(0);
  expect(log.record(quick)).toBeNull();
  expect(log.record({...quick,allowed:false,reason:'timeout'})).toBeNull();
  vi.advanceTimersByTime(POLL_SUMMARY_INTERVAL_MS);
  expect(vi.getTimerCount()).toBe(0);
  expect(summaries).toEqual([]);
});

it('survives a failing sink and starts the next window clean',()=>{
  const emit=vi.fn<(summary:PollSummary)=>void>().mockImplementationOnce(()=>{throw Error('log unavailable');});
  const log=pollLog(emit);
  log.record(quick);log.record(quick);
  expect(()=>vi.advanceTimersByTime(POLL_SUMMARY_INTERVAL_MS)).not.toThrow();
  log.record(quick);
  vi.advanceTimersByTime(POLL_SUMMARY_INTERVAL_MS);
  expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({polls:1}));
  log.close();
});
