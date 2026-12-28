import {randomUUID} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import {nativeAccountsSchema,nativeThreadAccountSchema} from './native-accounts.js';
import {NativeSessions,nativeHttp,type NativeCaller} from './native-sessions.js';
import type {NativePoolRules} from './native-settings.js';
import type {NativeQuotaView} from './native-quota-wire.js';
import {RELEASED_STATE} from './native-released-state-fixture.js';
import type {AccountPolicy,AccountSummary,WeeklyRule} from './contracts.js';

// Synthetic identities and measurements only. No real host, account, thread or process is used.
const HOUR=3_600_000,DAY=24*HOUR,START=Date.UTC(2026,0,7,12);
const SETTINGS='native-agy-settings-v1';
const LIMITS={enabled:true,fiveHourKeep:null,weeklyKeep:null,reserveDrainHours:null,schedule:null} satisfies AccountPolicy;
const executor=(name:string,extra:object={})=>({id:`executor-${name}`,accountId:`account-${name}`,hostId:'host-one',
  callerIds:['host-one'],projectIds:['project-one'],enabled:true,autopilotAllowed:true,...extra});
const thread=(threadId:string,projectId='project-one'):NativeCaller=>({hostId:'host-one',projectId,threadId});
const quota=(now:number,short:number,week=10,weekEnds=START+80*HOUR):NativeQuotaView=>({observedAt:now,rows:
  ['Gemini Models','Claude and GPT models'].flatMap(group=>[{group,window:'fiveHour' as const,remainingPercent:100-short,resetAt:START+2*HOUR},
    {group,window:'weekly' as const,remainingPercent:100-week,resetAt:weekEnds}])});
function keyed(entries:Record<string,unknown>={}){
  const data=new Map(Object.entries(entries));
  return {data,get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
    set:async(key:string,value:unknown)=>{data.set(key,structuredClone(value));}};
}
type Reply={status:number;leaseId?:string;state?:string;error?:string;opensAt:string|null};
async function fixture({names=['one'],kv=keyed(),capacity=4,configure=true}={}){
  let now=START,pool:NativePoolRules={reserveDrainHours:0};
  const readings=new Map<string,NativeQuotaView|undefined>();
  const start=async()=>{
    const next=new NativeSessions(kv,()=>now);
    await next.initialize();
    next.setQuotaSource(accountId=>readings.get(accountId),undefined,()=>pool);
    return next;
  };
  let sessions=await start();
  const id=(name:string)=>`account-${name}`;
  for(const name of names){
    readings.set(id(name),quota(now,10));
    if(!configure)continue;
    await sessions.configure(executor(name));
    await sessions.updateAccount({accountId:id(name),expectedRevision:(await sessions.accounts()).selectionRevision,maxConcurrentSessions:capacity});
  }
  if(configure)await sessions.setManaged(true);
  const send=async(who:NativeCaller,input:object):Promise<Reply>=>{
    const response=await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',headers:{authorization:'Bearer fixture-credential'},body:JSON.stringify(input)}),sessions,async()=>who);
    return {status:response.status,opensAt:response.headers.get('x-bb-native-opens-at'),...await response.json() as object};
  };
  return {kv,readings,send,get sessions(){return sessions;},at:(value:number)=>{now=value;},
    use:(name:string,short:number,week?:number,weekEnds?:number)=>{readings.set(id(name),quota(now,short,week,weekEnds));},
    common:(weeklyRule:WeeklyRule|undefined,reserveDrainHours=0)=>{pool={weeklyRule,reserveDrainHours};},
    restart:async()=>{await sessions.close();sessions=await start();},
    summary:async(name='one')=>nativeAccountsSchema.parse(await sessions.accounts()).accounts.find(a=>a.accountId===id(name))!.summary!,
    account:async(name='one')=>(await sessions.accounts()).accounts.find(a=>a.accountId===id(name))!,
    choice:(threadId:string,projectId?:string)=>sessions.executorFor(thread(threadId,projectId)),
    launch:async(threadId:string,projectId?:string)=>{
      const executorId=await sessions.executorFor(thread(threadId,projectId));
      return {executorId,...await send(thread(threadId,projectId),{action:'acquire',executorId,sessionId:randomUUID()})};
    },
    poll:(threadId:string,leaseId:string)=>send(thread(threadId),{action:'poll',leaseId}),
    release:(threadId:string,leaseId:string)=>send(thread(threadId),{action:'release',leaseId,stopped:true}),
    header:async(threadId:string)=>nativeThreadAccountSchema.nullable().parse((await sessions.threadAccount({hostId:'host-one',projectId:'project-one',threadId}))?.view??null),
  };
}
const fixed=(ceiling:number):WeeklyRule=>({mode:'fixed',ceiling});
const iso=(at:number)=>new Date(at).toISOString();
const rule=(value:WeeklyRule|null,expected:AccountSummary['weeklyBudget']|null=null,name='one')=>
  ({accountId:`account-${name}`,expected:expected??null,change:{kind:'rule' as const,rule:value}});

describe('the weekly rule',()=>{
  it('closes new sessions at its ceiling, leaves the running one alone and opens at the reset',async()=>{
    const target=await fixture();
    const running=await target.launch('thread-1');
    await target.sessions.setWeeklyBudget(rule(fixed(50)));
    target.use('one',10,50);
    expect(await target.poll('thread-1',running.leaseId!)).toMatchObject({status:200,state:'active'});
    expect(await target.launch('thread-2')).toMatchObject({status:409,error:'native-quota-reserved',opensAt:iso(START+80*HOUR)});
    expect(await target.summary()).toMatchObject({weeklyBudget:{rule:fixed(50)},weeklySpending:{mode:'fixed',ceiling:.5},eligible:false,status:'exhausted'});
    target.use('one',10,49);
    expect(await target.launch('thread-3')).toMatchObject({status:200});
  });

  it('follows its steps, and the refusal names the step that lets the chat in',async()=>{
    const target=await fixture();
    await target.sessions.setWeeklyBudget(rule({mode:'scheduled',ceiling:20,steps:[{hoursBeforeReset:48,ceiling:40},{hoursBeforeReset:24,ceiling:90}]}));
    target.use('one',10,60);
    const opens=START+(80-24)*HOUR;
    expect(await target.launch('thread-1')).toMatchObject({status:409,opensAt:iso(opens)});
    expect(await target.summary()).toMatchObject({weeklySpending:{mode:'scheduled',ceiling:.2,nextChangeAt:START+32*HOUR}});
    target.at(opens-1);target.use('one',0,60);
    expect(await target.launch('thread-2')).toMatchObject({status:409});
    target.at(opens);target.use('one',0,60);
    expect(await target.launch('thread-3')).toMatchObject({status:200});
  });

  it('gives way to the manual ceiling until it ends, and refuses a stale edit',async()=>{
    const target=await fixture();
    await target.sessions.setWeeklyBudget(rule(fixed(20)));
    target.use('one',10,50);
    const expected={rule:fixed(20),override:null};
    await target.sessions.setWeeklyBudget({accountId:'account-one',expected,change:{kind:'override',ceiling:70,until:'reset'}});
    expect(await target.launch('thread-1')).toMatchObject({status:200});
    // The client tells the time left, so the same reset moves a little.
    target.use('one',10,50,START+80*HOUR+60_000);
    expect(await target.launch('thread-2')).toMatchObject({status:200});
    // What is shown is what is enforced, and the stored rule is not touched.
    expect(await target.summary()).toMatchObject({weeklySpending:{mode:'override',ceiling:.7},weeklyBudget:{override:{ceiling:70,resetAt:START+80*HOUR}}});
    await expect(target.sessions.setWeeklyBudget({accountId:'account-one',expected,change:{kind:'clear-override'}})).rejects.toThrow('Недельное правило изменилось');
    await target.sessions.setWeeklyBudget({accountId:'account-one',expected:(await target.summary()).weeklyBudget!,change:{kind:'clear-override'}});
    expect(await target.launch('thread-3')).toMatchObject({status:409});
  });

  it('is judged for each model group with the reset of that group',async()=>{
    const target=await fixture();
    await target.sessions.setWeeklyBudget(rule({mode:'scheduled',ceiling:30,steps:[{hoursBeforeReset:24,ceiling:80}]}));
    const row=(group:string,used:number,ends:number)=>({group,window:'weekly' as const,remainingPercent:100-used,resetAt:START+ends*HOUR});
    // The first group is in its last day, the other one is not.
    target.readings.set('account-one',{observedAt:START,rows:[row('Gemini Models',50,10),row('Claude and GPT models',20,90)]});
    expect(await target.launch('thread-1')).toMatchObject({status:200});
    target.readings.set('account-one',{observedAt:START,rows:[row('Gemini Models',20,10),row('Claude and GPT models',50,90)]});
    expect(await target.launch('thread-2')).toMatchObject({status:409,opensAt:iso(START+66*HOUR)});
  });

  it('replaces the cap, and the cap is back when the rule is removed',async()=>{
    const target=await fixture();
    await target.sessions.setCap('account-one',{early:.1,late:.1});
    target.use('one',30,30);
    expect(await target.launch('thread-1')).toMatchObject({status:409});
    await target.sessions.setWeeklyBudget(rule(fixed(60)));
    expect(await target.launch('thread-1')).toMatchObject({status:200});
    await target.sessions.setWeeklyBudget(rule(null,(await target.summary()).weeklyBudget));
    expect(await target.launch('thread-2')).toMatchObject({status:409});
    expect(await target.summary()).toMatchObject({cap:{early:.1,late:.1},capReached:true});
  });

  it('comes from the common settings only for an account without a rule and a cap of its own',async()=>{
    const target=await fixture({names:['one','two','three']});
    await target.sessions.setCap('account-two',{early:0,late:0});
    await target.sessions.setWeeklyBudget(rule(fixed(90),null,'three'));
    target.common(fixed(40));
    for(const name of ['one','two','three'])target.use(name,10,50);
    expect((await target.account('one')).admission).toMatchObject({state:'reserve-only'});
    expect(await target.summary('one')).toMatchObject({weeklySpending:{inherited:true,ceiling:.4}});
    // The personal reserve stays closed below the common ceiling as well.
    target.use('two',0,1);
    expect((await target.account('two')).admission).toMatchObject({state:'reserve-only',opensAt:null});
    expect((await target.account('three')).admission).toMatchObject({state:'open'});
    target.common(undefined);
    expect((await target.account('one')).admission).toMatchObject({state:'open'});
  });

  it('with a ceiling of zero keeps ordinary chats out before the new week is measured',async()=>{
    const target=await fixture();
    await target.sessions.setWeeklyBudget(rule({mode:'scheduled',ceiling:0,steps:[{hoursBeforeReset:24,ceiling:80}]}));
    target.use('one',10,5,START-1);
    expect(await target.launch('thread-1')).toMatchObject({status:409});
    target.readings.delete('account-one');
    expect(await target.launch('thread-2')).toMatchObject({status:409});
  });
});

describe('personal limits',()=>{
  it.each([['fiveHourKeep',80,10,START+2*HOUR],['weeklyKeep',10,80,START+80*HOUR]] as const)('%s keeps its share for priority threads',async(field,short,week,opensAt)=>{
    const target=await fixture();
    await target.sessions.setPolicy('account-one',{...LIMITS,[field]:25});
    const {revision}=(await target.sessions.priorityReserve('account-one'))!;
    await target.sessions.updatePriorityReserve({accountId:'account-one',expectedRevision:revision,reservedSlots:1,priorityThreadIds:['thread-priority']},'bb-client');
    target.use('one',short,week);
    expect(await target.launch('thread-1')).toMatchObject({status:409,error:'native-quota-reserved',opensAt:iso(opensAt)});
    expect(await target.launch('thread-priority')).toMatchObject({status:200});
    target.use('one',Math.min(short,74),Math.min(week,74));
    expect(await target.launch('thread-2')).toMatchObject({status:200});
    // Switched off, the limits are kept but do not bind.
    target.use('one',short,week);
    await target.sessions.setPolicy('account-one',{...LIMITS,enabled:false,[field]:25});
    expect(await target.launch('thread-3')).toMatchObject({status:200});
  });

  it('does not add the weekly share to a weekly rule',async()=>{
    const target=await fixture();
    await target.sessions.setPolicy('account-one',{...LIMITS,weeklyKeep:50});
    await target.sessions.setWeeklyBudget(rule(fixed(80)));
    target.use('one',10,70);
    expect(await target.launch('thread-1')).toMatchObject({status:200});
  });
});

describe('the personal schedule',()=>{
  const schedule=(start:string,end:string,days=[3],timeZone='UTC')=>({...LIMITS,schedule:{timeZone,intervals:[{days,start,end}]}});
  it('binds new sessions, priority threads as well, and names the time when it opens',async()=>{
    const target=await fixture();
    const running=await target.launch('thread-1');
    // START is a Wednesday, 12:00 UTC. The account works from 15:00.
    await target.sessions.setPolicy('account-one',schedule('15:00','18:00'));
    expect(await target.poll('thread-1',running.leaseId!)).toMatchObject({status:200,state:'active'});
    expect(await target.launch('thread-2')).toMatchObject({status:409,error:'native-account-schedule',opensAt:iso(START+3*HOUR)});
    expect(await target.header('thread-2')).toMatchObject({refused:{reason:'schedule',opensAt:START+3*HOUR}});
    expect((await target.account()).admission).toMatchObject({state:'schedule',opensAt:START+3*HOUR});
    target.at(START+3*HOUR);
    expect(await target.launch('thread-3')).toMatchObject({status:200});
  });

  it('uses its own time zone and intervals that pass midnight',async()=>{
    const target=await fixture();
    // 12:00 UTC is 21:00 in Tokyo. Tuesday's night interval ended there at 06:00.
    await target.sessions.setPolicy('account-one',schedule('22:00','06:00',[2,3],'Asia/Tokyo'));
    expect(await target.launch('thread-1')).toMatchObject({status:409,opensAt:iso(START+HOUR)});
    target.at(START+8*HOUR);
    expect(await target.launch('thread-1')).toMatchObject({status:200});
    target.at(START+9*HOUR);
    expect(await target.launch('thread-2')).toMatchObject({status:409,opensAt:iso(START+6*DAY+HOUR)});
  });

  it('sends a new chat to another account, never one that has begun here',async()=>{
    const target=await fixture({names:['one','two']});
    const begun=await target.launch('thread-1');
    expect(begun.executorId).toBe('executor-one');
    await target.release('thread-1',begun.leaseId!);
    await target.sessions.setPolicy('account-one',schedule('15:00','18:00'));
    expect(await target.launch('thread-2')).toMatchObject({executorId:'executor-two',status:200});
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',status:409,error:'native-account-schedule'});
  });

  it('waits for the later of the schedule and the quota',async()=>{
    const target=await fixture();
    await target.sessions.setPolicy('account-one',schedule('13:00','13:30'));
    target.use('one',100,10);
    // The short window is back at 14:00, but Wednesday's interval is over by then.
    expect(await target.launch('thread-1')).toMatchObject({status:409,opensAt:iso(START+7*DAY+HOUR)});
  });
});

describe('use until exhaustion',()=>{
  it('puts the account first and past its limits, and ends with the quota',async()=>{
    const target=await fixture({names:['one','two']});
    await target.sessions.setRole('account-one','primary');
    await target.sessions.setRole('account-two','reserve');
    await target.sessions.setCap('account-two',{early:0,late:0});
    expect(await target.choice('thread-1')).toBe('executor-one');
    await target.sessions.setDrainOnce('account-two',true);
    expect(await target.launch('thread-2')).toMatchObject({executorId:'executor-two',status:200});
    expect(await target.summary('two')).toMatchObject({drainOnce:true,role:'reserve',cap:{early:0,late:0}});
    await target.sessions.settleDrains();
    expect(await target.summary('two')).toMatchObject({drainOnce:true});
    target.use('two',100);
    await target.sessions.settleDrains();
    expect(await target.summary('two')).toMatchObject({drainOnce:false});
    // The reserve is closed again, exactly as it was before.
    target.use('two',0);
    expect((await target.account('two')).admission).toMatchObject({state:'reserve-only'});
    expect(await target.choice('thread-3')).toBe('executor-one');
  });

  it('opens every project only when the owner says so, and only while it lasts',async()=>{
    const target=await fixture();
    expect(await target.choice('thread-1','project-two')).toBeNull();
    await target.sessions.setDrainOnce('account-one',true);
    expect(await target.choice('thread-1','project-two')).toBeNull();
    await target.sessions.setDrainOnce('account-one',true,true);
    expect(await target.launch('thread-1','project-two')).toMatchObject({status:200});
    await target.sessions.setDrainOnce('account-one',false);
    expect(await target.choice('thread-2','project-two')).toBeNull();
  });
});

describe('a reserve account',()=>{
  it('joins the primary ones only in the hours the owner set for it',async()=>{
    const target=await fixture({names:['one','two']});
    await target.sessions.setRole('account-one','primary');await target.sessions.setPriority('account-one',5);
    await target.sessions.setRole('account-two','reserve');await target.sessions.setPriority('account-two',1);
    target.use('two',10,10,START+20*HOUR);
    expect(await target.choice('thread-1')).toBe('executor-one');
    await target.sessions.setPolicy('account-two',{...LIMITS,reserveDrainHours:12});
    expect(await target.choice('thread-2')).toBe('executor-one');
    expect(await target.summary('two')).toMatchObject({drainHours:12,drainOpensAt:START+8*HOUR});
    target.at(START+8*HOUR);target.use('one',0,10);target.use('two',0,10,START+20*HOUR);
    expect(await target.choice('thread-3')).toBe('executor-two');
  });

  it('that is closed for ordinary chats stays whole when the primary one is used up: the chat waits with the reason and the time',async()=>{
    const target=await fixture({names:['one','two']});
    await target.sessions.setRole('account-one','primary');await target.sessions.setRole('account-two','reserve');
    await target.sessions.setCap('account-two',{early:0,late:0});
    target.use('one',100,20);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',status:409,error:'native-quota-exhausted',opensAt:iso(START+2*HOUR)});
    expect(await target.account('two')).toMatchObject({active:0,queued:0});
    // A common rule or a schedule added later opens nothing.
    target.common(fixed(90));
    await target.sessions.setPolicy('account-two',LIMITS);
    expect(await target.launch('thread-2')).toMatchObject({executorId:'executor-one',status:409});
  });
});

describe('a reserve account without a cap of its own',()=>{
  // 80 of 168 hours are left at START, so the pool cap that grows from 15 % to 98 % allows 58.5 %.
  const allowed=.98-.83*80/168;
  async function pair(){
    const target=await fixture({names:['one','two']});
    await target.sessions.setRole('account-one','primary');
    await target.sessions.setRole('account-two','reserve');
    // Another switch has to send the chats to the reserve.
    await target.sessions.setEnabled('account-one',false);
    return target;
  }
  it('has the growing weekly cap of the pool, and the refusal names the time when it is enough again',async()=>{
    const target=await pair();
    target.use('two',90,58);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',status:200});
    target.use('two',10,59);
    const refused=await target.launch('thread-2'),opens=START+(80-168*(.98-.59)/.83)*HOUR;
    expect(refused).toMatchObject({status:409,error:'native-quota-reserved'});
    expect(Math.abs(Date.parse(refused.opensAt!)-opens)).toBeLessThan(2_000);
    const summary=await target.summary('two');
    expect(summary).toMatchObject({cap:null,capReached:true,status:'ready',eligible:false});
    expect(summary.capLimit).toBeCloseTo(allowed,6);
    expect((await target.account('two')).quotaWindows).toMatchObject({fiveHour:{limit:null},weekly:{limit:summary.capLimit}});
    target.at(opens+2_000);target.use('two',0,59);
    expect(await target.launch('thread-3')).toMatchObject({status:200});
  });

  it('gives way to the cap, the weekly rule and the use until exhaustion that the owner sets',async()=>{
    const target=await pair();
    target.use('two',10,80);
    expect((await target.account('two')).admission).toMatchObject({state:'reserve-only'});
    await target.sessions.setCap('account-two',{early:.9,late:.9});
    expect((await target.account('two')).admission).toMatchObject({state:'open'});
    target.use('two',0,1);
    await target.sessions.setCap('account-two',{early:0,late:0});
    expect((await target.account('two')).admission).toMatchObject({state:'reserve-only',opensAt:null});
    await target.sessions.setCap('account-two',null);
    target.use('two',10,80);
    await target.sessions.setWeeklyBudget(rule(fixed(85),null,'two'));
    expect((await target.account('two')).admission).toMatchObject({state:'open'});
    await target.sessions.setWeeklyBudget(rule(null,(await target.summary('two')).weeklyBudget,'two'));
    target.common(fixed(85));
    expect((await target.account('two')).admission).toMatchObject({state:'open'});
    target.common(undefined);
    await target.sessions.setDrainOnce('account-two',true);
    expect((await target.account('two')).admission).toMatchObject({state:'open'});
  });

  it('is one where the machine that runs the chat has it as a reserve for the project',async()=>{
    const target=await fixture();
    const on=(role:'primary'|'reserve')=>({onlySelected:false,rules:[{projectId:'project-one',role}]});
    await target.sessions.configure(executor('one',{projects:on('primary')}));
    await target.sessions.configure(executor('one',{id:'executor-other',hostId:'host-two',callerIds:['host-two'],projects:on('reserve')}));
    target.use('one',10,80);
    const start=async(hostId:string,threadId:string)=>{
      const caller={hostId,projectId:'project-one',threadId},executorId=await target.sessions.executorFor(caller);
      return {executorId,...await target.send(caller,{action:'acquire',executorId,sessionId:randomUUID()})};
    };
    expect(await start('host-two','thread-1')).toMatchObject({executorId:'executor-other',status:409,error:'native-quota-reserved'});
    expect((await target.sessions.threadAccount({hostId:'host-two',projectId:'project-one',threadId:'thread-1'}))?.view.refused).toMatchObject({reason:'reserve-only'});
    expect(await start('host-one','thread-2')).toMatchObject({executorId:'executor-one',status:200});
    target.use('one',10,50);
    expect(await start('host-two','thread-3')).toMatchObject({executorId:'executor-other',status:200});
  });

  it('lets priority threads use what it keeps',async()=>{
    const target=await pair();
    const {revision}=(await target.sessions.priorityReserve('account-two'))!;
    await target.sessions.updatePriorityReserve({accountId:'account-two',expectedRevision:revision,reservedSlots:1,priorityThreadIds:['thread-priority']},'bb-client');
    target.use('two',10,90);
    expect(await target.launch('thread-priority')).toMatchObject({executorId:'executor-two',status:200});
    expect(await target.launch('thread-1')).toMatchObject({status:409,error:'native-quota-reserved'});
  });

  it('goes on with the chats that have begun on it, unless a limit of the owner stops them',async()=>{
    const target=await pair();
    const first=await target.launch('thread-1');
    target.use('two',10,90);
    expect(await target.poll('thread-1',first.leaseId!)).toMatchObject({status:200,state:'active'});
    await target.release('thread-1',first.leaseId!);
    // Its history is here: no other account could go on with it.
    await target.restart();
    const again=await target.launch('thread-1');
    expect(again).toMatchObject({executorId:'executor-two',status:200,state:'active'});
    expect(await target.launch('thread-2')).toMatchObject({status:409});
    // The list to choose from says the same for each of the two.
    const choice=async(threadId:string)=>(await target.sessions.threadChoices({hostId:'host-one',projectId:'project-one',threadId})).accounts.find(a=>a.accountId==='account-two')?.admission.state;
    expect([await choice('thread-1'),await choice('thread-2')]).toEqual(['open','reserve-only']);
    await target.release('thread-1',again.leaseId!);
    await target.sessions.setCap('account-two',{early:.5,late:.5});
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',status:409,error:'native-quota-reserved'});
  });

  it('is one where the project says so, as for other providers',async()=>{
    const target=await fixture();
    await target.sessions.setAccountProjects('account-one',{onlySelected:false,rules:[{projectId:'project-two',role:'reserve'}]});
    target.use('one',10,80);
    expect(await target.launch('thread-1')).toMatchObject({status:200});
    expect(await target.launch('thread-2','project-two')).toMatchObject({status:409});
    await target.sessions.setRole('account-one','reserve');
    await target.sessions.setAccountProjects('account-one',{onlySelected:false,rules:[{projectId:'project-two',role:'primary'}]});
    expect(await target.launch('thread-3')).toMatchObject({status:409});
    expect(await target.launch('thread-4','project-two')).toMatchObject({status:200});
  });

  it('joins the primary accounts in the hours of the pool settings, or in its own',async()=>{
    const target=await fixture({names:['one','two']});
    await target.sessions.setRole('account-one','primary');await target.sessions.setPriority('account-one',5);
    await target.sessions.setRole('account-two','reserve');await target.sessions.setPriority('account-two',1);
    target.common(undefined,24);
    const joins=START+(80-24)*HOUR,measure=()=>{target.use('one',0,10);target.use('two',0,10);};
    expect(await target.summary('two')).toMatchObject({drainHours:24,drainOpensAt:joins,eligible:false});
    // The reserve is next only while no primary account can work.
    target.use('one',100);
    expect(await target.summary('two')).toMatchObject({eligible:true});
    target.at(joins-1);measure();
    expect(await target.choice('thread-1')).toBe('executor-one');
    target.at(joins);measure();
    expect(await target.choice('thread-2')).toBe('executor-two');
    expect([(await target.summary('one')).eligible,(await target.summary('two')).eligible]).toEqual([true,true]);
    await target.sessions.setPolicy('account-two',{...LIMITS,reserveDrainHours:12});
    expect(await target.choice('thread-3')).toBe('executor-one');
    await target.sessions.setPolicy('account-two',LIMITS);
    // A personal reserve that the owner closed stays closed in these hours as well.
    await target.sessions.setCap('account-two',{early:0,late:0});
    expect(await target.choice('thread-4')).toBe('executor-one');
  });
});

describe('changes by the owner',()=>{
  it('reach the next start and stop nothing that runs',async()=>{
    const target=await fixture({names:['one','two']});
    const running=await target.launch('thread-1');
    await target.sessions.setAccountProjects('account-one',{onlySelected:true,rules:[{projectId:'project-two',role:'inherit'}]});
    await target.sessions.setAutopilotAllowed('account-one',false,true);
    await target.sessions.setEnabled('account-one',false);
    expect(await target.poll('thread-1',running.leaseId!)).toMatchObject({status:200,state:'active'});
    expect(await target.launch('thread-2')).toMatchObject({executorId:'executor-two',status:200});
    expect(await target.release('thread-1',running.leaseId!)).toMatchObject({status:200});
    // The begun chat belongs to its account: it is refused there, not moved.
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',status:403});
    expect(await target.summary()).toMatchObject({enabled:false,status:'disabled',autopilotAllowed:false,projects:{onlySelected:true}});
  });

  it('leave a machine alone that is switched off on its own',async()=>{
    const target=await fixture();
    await target.sessions.configure(executor('one',{id:'executor-spare',hostId:'host-two',callerIds:['host-two'],enabled:false}));
    await target.sessions.setEnabled('account-one',true);
    expect((await target.account()).executors.map(({enabled})=>enabled)).toEqual([true,false]);
  });

  it('are refused for a stale form and for an unknown account',async()=>{
    const target=await fixture();
    await expect(target.sessions.setAutopilotAllowed('account-one',false,false)).rejects.toThrow('native-selection-changed');
    await expect(target.sessions.setAccountProjects('account-one',{onlySelected:false,rules:[]},{onlySelected:true,rules:[]})).rejects.toThrow('native-projects-changed');
    await expect(target.sessions.setEmail('account-one','owner@example.com','other@example.com')).rejects.toThrow('native-selection-changed');
    expect(await target.sessions.setRole('account-none','reserve')).toBeNull();
    await expect(target.sessions.reorder(['account-one','account-none'])).rejects.toThrow('Include every account');
  });

  it('are kept over a restart, and leave with the account',async()=>{
    const target=await fixture({names:['one','two']});
    const policy={...LIMITS,fiveHourKeep:20,schedule:{timeZone:'UTC',intervals:[{days:[1,3],start:'09:00',end:'18:00'}]}};
    await target.sessions.setPolicy('account-one',policy);
    await target.sessions.setWeeklyBudget(rule(fixed(70)));
    await target.sessions.setEmail('account-one','owner@example.com');
    await target.sessions.setDrainOnce('account-one',true,true);
    await target.sessions.reorder(['account-two','account-one']);
    const before=await target.summary();
    expect(before).toMatchObject({policy,email:'owner@example.com',drainOnce:true,drainAllProjects:true,priority:2});
    await target.restart();
    expect(await target.summary()).toEqual(before);
    await target.sessions.setEnabled('account-one',false);
    await target.sessions.removeAccount('account-one');
    expect(target.kv.data.get(SETTINGS)).toEqual({accounts:{}});
  });

  it('show when and where the account was last used',async()=>{
    const target=await fixture();
    expect(await target.summary()).toMatchObject({lastUsedAt:null,successfulRequests:null,unavailable:['requests','modelRules','browser','proxy']});
    const {leaseId}=await target.launch('thread-1');
    target.at(START+20_000);
    await target.poll('thread-1',leaseId!);
    expect(await target.summary()).toMatchObject({lastUsedAt:START,lastUsedHostId:'host-one',inFlight:1});
    await target.release('thread-1',leaseId!);
    expect(await target.summary()).toMatchObject({lastUsedAt:START+20_000,inFlight:0});
    await target.restart();
    expect(await target.summary()).toMatchObject({lastUsedAt:START+20_000});
  });

  it('that cannot be read are reported and do not stop the pool',async()=>{
    const target=await fixture();
    target.kv.data.set(SETTINGS,{accounts:{'account-one':{later:1}}});
    let reported=0;
    const next=new NativeSessions(target.kv,()=>START);
    next.onSettingsUnreadable=()=>{reported++;};
    await next.initialize();
    expect(reported).toBe(1);
    expect(await next.executorFor(thread('thread-1'))).toBe('executor-one');
  });
});

describe('the state of 0.4.167',()=>{
  const NAMES=['one','two','three','four'];
  const released=()=>fixture({names:NAMES,kv:keyed(structuredClone(RELEASED_STATE)),configure:false});
  const old=(target:Awaited<ReturnType<typeof released>>)=>Object.fromEntries(Object.keys(RELEASED_STATE).map(key=>[key,target.kv.data.get(key)]));

  it('is read as it is: the same limits, roles, projects, places and choice',async()=>{
    const target=await released();
    expect(old(target)).toEqual(RELEASED_STATE);
    expect(await target.account('one')).toMatchObject({cap:{early:.4,late:.8},role:'primary',priority:2,label:'Fixture one',admission:{state:'open'}});
    expect(await target.account('two')).toMatchObject({cap:null,priority:1,maxConcurrentSessions:24,executors:[{enabled:true,autopilotAllowed:false}],admission:{state:'open'}});
    expect(await target.account('three')).toMatchObject({cap:{early:0,late:0},role:'reserve',priority:3,admission:{state:'reserve-only',opensAt:null}});
    expect(await target.sessions.priorityReserve('account-two')).toMatchObject({reservedSlots:2,priorityThreadIds:['thread-priority']});
    // The answers 0.4.167 itself gave for this state.
    expect(await target.choice('thread-begun')).toBe('executor-one');
    expect(await target.choice('thread-new')).toBe('executor-one');
    expect(await target.choice('thread-other','project-two')).toBe('executor-one');
    for(const name of NAMES)expect(await target.summary(name)).toMatchObject({drainOnce:false});
  });

  it('keeps its reserve accounts as stored: the pool cap is applied to them, never written',async()=>{
    const target=await released();
    expect(await target.account('four')).toMatchObject({role:'reserve',priority:4,cap:null,admission:{state:'open'}});
    target.use('four',10,70);
    expect(await target.account('four')).toMatchObject({cap:null,admission:{state:'reserve-only'}});
    expect(await target.summary('four')).toMatchObject({cap:null,capReached:true});
    await target.restart();
    expect(old(target)).toEqual(RELEASED_STATE);
  });

  it('is not touched by the new settings, so that release can take over again',async()=>{
    const target=await released();
    for(const name of NAMES){
      const accountId=`account-${name}`;
      await target.sessions.setPolicy(accountId,{...LIMITS,fiveHourKeep:20,reserveDrainHours:12,schedule:{timeZone:'UTC',intervals:[{days:[3],start:'10:00',end:'18:00'}]}});
      await target.sessions.setWeeklyBudget(rule(fixed(70),null,name));
      await target.sessions.setEmail(accountId,`${name}@example.com`);
      await target.sessions.setDrainOnce(accountId,true,true);
    }
    expect(old(target)).toEqual(RELEASED_STATE);
    expect([...target.kv.data.keys()].filter(key=>!(key in RELEASED_STATE))).toEqual([SETTINGS]);
  });
});
