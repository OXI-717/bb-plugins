import {vi} from 'vitest';
import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import plugin from './server.js';
import {statusSchema} from './contract.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

export type ControllerCall={action:string;hostId:string;restoreRevision:string|null;schedulesOnly:boolean;timeoutMs?:number;signal?:AbortSignal};
type Answer=(call:ControllerCall,reply:()=>unknown)=>unknown;

/** Stays pending until Guard cancels the call, like a real controller command. */
export const untilCancelled=(call:ControllerCall)=>new Promise<never>((_,reject)=>{
  call.signal?.addEventListener('abort',()=>reject(Object.assign(new Error('Host plugin call was cancelled'),{name:'AbortError'})),{once:true});
});
export function deferred<T=void>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}

/** Polls on real timers: `vi.waitFor` would move a mocked clock while it waits. */
export async function until<T>(read:()=>T|Promise<T>):Promise<T> {
  for(let attempt=0;;attempt++) {
    try {return await read();}
    catch(error) {if(attempt>=200)throw error;await new Promise(done=>setTimeout(done,5));}
  }
}

/** Guard with a synthetic automation controller. `answer` replaces single controller replies and `evidence` VPN readings: both may throw or stay pending. */
export async function guardWithController(options:{hosts?:string[];recoveryPending?:boolean;stored?:Record<string,unknown>}={}) {
  const hosts=options.hosts??['host-a'];
  const journal={holds:[] as {owner:string;reason:string}[],recoveryPending:options.recoveryPending??false,revision:'a'.repeat(64)};
  const offline=new Set<string>();
  const server={known:true};
  const catalog={readable:true};
  const calls:ControllerCall[]=[];
  const limits:(number|undefined)[]=[];
  let answer:Answer=(_call,reply)=>reply();
  let listingThreads=async()=>{};
  let evidence:(hostId:string)=>unknown=()=>verifiedHostResult('connected');
  const report=()=>({schema:'oxi-auto/protection-status/1',blocked:journal.holds.length>0||journal.recoveryPending,holds:[...journal.holds],
    restoreRevision:journal.revision,recoveryPending:journal.recoveryPending,pausedCount:journal.recoveryPending?1:0,activeRuns:[],errors:[],legacyBlocked:false});
  const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{
    system:{config:async()=>{if(!server.known)throw new Error('Synthetic server outage');return {primaryHostId:hosts[0]} as never;}},
    hosts:{list:async()=>{
      if(!catalog.readable)throw new Error('Synthetic catalog outage');
      return hosts.map(id=>makeHostResponse({id,status:offline.has(id)?'disconnected':'connected'}));
    }},
    threads:{listRunning:async()=>{await listingThreads();return [];}},
  },experimental_callHostRpc:async({method,hostId,input,signal})=>{
    if(method==='readState')return evidence(hostId);
    const args=input as ControllerCall&{instanceId:string};
    const call:ControllerCall={action:args.action,hostId,restoreRevision:args.restoreRevision,schedulesOnly:args.schedulesOnly,timeoutMs:limits.shift(),signal};
    calls.push(call);
    return answer(call,()=>{
      const guardOwner='vpn-guard:'+args.instanceId;
      if(args.action==='hold'||args.action==='pause') {
        const owner=args.action==='hold'?guardOwner:'manual';
        journal.holds=[...journal.holds.filter(hold=>hold.owner!==owner),{owner,reason:'Synthetic'}];
        journal.recoveryPending=true;
      }
      if(args.action==='release'){journal.holds=journal.holds.filter(hold=>hold.owner!==guardOwner);journal.revision='b'.repeat(64);}
      if(args.action==='resume'){journal.holds=[];journal.recoveryPending=false;}
      return report();
    });
  }});
  // The SDK fake does not pass the call limit on, so it is recorded on the way in.
  const client=fake.bb.hosts.experimental_client.bind(fake.bb.hosts) as unknown as (...args:unknown[])=>{call:(method:string,input:unknown,options:{timeoutMs?:number})=>Promise<unknown>};
  fake.bb.hosts.experimental_client=((...args:unknown[])=>{
    const inner=client(...args);
    return {...inner,call:(method:string,input:unknown,callOptions:{timeoutMs?:number})=>{
      if(method==='automation')limits.push(callOptions.timeoutMs);
      return inner.call(method,input,callOptions);
    }};
  }) as never;
  for(const [key,value] of Object.entries(options.stored??{}))await fake.bb.storage.kv.set(key,value);
  await plugin(fake.bb);
  const rpc=fake.harness.behavior.callRpc;
  const status=async()=>statusSchema.parse(await rpc('status',null));
  const settle=()=>until(async()=>{
    const {automations}=await status();
    if(automations.busy)throw new Error('The controller lane is busy');
    return automations;
  });
  await rpc('setHosts',{hostIds:hosts});
  return {
    fake,rpc,status,settle,calls,journal,offline,server,catalog,
    actions:()=>calls.map(call=>call.action),
    answer:(next:Answer)=>{answer=next;},
    evidence:(next:typeof evidence)=>{evidence=next;},
    /** Runs while a cycle looks for threads to stop. */
    onListRunning:(next:typeof listingThreads)=>{listingThreads=next;},
    connect:()=>rpc('setAutomationCoordination',{enabled:true,executable:'/controller/oxi-auto'}),
    /** The newest call of an action once it has been made `count` times. */
    reached:(action:string,count=1)=>until(()=>{
      const found=calls.filter(call=>call.action===action);
      if(found.length<count)throw new Error(`${action} was called ${found.length} times`);
      return found.at(-1)!;
    }),
    /** One periodic protection cycle through the real service loop. */
    cycle:async()=>{const run=fake.harness.behavior.runService('reconcile');await Promise.resolve();run.controller.abort();await run.done;},
    advance:(ms:number)=>vi.setSystemTime(Date.now()+ms),
    log:()=>fake.harness.logEntries.map(entry=>entry.message),
    dispose:()=>fake.harness.lifecycle.dispose(),
  };
}

/** A direct scheduler has no VPN state of its own: only losing sight of it asks for a hold, and no setting changes then. */
export async function guardWithDirectScheduler(others:string[]=[]) {
  const s=await guardWithController({hosts:['scheduler','controller',...others]});
  await s.rpc('setDirectHosts',{hostIds:['scheduler']});
  await s.rpc('setAutomationHost',{hostId:'controller'});
  await s.rpc('setMode',{mode:'enforce'});
  await s.connect();await s.settle();
  return s;
}
