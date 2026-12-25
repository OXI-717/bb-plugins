import {randomUUID} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {NativeQuota} from './native-quota.js';
import {NativeSessions,type NativeCaller} from './native-sessions.js';
import {EXECUTOR,SECOND_EXECUTOR,startNativeOwnerPool} from './native-owner-test-fixture.js';

// Synthetic identities only. No real host, account, thread or process is used.
const STATE='native-agy-sessions-v1',SLOTS='native-agy-slots-v1',THREADS='native-agy-thread-accounts-v1',EXITS='native-egress-v1';
const base={callerIds:['host-one','host-two'],catalogCallerIds:['host-one'],projectIds:['project-one'],autopilotAllowed:true};
const old={...base,id:'old-one',accountId:'account-old',hostId:'host-one',label:'Old',enabled:false};
const oldElsewhere={...old,id:'old-two',hostId:'host-two'};
const kept={...base,id:'kept-one',accountId:'account-kept',hostId:'host-one',label:'Kept',enabled:true};
const keptElsewhere={...kept,id:'kept-two',hostId:'host-two'};
const caller:NativeCaller={hostId:'host-one',projectId:'project-one',threadId:'thread-one'};
const routing=(priority:number,label:string)=>({role:'primary',priority,label});
const lease=(state:string,executor:object=old)=>({id:randomUUID(),executor,caller,sessionId:randomUUID(),kind:'task',state,createdAt:900,deadline:9000});
const event={at:900,event:'released',executorId:'old-one',accountId:'account-old',hostId:'host-one',projectId:'project-one'};

const stateRecord=(extra:object={})=>({managed:true,executors:[old,oldElsewhere,kept,keptElsewhere],leases:[],events:[event],
  preferredExecutors:{'host-one':'old-one','host-two':'kept-two'},
  accountRouting:{'account-old':routing(1,'Old card'),'account-kept':routing(5,'Kept card')},
  accountConcurrency:{'account-old':16,'account-kept':16},...extra});
const slotsRecord={capacity:{'account-old':24,'account-kept':20},reserve:{
  'account-old':{reservedSlots:3,priorityThreadIds:['thread-old']},'account-kept':{reservedSlots:2,priorityThreadIds:['thread-kept']}}};

async function fixture(state:object=stateRecord(),slots:object|undefined=slotsRecord){
  const data=new Map<string,unknown>([[STATE,state],...(slots?[[SLOTS,slots]] as const:[])]);
  const writes:string[]=[];
  const target={data,writes,failing:undefined as string|undefined,sessions:undefined as unknown as NativeSessions,
    restart:async()=>{
      target.sessions=new NativeSessions({
        get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
        set:async(key,value)=>{
          if(key===target.failing)throw Error('disk full');
          writes.push(key);data.set(key,structuredClone(value));
        },
      },()=>1000);
      await target.sessions.initialize();
    },
    stored:()=>structuredClone(Object.fromEntries(data)) as Record<string,unknown>};
  await target.restart();
  writes.length=0;
  return target;
}

describe('removing a native account',()=>{
  it('removes the executors and every setting of the account, keeps the history and survives a restart',async()=>{
    const target=await fixture();
    const removed=vi.fn(async(_accountId:string)=>{});
    target.sessions.onAccountRemoved=removed;
    expect(await target.sessions.removeAccount('account-old')).toEqual({accountId:'account-old',executorIds:['old-one','old-two'],quota:'cleared'});
    expect(removed).toHaveBeenCalledExactlyOnceWith('account-old');
    const {[STATE]:state,[SLOTS]:slots}=target.stored() as {[STATE]:Record<string,unknown>;[SLOTS]:object};
    expect(state).toEqual({managed:true,executors:[kept,keptElsewhere],leases:[],events:[event],
      preferredExecutors:{'host-two':'kept-two'},accountRouting:{'account-kept':routing(5,'Kept card')},accountConcurrency:{'account-kept':16}});
    expect(slots).toEqual({capacity:{'account-kept':20},reserve:{'account-kept':slotsRecord.reserve['account-kept']}});
    // Outside the history nothing names the account or its executors.
    expect(JSON.stringify([{...state,events:[]},slots])).not.toMatch(/old/i);
    const before=await target.sessions.accounts();
    expect(before.accounts).toMatchObject([{accountId:'account-kept',label:'Kept card',priority:5,maxConcurrentSessions:20,reservedSlots:2}]);
    await target.restart();
    expect(await target.sessions.accounts()).toEqual(before);
    expect(await target.sessions.accountIds()).toEqual(new Set(['account-kept']));
    await expect(target.sessions.removeAccount('account-old')).rejects.toMatchObject({status:404});
  });

  it('removes the last account',async()=>{
    const target=await fixture(stateRecord({executors:[old]}));
    await target.sessions.removeAccount('account-old');
    await target.restart();
    expect(await target.sessions.accounts()).toMatchObject({managed:true,accounts:[]});
  });

  it.each<[string,string,object,string]>([
    ['is unknown','account-none',{},'native-account-not-found'],
    ['has a name of a built-in property','constructor',{},'native-account-not-found'],
    ['has one enabled executor',old.accountId,{executors:[old,{...oldElsewhere,enabled:true},kept]},'native-account-enabled'],
    ['has a queued lease',old.accountId,{leases:[lease('queued')]},'native-executor-busy'],
    // A stored active lease becomes uncertain at the start of the plugin.
    ['has an uncertain lease',old.accountId,{leases:[lease('uncertain')]},'native-executor-busy'],
  ])('refuses and changes nothing when the account %s',async(_name,accountId,extra,code)=>{
    const target=await fixture(stateRecord(extra));
    const removed=vi.fn(async()=>{});
    target.sessions.onAccountRemoved=removed;
    const before=target.stored();
    await expect(target.sessions.removeAccount(accountId)).rejects.toThrow(code);
    expect(target.stored()).toEqual(before);
    await target.restart();
    expect(target.stored()).toEqual(before);
    expect(removed).not.toHaveBeenCalled();
  });

  it('refuses while a diagnostic holds an active lease on the disabled account',async()=>{
    const target=await fixture(stateRecord({executors:[old,kept]}));
    const input={accountId:'account-old',executorId:'old-one',hostId:'host-one',projectId:'project-one',model:'example-model'};
    let refusal:unknown;
    const result=await target.sessions.probe(input,async()=>true,async({token})=>{
      const who={hostId:'host-one',projectId:'project-one'};
      const {leaseId,state}=await target.sessions.request(who,{action:'acquire',executorId:'old-one',sessionId:randomUUID(),kind:'diagnostic'},token);
      expect(state).toBe('active');
      refusal=await target.sessions.removeAccount('account-old').catch((error:unknown)=>error);
      await target.sessions.request(who,{action:'release',leaseId,stopped:true},token);
      return {...input,status:'verified',verified:true,observedAt:1000,catalog:[]} as never;
    });
    expect(result.accountId).toBe('account-old');
    expect(refusal).toMatchObject({status:409,code:'native-executor-busy'});
    expect((await target.sessions.accountIds()).has('account-old')).toBe(true);
  });

  it('is not held back by a lease of another account',async()=>{
    const target=await fixture(stateRecord({leases:[lease('uncertain',kept)]}));
    await target.sessions.removeAccount('account-old');
    expect((await target.sessions.snapshot()).leases).toMatchObject([{accountId:'account-kept',state:'uncertain'}]);
  });

  it('leaves the whole account in place when the removal cannot be stored',async()=>{
    const target=await fixture();
    const before=target.stored();
    target.failing=STATE;
    await expect(target.sessions.removeAccount('account-old')).rejects.toThrow('native-storage-unavailable');
    expect(target.stored()).toEqual(before);
    target.failing=undefined;
    await target.restart();
    expect((await target.sessions.accounts()).accounts[0]).toMatchObject({accountId:'account-old',maxConcurrentSessions:24,reservedSlots:3});
  });

  it('finishes at the next start when only the slot record could not be stored',async()=>{
    const target=await fixture();
    target.failing=SLOTS;
    await expect(target.sessions.removeAccount('account-old')).rejects.toThrow('native-storage-unavailable');
    target.failing=undefined;
    await target.restart();
    expect(await target.sessions.accountIds()).toEqual(new Set(['account-kept']));
    expect(JSON.stringify(target.data.get(SLOTS))).not.toContain('account-old');
    // Later writes use the ordinary order again.
    target.writes.length=0;
    const {selectionRevision}=await target.sessions.accounts();
    await target.sessions.updateAccount({accountId:'account-kept',expectedRevision:selectionRevision,maxConcurrentSessions:22});
    expect(target.writes).toEqual([SLOTS,STATE]);
  });

  it('keeps the choice between other accounts when the removed one had the only routing rule',async()=>{
    // Project rules count only while some routing rule is stored.
    const narrow={...kept,projects:{onlySelected:false,rules:[{projectId:'project-one',role:'inherit'}]}};
    const wide={...kept,id:'wide-one',accountId:'account-wide',projects:{onlySelected:false,rules:[]}};
    const target=await fixture(stateRecord({executors:[old,wide,narrow],preferredExecutors:{'host-one':'wide-one'},
      accountRouting:{'account-old':routing(1,'Old card')},accountConcurrency:{'account-old':16}}),undefined);
    const other={...caller,projectId:'project-two'};
    const choices=async()=>[await target.sessions.executorFor(caller),await target.sessions.executorFor(other)];
    expect(await choices()).toEqual(['kept-one','wide-one']);
    await target.sessions.removeAccount('account-old');
    expect(await choices()).toEqual(['kept-one','wide-one']);
    await target.restart();
    expect(await choices()).toEqual(['kept-one','wide-one']);
  });

  it('keeps the order of equal accounts on another machine',async()=>{
    // kept-one is preferred on its host, kept-two is not: one stored priority cannot describe both.
    const only=(executor:object,hostId:string)=>({...executor,callerIds:[hostId]});
    const rival={...only(keptElsewhere,'host-two'),id:'rival-one',accountId:'account-rival'};
    const target=await fixture(stateRecord({executors:[old,only(kept,'host-one'),only(keptElsewhere,'host-two'),rival],
      preferredExecutors:{'host-one':'kept-one'},accountRouting:{'account-old':routing(1,'Old card')},accountConcurrency:{'account-old':16}}),undefined);
    const choices=async()=>[await target.sessions.executorFor(caller),await target.sessions.executorFor({...caller,hostId:'host-two'})];
    expect(await choices()).toEqual(['kept-one','kept-two']);
    await target.sessions.removeAccount('account-old');
    expect(await choices()).toEqual(['kept-one','kept-two']);
  });
});

describe('threads that last used a removed account',()=>{
  const scope=(threadId:string)=>({hostId:'host-one',projectId:'project-one',threadId});
  const entry=(threadId:string,accountId:string)=>({...scope(threadId),accountId,at:500});
  const entries=[entry('thread-one','account-old'),entry('thread-two','account-kept'),entry('thread-three','account-old')];
  const remembering=async()=>{
    const target=await fixture();
    target.data.set(THREADS,{entries});
    await target.restart();
    return target;
  };

  it('are forgotten with the account, and other threads keep theirs',async()=>{
    const target=await remembering();
    expect(target.data.get(THREADS)).toEqual({entries});
    expect(await target.sessions.threadAccount(scope('thread-one'))).not.toBeNull();
    target.writes.length=0;
    await target.sessions.removeAccount('account-old');
    expect(target.data.get(THREADS)).toEqual({entries:[entries[1]]});
    // The list never runs ahead of the registry.
    expect(target.writes.indexOf(THREADS)).toBeGreaterThan(target.writes.indexOf(STATE));
    // The header can still say why the agent forgot this chat, but names no account.
    expect((await target.sessions.threadAccount(scope('thread-one')))?.view).toEqual({phase:'ended',since:500,account:null,
      historyLost:{reason:'account-removed',at:500,pending:true}});
    expect((await target.sessions.threadAccount(scope('thread-two')))?.view.account).toMatchObject({label:'Kept card'});
  });

  it('stay when the removal is refused or cannot be stored',async()=>{
    const target=await remembering();
    await expect(target.sessions.removeAccount('account-kept')).rejects.toThrow('native-account-enabled');
    expect(target.data.get(THREADS)).toEqual({entries});
    target.failing=STATE;
    await expect(target.sessions.removeAccount('account-old')).rejects.toThrow('native-storage-unavailable');
    expect(target.data.get(THREADS)).toEqual({entries});
  });

  it('are forgotten at the next start when the list could not be stored',async()=>{
    const target=await remembering();
    target.failing=THREADS;
    await target.sessions.removeAccount('account-old');
    expect(target.data.get(THREADS)).toEqual({entries});
    target.failing=undefined;
    await target.restart();
    expect(target.data.get(THREADS)).toEqual({entries:[entries[1]]});
  });
});

describe('quota data of a removed account',()=>{
  const now=1_800_000_000_000;
  const report=(accountId:string)=>({schema:'oxi/native-account-quota/1',accountId,executorId:accountId,hostId:'host-one',observedAt:now,
    rows:[{group:'Example',window:'weekly',remainingPercent:5,resetAt:now+86_400_000},
      {group:'Example',window:'fiveHour',remainingPercent:100,resetAt:now+60_000}]});
  const quota=async()=>{
    const target={stored:undefined as unknown,save:vi.fn(async(value:unknown)=>{target.stored=structuredClone(value);}),quota:undefined as unknown as NativeQuota};
    const targets=['account-old','account-kept'].map(accountId=>({accountId,executorId:accountId,hostId:'host-one'}));
    target.quota=new NativeQuota(async()=>targets,async({accountId})=>report(accountId),()=>now,undefined,
      {storage:{load:async()=>target.stored,save:target.save}});
    await target.quota.initialize();
    await target.quota.refreshAll();
    return target;
  };

  it('drops reports, failures and alerts of that account only',async()=>{
    const target=await quota();
    expect(target.quota.latest('account-old')).toBeDefined();
    await target.quota.retain(async()=>new Set(['account-kept']));
    expect(target.quota.latest('account-old')).toBeUndefined();
    expect(target.quota.latest('account-kept')).toBeDefined();
    expect(JSON.stringify(target.stored)).not.toContain('account-old');
    expect(target.stored).toMatchObject({reports:[{accountId:'account-kept'}],alerts:[{},{},{}]});
    target.save.mockClear();
    await target.quota.retain(async()=>new Set(['account-kept']));
    expect(target.save).not.toHaveBeenCalled();
  });

  it('keeps the data in memory when the store refuses',async()=>{
    const target=await quota();
    target.save.mockRejectedValueOnce(Error('disk full'));
    await expect(target.quota.retain(async()=>new Set(['account-kept']))).rejects.toThrow();
    expect(target.quota.latest('account-old')).toBeDefined();
    await target.quota.retain(async()=>new Set(['account-kept']));
    expect(target.quota.latest('account-old')).toBeUndefined();
  });

  it('reports a removal whose quota data is still there',async()=>{
    const target=await fixture();
    target.sessions.onAccountRemoved=async()=>{throw Error('disk full');};
    expect(await target.sessions.removeAccount('account-old')).toMatchObject({quota:'pending'});
    expect(await target.sessions.accountIds()).toEqual(new Set(['account-kept']));
  });
});

describe('bb pool native remove',()=>{
  const cleanups:(()=>Promise<void>)[]=[];
  afterEach(async()=>{for(const cleanup of cleanups.splice(0))await cleanup();});

  it('needs the confirmation, reports refusals and clears the saved quota',async()=>{
    const alert=(accountId:string,digit:string)=>({id:digit.repeat(64),accountId,groupId:'a'.repeat(16),window:'weekly',threshold:90,observedAt:1,resetAt:8e15});
    const target=await startNativeOwnerPool([],{state:stateRecord({executors:[{...EXECUTOR,enabled:false},SECOND_EXECUTOR],
      preferredExecutors:{},accountRouting:{},accountConcurrency:{},events:[]}),
      // The third account left the registry earlier, and its quota data stayed behind.
      quota:{version:1,reports:[],failures:[],alerts:[alert('subscription-one','1'),alert('subscription-two','2'),alert('subscription-gone','3')]}});
    cleanups.push(()=>target.dispose());
    const alerts=()=>(JSON.parse((target.host.bb.storage.database().prepare('SELECT state_json FROM pool_native_quota_state').get() as {state_json:string})
      .state_json) as {alerts:{accountId:string}[]}).alerts.map(entry=>entry.accountId);
    expect(alerts()).toEqual(['subscription-one','subscription-two']);
    for(const command of [['native','remove'],['native','remove','subscription-one'],['native','remove','subscription-one','--yes'],
      ['native','remove','subscription-one','--confirmed','extra']]){
      const result=await target.runCli(command);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('bb pool native remove <account-id> --confirmed');
    }
    expect(await target.runCli(['native','remove','subscription-two','--confirmed'])).toMatchObject({exitCode:1,stderr:expect.stringContaining('native-account-enabled')});
    expect(await target.runCli(['native','remove','subscription-none','--confirmed'])).toMatchObject({exitCode:1,stderr:expect.stringContaining('native-account-not-found')});
    expect(alerts()).toEqual(['subscription-one','subscription-two']);
    const done=await target.runCli(['native','remove','subscription-one','--confirmed']);
    expect(done.exitCode).toBe(0);
    expect(JSON.parse(done.stdout)).toEqual({accountId:'subscription-one',executorIds:['executor-one'],quota:'cleared'});
    expect(alerts()).toEqual(['subscription-two']);
    const snapshot=JSON.parse((await target.runCli(['native','status','--json'])).stdout) as {executors:object[]};
    expect(snapshot.executors).toMatchObject([{id:'executor-two'}]);
    expect(target.logs().map(entry=>JSON.stringify(entry)).filter(line=>line.includes('account-remove'))).toHaveLength(1);
  });

  it('gives back the exit of the account, also one left by an earlier removal',async()=>{
    // Nothing is assigned, so the test opens no port of the pool.
    const route=(port:number)=>({ref:null,port});
    const target=await startNativeOwnerPool([],{state:stateRecord({executors:[{...EXECUTOR,enabled:false},SECOND_EXECUTOR],
      preferredExecutors:{},accountRouting:{},accountConcurrency:{},events:[]}),
      exits:{schema:1,workGateway:null,routes:{'subscription-one':route(18460),'subscription-two':route(18461),'subscription-gone':route(18462)}}});
    cleanups.push(()=>target.dispose());
    const routes=async()=>Object.keys((await target.host.bb.storage.kv.get<{routes:object}>(EXITS))!.routes);
    expect(await routes()).toEqual(['subscription-one','subscription-two']);
    expect((await target.runCli(['native','remove','subscription-one','--confirmed'])).exitCode).toBe(0);
    expect(await routes()).toEqual(['subscription-two']);
  });
});
