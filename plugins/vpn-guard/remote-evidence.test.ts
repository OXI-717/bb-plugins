import {afterEach,expect,it,vi} from 'vitest';
import {readRemoteEvidence} from './remote-evidence.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

afterEach(()=>vi.useRealTimers());
it('allows a fresh remote response beyond the former worker deadline',async()=>{
  vi.useFakeTimers();
  const read=readRemoteEvidence(timeoutMs=>new Promise((resolve,reject)=>{
    const deadline=setTimeout(()=>reject(Error('exceeded its deadline')),timeoutMs);
    setTimeout(()=>{clearTimeout(deadline);resolve(verifiedHostResult('connected'));},2000);
  }),()=>{throw Error('unexpected failure');});
  await vi.advanceTimersByTimeAsync(2000);
  expect(await read).toMatchObject({state:'connected',evidence:{assurance:'verified_ipv4'},rpc:{category:'ok'}});
});
it.each([
  [Object.assign(Error('private-payload'),{code:'command_timeout'}),'timeout'],
  [Object.assign(Error('private-payload'),{body:{code:'host_unavailable'}}),'host_unavailable'],
  [Object.assign(Error('private-payload'),{name:'AbortError'}),'cancelled'],
])('records only a safe RPC category and elapsed duration for failure %#',async(error,category)=>{
  const reports:unknown[]=[];
  const result=await readRemoteEvidence(async()=>{throw error;},value=>reports.push(value));
  expect(result).toEqual({state:'unknown',rpc:{category,elapsedMs:expect.any(Number)},hostExecutionMs:null});
  expect(reports).toEqual([result.rpc]);
  expect(JSON.stringify(result)).not.toContain('private-payload');
});
it('passes through only a valid host execution time and never invents one',async()=>{
  const connected=verifiedHostResult('connected');
  expect(await readRemoteEvidence(async()=>({...connected,timing:{executionMs:3.5}}),()=>{})).toMatchObject({hostExecutionMs:3.5});
  expect(await readRemoteEvidence(async()=>connected,()=>{})).toMatchObject({hostExecutionMs:null});
  for(const executionMs of [-1,Number.NaN,Number.POSITIVE_INFINITY])
    expect(await readRemoteEvidence(async()=>({...connected,timing:{executionMs}}),()=>{})).toMatchObject({hostExecutionMs:null});
  const stale=verifiedHostResult('connected');stale.evidence.updatedAt=Date.now()-100_000;
  const rejected=await readRemoteEvidence(async()=>({...stale,timing:{executionMs:2}}),()=>{});
  expect(rejected).toMatchObject({state:'unknown',hostExecutionMs:2});
  expect(rejected).not.toHaveProperty('timing');
});
