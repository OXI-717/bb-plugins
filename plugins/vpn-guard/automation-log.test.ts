import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {AUTOMATION_FAILURE_CONFIRM_MS} from './automation-contract.js';
import {guardWithController,guardWithDirectScheduler} from './automation-test-host.js';

type Guard=Awaited<ReturnType<typeof guardWithController>>;
let s:Guard;
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});});
afterEach(async()=>{await s.dispose();vi.useRealTimers();});

const lines=()=>s.log().filter(line=>/controller_|coordination failed/.test(line));
const outage=(code='rpc_error',message='Synthetic outage')=>s.answer(()=>{throw Object.assign(new Error(message),{code});});
const lost=()=>outage('host_unavailable','Host is not connected');
const recover=()=>s.answer((_call,reply)=>reply());
/** Runs `times` attempts at the pace that Guard announces and returns the pauses between them. */
async function attempts(times:number) {
  const pauses:number[]=[];
  for(let index=0;index<times;index++) {
    const before=s.calls.length;
    await s.cycle();
    const {retryAt}=await s.settle();
    expect(s.calls.length).toBeGreaterThan(before);
    pauses.push(retryAt===null?5_000:retryAt-Date.now());
    s.advance(pauses.at(-1)!);
  }
  return pauses;
}
async function connected() {
  s=await guardWithController();await s.connect();await s.settle();
  s.advance(5_000);
}
/** A controller on a machine of its own, away from the direct scheduler. */
async function remote() {
  s=await guardWithDirectScheduler();s.advance(5_000);
}
const OFFLINE='VPN Guard controller_unavailable stage=host_rpc action=status category=host_offline';
const LOST='VPN Guard controller_unavailable stage=host_rpc action=status category=host_unavailable';
const BROKEN='VPN Guard controller_unavailable stage=host_rpc action=status category=rpc_error';
const CONFIRMED='VPN Guard controller_unavailable stage=confirmed action=status category=rpc_error';
const AGAIN='VPN Guard controller_available again';
const RETRY='VPN Guard automation coordination failed; retry scheduled';

it('writes one line for a machine that stays off, one for its return, and counts anew',async()=>{
  await remote();lost();s.offline.add('controller');
  await attempts(12);
  expect(lines()).toEqual([OFFLINE]);
  // The shown error and the journal are the same as before.
  const during=await s.status();
  expect(during.automations.error).toBe('Error: Automation controller unavailable.');
  expect(during.events.filter(event=>event.kind==='automation_failed')).toHaveLength(1);
  s.offline.clear();recover();await attempts(3);
  expect(lines()).toEqual([OFFLINE,AGAIN]);
  lost();s.offline.add('controller');await attempts(3);
  expect(lines()).toEqual([OFFLINE,AGAIN,OFFLINE]);
});

it('confirms a failure of the controller itself once, when it outlives a blip',async()=>{
  await connected();outage();
  await attempts(7);
  expect(lines()).toEqual([BROKEN]);
  await attempts(6);
  expect(lines()).toEqual([BROKEN,CONFIRMED]);
  recover();await attempts(2);
  expect(lines()).toEqual([BROKEN,CONFIRMED,AGAIN]);
});

it('does not confirm a blip',async()=>{
  await connected();outage();await attempts(3);
  recover();s.advance(AUTOMATION_FAILURE_CONFIRM_MS);await attempts(2);
  expect(lines()).toEqual([BROKEN,AGAIN]);
});

it('never calls a broken controller or an unread catalog a machine that is off',async()=>{
  // The catalog lists the machine as off, but the call reached it and the program failed.
  await remote();outage();s.offline.add('controller');await attempts(1);
  // The call was lost while the catalog lists the machine as connected.
  s.offline.clear();lost();await attempts(1);
  expect(lines()).toEqual([BROKEN,LOST]);
});

it('does not take a failed catalog read for a machine that is off',async()=>{
  await remote();lost();s.offline.add('controller');s.catalog.readable=false;
  await attempts(1);
  expect((await s.status()).hosts.find(host=>host.id==='controller')).toMatchObject({available:false});
  expect(lines()).toEqual([LOST]);
});

it('writes a new line when the category, the action or the controller changes',async()=>{
  await connected();outage();await attempts(2);
  outage('command_timeout');await attempts(2);
  const timeout='VPN Guard controller_unavailable stage=host_rpc action=status category=timeout';
  expect(lines()).toEqual([BROKEN,timeout]);
  await s.rpc('setManualBlock',{blocked:true});await s.settle();
  const hold='VPN Guard controller_unavailable stage=host_rpc action=hold category=timeout';
  s.advance(5_000);await attempts(2);
  expect(lines()).toEqual([BROKEN,timeout,hold]);
  await s.rpc('setManualBlock',{blocked:false});await s.settle();
  expect(lines().at(-1)).toBe('VPN Guard controller_unavailable stage=host_rpc action=release category=timeout');
});

it('names the same failure of another executable or machine again',async()=>{
  s=await guardWithController({hosts:['host-a','host-b']});outage();
  await s.connect();await s.settle();
  await s.rpc('setAutomationCoordination',{enabled:true,executable:'/other/oxi-auto'});await s.settle();
  expect(lines()).toEqual([BROKEN,BROKEN]);
  await s.rpc('setAutomationHost',{hostId:'host-b'});await s.settle();
  s.advance(5_000);await attempts(2);
  expect(lines()).toEqual([BROKEN,BROKEN,BROKEN]);
});

it('names every refusal once and confirms one that stays',async()=>{
  await connected();
  let code='busy';
  s.answer(()=>({schema:'bb-vpn-guard/automation-refusal/1',code}));
  await attempts(3);
  const refused=(value:string)=>[`VPN Guard controller_refused action=status code=${value}`,RETRY];
  expect(lines()).toEqual(refused('busy'));
  code='journal_invalid';await attempts(12);
  expect(lines()).toEqual([...refused('busy'),...refused('journal_invalid'),
    'VPN Guard controller_unavailable stage=confirmed action=status category=refused.journal_invalid']);
});

it('names a hold that the controller reports as incomplete once',async()=>{
  await connected();
  s.answer((_call,reply)=>({...reply() as object,errors:['Synthetic']}));
  await s.rpc('setManualBlock',{blocked:true});await s.settle();
  s.advance(5_000);await attempts(3);
  expect(lines()).toEqual([RETRY]);
  await attempts(5);
  expect(lines()).toEqual([RETRY,'VPN Guard controller_unavailable stage=confirmed action=coordinate category=incomplete']);
});

it('closes the failure when the controller is disconnected',async()=>{
  await connected();outage();await attempts(1);
  await s.rpc('setAutomationCoordination',{enabled:false,executable:null});await s.cycle();
  expect(lines()).toEqual([BROKEN,'VPN Guard controller_disconnected']);
});

it('closes after a restart the failure that was logged before it',async()=>{
  const configuration={mode:'observe',manualBlock:false,manualBlockHostIds:[],directHostIds:[],hostIds:['host-a'],
    suspendNativePluginsGlobally:false,coordinateAutomations:true,automationControllerPath:'/controller/oxi-auto',automationHostId:null};
  await connected();outage();await attempts(1);
  const mark=await s.fake.bb.storage.kv.get('automation-failure-logged-v1');
  await s.dispose();
  s=await guardWithController({stored:{'configuration-v2':configuration,'automation-failure-logged-v1':mark}});
  await s.cycle();await s.settle();s.advance(5_000);await attempts(2);
  expect(lines()).toEqual([AGAIN]);
  expect(await s.fake.bb.storage.kv.get('automation-failure-logged-v1')).toBe(false);
});

it('writes nothing after a restart without a failure',async()=>{
  await connected();await attempts(2);
  expect(lines()).toEqual([]);
});
