import {expect,it,vi} from 'vitest';
const execution=vi.hoisted(()=>({error:null as unknown,stdout:''}));
vi.mock('node:child_process',()=>({execFile:(_file:unknown,_args:unknown,_options:unknown,callback:(error:unknown,stdout:string)=>void)=>callback(execution.error,execution.stdout)}));
import {automationCommand} from './automation-host.js';
import {hostContract} from './contract.js';

const input={action:'resume',executable:'/controller/oxi-auto',instanceId:'test'};
const refusal=(fields:object)=>JSON.stringify({schema:'oxi-auto/protection-error/1',...fields});

it.each([
  ['Restore snapshot changed or unavailable; refresh and review again','snapshot_changed'],
  ['Live restore snapshot changed; refresh and review again','snapshot_changed'],
  ['Restore snapshot changed or a new hold is active','snapshot_changed'],
  ['VPN Guard hold is still active','hold_active'],
  ['Another automation hold or legacy lock is active','hold_active'],
  ['Protection hold: manual, vpn-guard:other-server','hold_active'],
  ['Recovery incomplete; services remain locked','recovery_incomplete'],
  ['Background service restoration incomplete; inspect status before retry','recovery_incomplete'],
  ['Controller targets a different BB server','identity_unconfirmed'],
  ['BB server identity not confirmed (transient after one retry)','identity_unconfirmed'],
  ['Server-bound recovery requires an explicit BB_SERVER_URL','identity_unconfirmed'],
  ['Hold journal is busy','busy'],
  ['другой oxi-auto start/kill-all ещё работает (ждали 5 с)','busy'],
  ['Protection operation lock is unavailable','busy'],
  ['Preflight blocked (VPN down)','preflight_blocked'],
  ['Hold journal is malformed','journal_invalid'],
  ['Invalid recovery journal','journal_invalid'],
  ['PRIVATE_SCHEDULE: Recovery incomplete','other'],
])('reports the refusal "%s" only as the code %s',async(error,code)=>{
  execution.error={code:1,killed:false};execution.stdout=refusal({error});
  const reply=await automationCommand(input);
  expect(reply).toEqual({schema:'bb-vpn-guard/automation-refusal/1',code});
  // The reply is what crosses the machine boundary, so the contract must accept it unchanged.
  expect(hostContract.automation.output.parse(reply)).toEqual(reply);
});

it.each([
  ['a clean exit',null,{error:'Hold journal is busy'},'response=refusal'],
  ['another exit code',{code:2},{error:'Hold journal is busy'},'response=refusal, exit=2'],
  ['a killed command',{code:1,killed:true},{error:'Hold journal is busy'},'response=refusal, exit=1'],
  ['a signal',{code:1,signal:'SIGKILL'},{error:'Hold journal is busy'},'response=refusal, exit=1, signal=SIGKILL'],
  ['an unknown field',{code:1},{error:'Hold journal is busy',path:'PRIVATE_PATH'},'response=invalid_schema, exit=1'],
  ['an empty reason',{code:1},{error:''},'response=invalid_schema, exit=1'],
  ['an oversized reason',{code:1},{error:'PRIVATE'.repeat(200)},'response=invalid_schema, exit=1'],
  ['an unknown protocol version',{code:1},{schema:'oxi-auto/protection-error/2',error:'Hold journal is busy'},'response=invalid_schema, exit=1'],
])('does not take %s for a refusal',async(_case,error,fields,details)=>{
  execution.error=error;execution.stdout=refusal(fields);
  const failure=await automationCommand(input).catch((reason:Error)=>reason) as Error;
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toBe(`${error?'Automation controller unavailable.':'Invalid automation controller response.'} (action=resume, ${details})`);
});
