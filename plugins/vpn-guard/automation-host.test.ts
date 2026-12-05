import {expect,it,vi} from 'vitest';
const execution=vi.hoisted(()=>({error:null as unknown,stdout:'',args:[] as string[]}));
vi.mock('node:child_process',()=>({execFile:(_file:unknown,args:string[],_options:unknown,callback:(error:unknown,stdout:string)=>void)=>{execution.args=args;callback(execution.error,execution.stdout);}}));
import {automationCommand} from './automation-host.js';
const status={schema:'oxi-auto/protection-status/1',blocked:true,holds:[],recoveryPending:true,pausedCount:1,activeRuns:[],errors:[],legacyBlocked:false};
const input={action:'release',executable:'/controller/oxi-auto',instanceId:'test'};
it('rejects killed or failed processes even after schema-valid output',async()=>{
 execution.stdout=JSON.stringify(status);
 for(const error of [{code:1},{code:2},{code:'ETIMEDOUT',killed:true}]){
  execution.error=error;await expect(automationCommand(input)).rejects.toThrow();
 }
});
it('retains explicit partial-action reports from controller exit 1',async()=>{
 execution.error={code:1,killed:false};execution.stdout=JSON.stringify({...status,errors:['Pause incomplete']});
 expect(await automationCommand(input)).toMatchObject({errors:['Pause incomplete']});
 execution.error={code:'ETIMEDOUT',killed:true};
 await expect(automationCommand(input)).rejects.toThrow();
});
it('limits automatic resume to schedules without service restarts',async()=>{
 execution.error=null;execution.stdout=JSON.stringify({...status,blocked:false,recoveryPending:false,pausedCount:0});
 await automationCommand({...input,action:'resume',reviewed:true,restoreRevision:'a'.repeat(64),schedulesOnly:true});
 expect(execution.args).toContain('--schedules-only');
 expect(execution.args).toContain('--expected-revision');
 await automationCommand({...input,action:'resume'});
 expect(execution.args).not.toContain('--schedules-only');
});

it.each([
 { code: 7, signal: undefined, stdout: JSON.stringify(status), details: 'response=valid, exit=7' },
 { code: undefined, signal: 'SIGTERM', stdout: 'PRIVATE_STDOUT', details: 'response=invalid_json, signal=SIGTERM' },
 { code: 'ENOENT', signal: undefined, stdout: '', details: 'response=empty, exec=ENOENT' },
 { code: 'PRIVATE_CODE', signal: 'PRIVATE_SIGNAL', stdout: 'PRIVATE_STDOUT', details: 'response=invalid_json' },
])('describes controller failures without passing through command or output',async({code,signal,stdout,details})=>{
 execution.error={code,signal,killed:signal==='SIGTERM',message:'PRIVATE_ERROR',cmd:'PRIVATE_COMMAND'};
 execution.stdout=stdout;
 const prefix=signal==='SIGTERM'?'Automation controller timed out.':'Automation controller unavailable.';
 await expect(automationCommand({...input,action:'status'}))
  .rejects.toMatchObject({message:prefix+' (action=status, '+details+')'});
});

it('distinguishes malformed JSON and schema failures after an otherwise successful exit',async()=>{
 execution.error=null;
 for(const [stdout,category] of [['','empty'],['PRIVATE_STDOUT','invalid_json'],['{"private":"VALUE"}','invalid_schema']]){
  execution.stdout=stdout;
  await expect(automationCommand({...input,action:'status'}))
   .rejects.toMatchObject({message:'Invalid automation controller response. (action=status, response='+category+')'});
 }
});
