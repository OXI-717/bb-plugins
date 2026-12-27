import {AsyncLocalStorage,AsyncResource} from 'node:async_hooks';
import {setFlagsFromString} from 'node:v8';
import {runInNewContext} from 'node:vm';
import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {expect,it,vi} from 'vitest';
import {verifiedHostResult} from './vpn-test-fixture.js';

/** Objects that the running version keeps for as long as it exists. */
const parts=vi.hoisted(()=>new Map<string,WeakRef<object>>());
vi.mock('./observation.js',async original=>{
  const module=await original<typeof import('./observation.js')>();
  return {...module,observationTracker:()=>{const made=module.observationTracker();parts.set('observations',new WeakRef(made));return made;}};
});
vi.mock('./poll-log.js',async original=>{
  const module=await original<typeof import('./poll-log.js')>();
  return {...module,pollLog:(...args:Parameters<typeof module.pollLog>)=>{const made=module.pollLog(...args);parts.set('poll log',new WeakRef(made));return made;}};
});
const {default:plugin}=await import('./server.js');

setFlagsFromString('--expose-gc');
const collectGarbage=runInNewContext('gc') as ()=>void;
const alive=()=>[...parts].filter(([,part])=>part.deref()).map(([name])=>name);

/** BB runs a service in a context that names its registration. Whatever is opened there keeps that context. */
const serviceContext=new AsyncLocalStorage<object>();
/** Connections of BB that were opened for a call of a service and stay in use after the plugin is gone. */
const connections:AsyncResource[]=[];

/** One version of the plugin from its start to its unloading. Nothing of it is returned. */
async function version():Promise<void> {
  const host=createFakePluginHost({pluginId:'vpn-guard',sdk:{
    hosts:{list:async()=>[makeHostResponse({id:'host-a',name:'host-a',status:'connected'})]},
    system:{config:async()=>({primaryHostId:'host-a'}) as never},
    plugins:{list:async()=>({plugins:[]}) as never,callRpc:async()=>({vpnGuardEnabled:true,vpnPolicyVersion:2,vpnOnlyProviders:['codex']}) as never},
    threads:{listRunning:async()=>[]},
  },experimental_callHostRpc:async()=>verifiedHostResult('connected')});
  const register=host.bb.background.service.bind(host.bb.background);
  host.bb.background.service=(name,service)=>{
    const record={name,start:service.start.bind(service)};
    register(name,{start:signal=>serviceContext.run({service:{record}},()=>{
      connections.push(new AsyncResource('connection'));
      return record.start(signal);
    })});
  };
  await plugin(host.bb);
  const {behavior,lifecycle}=host.harness;
  const run=behavior.runService('reconcile');
  await behavior.callRpc('setHosts',{hostIds:['host-a']});
  for(let index=0;index<5;index++)await behavior.callRpc('networkDecision',{provider:'codex',hostId:'host-a'});
  await behavior.callRpc('status',null);
  expect(alive()).toEqual(['poll log','observations']);
  run.controller.abort();
  await run.done;
  await lifecycle.dispose();
}

it('leaves nothing of an unloaded version in memory',async()=>{
  await version();
  // Finalizers let go of some objects only in the next round. A look at a weak reference in between would hold its target.
  for(let round=0;round<6;round++) {
    await new Promise(resolve=>{setTimeout(resolve,10);});
    collectGarbage();
  }
  expect(connections).toHaveLength(1);
  expect(alive()).toEqual([]);
});
