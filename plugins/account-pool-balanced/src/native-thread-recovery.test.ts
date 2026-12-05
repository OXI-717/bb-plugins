import {describe,expect,it,vi} from 'vitest';
import type {BbPluginApi} from '@get-bb/plugin-sdk';
import {registerNativeThreadRecovery,nativeThreadRecoveryContract} from './native-thread-recovery.js';
import type {NativeSessions} from './native-sessions.js';

const target = {threadId:'thread-one', projectId:'project-one', hostId:'host-one'};
const leaseId = '00000000-0000-4000-8000-000000000001';
const thread = {id:target.threadId, projectId:target.projectId, providerId:'acp-agy', environment:{hostId:target.hostId}};
const client = {kind:'client'};

function fixture() {
  const handlers:Record<string,(input:unknown,context?:unknown)=>Promise<unknown>> = {};
  const get = vi.fn(async () => thread);
  const bb = {sdk:{threads:{get}}, rpc:{register:(_contract:unknown, methods:object)=>Object.assign(handlers,methods)}};
  const sessions = {threadRecovery:vi.fn(async()=>({state:'uncertain',leaseId})),checkThreadStopped:vi.fn(async()=>({state:'kept'}))};
  const verify = vi.fn(async()=>false);
  registerNativeThreadRecovery(bb as unknown as BbPluginApi,sessions as unknown as NativeSessions,verify);
  return {handlers,sessions,get,verify};
}

describe.each(['native.threadRecovery','native.checkThreadStopped'] as const)('%s',method=>{
  const input = method==='native.threadRecovery' ? target : {...target,leaseId};
  it('requires a BB client caller and a matching BB environment',async()=>{
    const {handlers,sessions,get,verify} = fixture();
    for(const caller of [undefined,{kind:'plugin'},{kind:'plugin',pluginId:'oxi-thread-list'}])
      await expect(handlers[method](input,{experimental_caller:caller})).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    for(const override of [{id:'different-thread'},{projectId:'different-project'},{environment:{hostId:'different-host'}},{providerId:'different-provider'}]){
      get.mockResolvedValueOnce({...thread,...override});
      await expect(handlers[method](input,{experimental_caller:client})).rejects.toThrow();
    }
    expect(sessions.threadRecovery).not.toHaveBeenCalled();
    expect(sessions.checkThreadStopped).not.toHaveBeenCalled();
    await handlers[method](input,{experimental_caller:client});
    if(method==='native.checkThreadStopped')expect(sessions.checkThreadStopped).toHaveBeenCalledWith(input,leaseId,verify);
    else expect(sessions.threadRecovery).toHaveBeenCalledWith(input);
    for(const key of Object.keys(target))
      expect(nativeThreadRecoveryContract[method].input.safeParse({...input,[key]:undefined}).success).toBe(false);
    expect(nativeThreadRecoveryContract[method].input.safeParse({...input,pid:1}).success).toBe(false);
  });
});
