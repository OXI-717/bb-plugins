import {afterEach,describe,expect,it} from 'vitest';
import type {Account,AccountSummary} from './contracts.js';
import type {NativeAccounts} from './native-accounts.js';
import {EXECUTOR,SECOND_EXECUTOR,startNativeOwnerPool} from './native-owner-test-fixture.js';

// Synthetic identities only: the calls and commands of every other provider, given an Antigravity account.
const cleanups:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0).reverse())await cleanup();});
const ID=EXECUTOR.accountId,OTHER='subscription-two';
async function pool(...options:Parameters<typeof startNativeOwnerPool>){
  const target=await startNativeOwnerPool(...options);
  cleanups.push(target.dispose);
  const summary=async(id=ID)=>(await target.client('native.accounts',null) as NativeAccounts).accounts.find(account=>account.accountId===id)!.summary!;
  const cli=async(...args:string[])=>{
    const {exitCode,stdout='',stderr=''}=await target.runCli(args);
    return {exitCode,text:stdout+stderr};
  };
  return {...target,summary,cli};
}
const POLICY={enabled:true,fiveHourKeep:20,weeklyKeep:null,reserveDrainHours:12,schedule:{timeZone:'UTC',intervals:[{days:[1,2],start:'09:00',end:'18:00'}]}};
const RULE={mode:'scheduled' as const,ceiling:40,steps:[{hoursBeforeReset:24,ceiling:90}]};

describe('the common account calls',()=>{
  it.each<[string,object,Partial<AccountSummary>]>([
    ['account.setPolicy',{policy:POLICY},{policy:POLICY}],
    ['account.setWeeklyBudget',{expected:null,change:{kind:'rule',rule:RULE}},{weeklyBudget:{rule:RULE,override:null}}],
    ['account.setCap',{cap:{early:.4,late:.8}},{cap:{early:.4,late:.8}}],
    ['account.setRole',{role:'reserve'},{role:'reserve'}],
    ['account.setPriority',{priority:7},{priority:7}],
    ['account.setProjects',{projects:{onlySelected:true,rules:[{projectId:'project-two',role:'reserve'}]}},{projects:{onlySelected:true,rules:[{projectId:'project-two',role:'reserve'}]}}],
    ['account.setAutopilotAllowed',{allowed:true,expectedAllowed:false},{autopilotAllowed:true}],
    ['account.setDrainOnce',{enabled:true,allProjects:true},{drainOnce:true,drainAllProjects:true}],
    ['account.setEmail',{email:'owner@example.com'},{email:'owner@example.com'}],
  ])('%s is stored for this account alone and shown',async(method,change,shown)=>{
    const target=await pool(),other=await target.summary(OTHER);
    expect(await target.client(method,{accountId:ID,...change})).toMatchObject({account:{id:ID,provider:'agy',...shown}});
    expect(await target.summary()).toMatchObject(shown);
    expect(await target.summary(OTHER)).toEqual(other);
    expect(await target.client(method,{accountId:'subscription-none',...change})).toEqual({account:null});
  });

  it('switch the account, order the accounts and measure the quota',async()=>{
    const target=await pool();
    expect(await target.client('account.disable',{id:ID})).toMatchObject({account:{enabled:false}});
    expect((await target.summary()).status).toBe('disabled');
    expect(await target.client('account.enable',{id:ID})).toMatchObject({account:{enabled:true}});
    await target.client('account.reorder',{provider:'agy',accountIds:[OTHER,ID]});
    expect([(await target.summary()).priority,(await target.summary(OTHER)).priority]).toEqual([2,1]);
    expect(await target.client('account.refreshUsage',{accountId:ID})).toMatchObject({account:{id:ID,provider:'agy'}});
  });

  it('say plainly that model rules are not available',async()=>{
    const target=await pool();
    expect((await target.summary()).unavailable).toContain('modelRules');
    await expect(target.client('account.setModelRules',{accountId:ID,modelRules:[]})).rejects.toThrow(/модел/i);
  });

  it('keep the common weekly rule of these accounts apart from the record 0.4.166 reads',async()=>{
    const target=await pool(),{kv}=target.host.bb.storage;
    const set=(provider:string,rule:object|null,expected:object|null=null)=>target.client('config.set',{weeklyRuleChange:{provider,expected,rule}});
    await set('codex',{mode:'fixed',ceiling:60});
    const before=await kv.get('weekly-rules:v1');
    expect(before).toEqual({codex:{mode:'fixed',ceiling:60}});
    await set('agy',{mode:'fixed',ceiling:70});
    expect(await kv.get('weekly-rules:v1')).toEqual(before);
    expect(JSON.stringify(await kv.get('config'))).not.toContain('agy":{"mode');
    expect(await target.client('config.get',null)).toMatchObject({weeklyRules:{codex:{ceiling:60},agy:{ceiling:70}}});
    expect((await target.summary()).weeklySpending).toMatchObject({inherited:true,ceiling:.7});
    await set('agy',null,{mode:'fixed',ceiling:70});
    expect(await target.client('config.get',null)).toMatchObject({weeklyRules:{codex:{ceiling:60}}});
    expect((await target.summary()).weeklySpending).not.toMatchObject({inherited:true});
  });

  it('choose the exit and the proxy, and hide the address of the proxy',async()=>{
    const target=await pool();
    expect((await target.summary()).unavailable).not.toContain('proxy');
    expect((await target.summary(OTHER)).unavailable).toContain('proxy');
    await target.client('egress.proxy',{accountId:ID,url:'http://user:synthetic-password@127.0.0.1:19081'});
    const {bindings,profiles}=await target.client('egress.status',null) as {bindings:Record<string,{id:string;version:number}>;profiles:{id:string}[]};
    expect(profiles.map(({id})=>id)).toContain(bindings[ID]!.id);
    expect(await target.client('native.egress',{accountId:ID})).toMatchObject({ref:bindings[ID]});
    expect(JSON.stringify([await target.client('egress.status',null),target.logs()])).not.toContain('synthetic-password');
    // Two exits must not meet in one session, so a running one keeps its own.
    const running=await target.admit();
    expect(running.state).toBe('active');
    await expect(target.client('egress.bind',{accountId:ID,ref:null})).rejects.toThrow('native-egress-account-busy');
    await expect(target.client('egress.proxy',{accountId:OTHER,url:'http://127.0.0.1:19082'})).rejects.toThrow('native-egress-unsupported-host');
  });
});

describe('the common commands',()=>{
  it('change an Antigravity account and list it with the others',async()=>{
    const target=await pool();
    for(const args of [['role',ID,'reserve'],['priority',ID,'7'],['cap',ID,'0.4','0.8'],['refresh',ID],['disable',ID],['enable',ID],
      ['projects',ID,JSON.stringify({onlySelected:true,rules:[{projectId:'project-two',role:'inherit'}]})]])
      expect(await target.cli('account',...args),args.join(' ')).toMatchObject({exitCode:0});
    expect(await target.summary()).toMatchObject({role:'reserve',priority:7,cap:{early:.4,late:.8},enabled:true,projects:{onlySelected:true}});
    for(const command of [['account','list'],['status']]){
      const line=(await target.cli(...command)).text.split('\n').find(text=>text.startsWith(ID+'\t'));
      expect(line?.split('\t').slice(1,9)).toEqual(['Example Google','-','agy','oauth','true','7','reserve','40%->80%']);
      const listed=JSON.parse((await target.cli(...command,'--json')).text) as {accounts:AccountSummary[]};
      expect(listed.accounts.map(({id})=>id)).toEqual([ID,OTHER]);
    }
    expect(await target.cli('account','reorder','agy',OTHER,ID)).toMatchObject({exitCode:0});
    expect(await target.summary()).toMatchObject({priority:2});
    expect(await target.cli('account','model-rules',ID)).toMatchObject({exitCode:1,text:expect.stringMatching(/модел/i)});
    expect(await target.cli('browser','open',ID)).toMatchObject({exitCode:1,text:expect.stringContaining('официальный клиент')});
    expect((await target.cli('account','role','subscription-none','reserve')).exitCode).toBe(1);
  });

  it('show the quota of each group of models',async()=>{
    const at=Date.now(),HOUR=3_600_000,row=(window:string,remainingPercent:number,hours:number)=>({group:'Gemini Models',window,remainingPercent,resetAt:at+hours*HOUR});
    const target=await pool([],{state:{managed:true,executors:[EXECUTOR,SECOND_EXECUTOR],leases:[],events:[]},quota:{version:1,failures:[],alerts:[],reports:[{schema:'oxi/native-account-quota/1',executorId:EXECUTOR.id,accountId:ID,hostId:EXECUTOR.hostId,
      observedAt:at,rows:[row('fiveHour',0,2),row('weekly',36,50)]}]}});
    const reset=new Date(at+2*HOUR).toISOString(),week=new Date(at+50*HOUR).toISOString();
    for(const command of [['account','list'],['status']]){
      const lines=(await target.cli(...command)).text.split('\n').map(line=>line.split('\t')),head=lines.find(([first])=>first==='ID')!;
      const cell=(id:string,name:string)=>lines.find(([first])=>first===id)![head.indexOf(name)];
      expect(cell(ID,'Gemini Models')).toBe(`5h=100% ${reset}; 7d=64% ${week}; exhausted until ${reset}`);
      expect(cell(ID,'Claude and GPT models')).toBe('5h=0% not started; 7d=0% not started');
      expect(cell(OTHER,'Gemini Models')).toBe('-');
      const listed=JSON.parse((await target.cli(...command,'--json')).text) as {accounts:Array<{id:string;modelGroups?:object[]}>};
      expect(listed.accounts.find(({id})=>id===ID)!.modelGroups).toMatchObject([
        {group:'gemini',state:'exhausted',opensAt:at+2*HOUR,fiveHour:{utilization:1},weekly:{utilization:.64}},
        {group:'claude',state:'open',opensAt:null,fiveHour:{utilization:0,resetAt:null},weekly:{utilization:0,resetAt:null}}]);
    }
  });

  it('add an account without its sign-in, behind the others, and remove it',async()=>{
    const target=await pool();
    await target.client('account.setPriority',{accountId:ID,priority:7});
    const add=()=>target.cli('account','add','--provider','agy','--draft','--email','new@example.com');
    const added=await add(),id=/\((native-account-[a-f0-9]+)\)/.exec(added.text)![1]!;
    expect(added.exitCode).toBe(0);
    expect(await target.summary(id)).toMatchObject({label:'new@example.com',email:'new@example.com',enabled:false,priority:100});
    expect(await target.summary()).toMatchObject({priority:7});
    expect(await add()).toMatchObject({exitCode:1});
    expect(await target.cli('account','add','--provider','agy','--import')).toMatchObject({exitCode:1,text:expect.stringContaining('--draft')});
    expect(await target.cli('account','remove',id)).toMatchObject({exitCode:0});
    expect((await target.cli('account','list')).text).not.toContain(id);
  });

  it('answer the call that adds such an account, not only store it',async()=>{
    const target=await pool();
    await target.client('account.setPriority',{accountId:ID,priority:7});
    const added=await target.client('account.add',{provider:'agy',source:{kind:'draft',email:'new@example.com'},label:null,priority:50}) as Account;
    expect(added).toMatchObject({provider:'agy',email:'new@example.com',enabled:false,priority:50});
    expect(await target.summary(added.id)).toMatchObject({priority:50});
  });

  it('clear the address of an account that is named after it',async()=>{
    const target=await pool(),email='new@example.com';
    const {id}=await target.client('account.add',{provider:'agy',source:{kind:'draft',email},label:null,priority:50}) as Account;
    expect(await target.client('account.setEmail',{accountId:id,email:null,expectedEmail:email})).toMatchObject({account:{label:email,email:null}});
    expect(await target.summary(id)).toMatchObject({label:email,email:null});
    expect(await target.host.bb.storage.kv.get('native-agy-settings-v1')).toMatchObject({accounts:{[id]:{email:null}}});
    expect(await target.client('account.setEmail',{accountId:id,email:'other@example.com',expectedEmail:null})).toMatchObject({account:{email:'other@example.com'}});
  });

  it('write down who switched the account or its automation, once for each change',async()=>{
    const target=await pool();
    const trail=async()=>(JSON.parse((await target.runCli(['native','status','--json'])).stdout!) as {managementAudit?:object[]}).managementAudit??[];
    const before=(await trail()).length;
    await target.client('account.disable',{id:ID});
    await target.client('account.disable',{id:ID});
    expect((await target.runCli(['account','enable',ID],{threadId:'thr_cli'})).exitCode).toBe(0);
    await target.client('account.setAutopilotAllowed',{accountId:ID,allowed:true,expectedAllowed:false});
    const about={accountId:ID,executorId:EXECUTOR.id,hostId:EXECUTOR.hostId,at:expect.any(Number)};
    expect((await trail()).slice(before)).toEqual([
      {...about,action:'executor-enabled-update',origin:'bb-client',enabled:{from:true,to:false}},
      {...about,action:'executor-enabled-update',origin:'operator-cli',threadId:'thr_cli',enabled:{from:false,to:true}},
      {...about,action:'executor-autopilot-update',origin:'bb-client',allowed:{from:false,to:true}},
    ]);
  });

  it('refuse a priority the saved registry cannot hold, so the next start still reads it',async()=>{
    const target=await pool(),{kv}=target.host.bb.storage,range=/-10000 до 10000/;
    await target.client('account.setPriority',{accountId:ID,priority:-10000});
    const saved=await kv.get('native-agy-sessions-v1');
    for(const priority of [10001,-10001]){
      await expect(target.client('account.setPriority',{accountId:ID,priority})).rejects.toThrow(range);
      expect(await target.cli('account','priority',ID,String(priority))).toMatchObject({exitCode:1,text:expect.stringMatching(range)});
      await expect(target.client('account.add',{provider:'agy',source:{kind:'draft',email:'new@example.com'},label:null,priority})).rejects.toThrow(range);
    }
    expect(await target.client('account.setPriority',{accountId:OTHER,priority:10000})).toMatchObject({account:{priority:10000}});
    const state=await kv.get('native-agy-sessions-v1');
    expect(state).toMatchObject({accountRouting:{[ID]:{priority:-10000},[OTHER]:{priority:10000}}});
    expect((state as {executors:unknown[]}).executors).toEqual((saved as {executors:unknown[]}).executors);
    const next=await pool([],{state});
    expect([(await next.summary()).priority,(await next.summary(OTHER)).priority]).toEqual([-10000,10000]);
  });

  it('bind and unbind the exit',async()=>{
    const target=await pool();
    const profile={id:'fixture-exit',version:1,label:'Fixture',node:'node-one',hostIds:['host-one'],transport:'ssh-connect',endpoint:'http://127.0.0.1:19081',
      dns:'remote',ipv4:true,ipv6:false,failure:'closed',expectedExit:['192.0.2.1'],assurance:'proxy-enforced'};
    expect(await target.cli('egress','configure',JSON.stringify(profile))).toMatchObject({exitCode:0});
    expect(await target.cli('egress','bind',ID,'fixture-exit','1')).toMatchObject({exitCode:0});
    expect(await target.client('native.egress',{accountId:ID})).toMatchObject({ref:{id:'fixture-exit',version:1}});
    expect(await target.cli('egress','unbind',ID)).toMatchObject({exitCode:0});
    expect(await target.client('native.egress',{accountId:ID})).toMatchObject({ref:null});
  });
});
