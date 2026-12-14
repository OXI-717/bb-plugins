import {expect,it,vi} from 'vitest';
import {z} from 'zod';
import {hostContract} from './contract.js';

vi.mock('./trusted-read.js',()=>({readVpnEvidence:vi.fn(async()=>({state:'connected',assurance:'verified_ipv4',reason:'ok',updatedAt:1,probeAt:1}))}));
vi.mock('./passive-state.js',()=>({readCommand:vi.fn(),readPassiveState:vi.fn(),selectVpnEvidence:vi.fn(async(_file:string,stored:unknown)=>{
  await new Promise(resolve=>setTimeout(resolve,40));return stored;
})}));

it('reports host-side readState execution time on the monotonic clock',async()=>{
  vi.useFakeTimers();
  try {
    const entry=(await import('./host.js')).default as unknown as {handlers:{readState:(input:null,context:unknown)=>Promise<unknown>}};
    const live=new AbortController();
    const pending=entry.handlers.readState(null,{signal:live.signal,lifecycle:{signal:live.signal}});
    await vi.advanceTimersByTimeAsync(40);
    const result=hostContract.readState.output.parse(await pending);
    expect(result.timing).toEqual({executionMs:40});
  } finally {vi.useRealTimers();}
});

it('keeps readState compatible across host worker and server versions',()=>{
  const evidence={state:'connected',assurance:'verified_ipv4',reason:'ok',updatedAt:1,probeAt:1} as const;
  // Older host workers omit timing.
  expect(hostContract.readState.output.parse({state:'connected',evidence})).not.toHaveProperty('timing');
  // Older servers used the same non-strict object without timing and strip it.
  const olderServer=z.object({state:z.enum(['connected','disconnected','unknown']),evidence:z.object({}).passthrough().optional()});
  expect(olderServer.parse({state:'connected',evidence,timing:{executionMs:3}})).not.toHaveProperty('timing');
  expect(()=>hostContract.readState.output.parse({state:'connected',evidence,timing:{executionMs:-1}})).toThrow();
});
