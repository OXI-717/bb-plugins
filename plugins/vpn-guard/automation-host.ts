import {execFile} from 'node:child_process';
import {constants} from 'node:os';
import path from 'node:path';
import {z} from 'zod';
import {AUTOMATION_COMMAND_LIMIT_MS,automationInputSchema,automationStatusSchema,automationYields,type AutomationRefusal,type AutomationStatus} from './automation-contract.js';

const safeExecCodes = new Set(['ENOENT','EACCES','EPERM','ENOMEM','EAGAIN','ERR_CHILD_PROCESS_STDIO_MAXBUFFER']);
const controllerRefusalSchema=z.object({schema:z.literal('oxi-auto/protection-error/1'),error:z.string().min(1).max(1024)}).strict();
// Matched at the start only: later text may quote a schedule name. Unknown wording stays a refusal.
const refusalCodes:[RegExp,AutomationRefusal['code']][]=[
 [/^(?:live )?restore snapshot changed/i,'snapshot_changed'],
 [/^(?:VPN Guard hold is still active|Another automation hold|Protection hold: .*vpn-guard:)/,'hold_active'],
 [/^(?:Recovery|Background service restoration) (?:is )?incomplete/,'recovery_incomplete'],
 [/^(?:BB server identity not confirmed|Controller targets a different BB server|Server-bound recovery requires)/,'identity_unconfirmed'],
 [/^(?:Hold journal is busy|Protection operation lock|другой oxi-auto)/,'busy'],
 [/^Preflight /,'preflight_blocked'],
 [/^(?:Hold journal|Untrusted hold journal|Invalid (?:hold|recovery|paused|action|inventory))/,'journal_invalid'],
];
export async function automationCommand(input:unknown,signal?:AbortSignal):Promise<AutomationStatus|AutomationRefusal> {
 const parsed=automationInputSchema.parse(input);
 const args=['protection',parsed.action,'--server',parsed.instanceId,'--json'];
 if(parsed.action==='hold'||parsed.action==='release')args.push('--owner',`vpn-guard:${parsed.instanceId}`);
 if(parsed.action==='hold')args.push('--reason','VPN Guard protection block');
 if(parsed.reviewed)args.push('--reviewed');
 if(parsed.restoreRevision)args.push('--expected-revision',parsed.restoreRevision);
 if(parsed.action==='resume'&&parsed.schedulesOnly)args.push('--schedules-only');
 if(path.basename(parsed.executable)!=='oxi-auto')throw new Error('Expected the oxi-auto controller executable.');
 if(!path.isAbsolute(parsed.executable))throw new Error('Automation controller path must be absolute.');
 signal?.throwIfAborted();
 return new Promise((resolve,reject)=>{
  execFile(parsed.executable,args,{timeout:AUTOMATION_COMMAND_LIMIT_MS[parsed.action],maxBuffer:262144,encoding:'utf8',signal:automationYields(parsed.action)?signal:undefined},(error,stdout)=>{
   let response = stdout.trim() ? 'invalid_json' : 'empty';
   // Exit 1 is the protocol's explicit report of a partial or refused action.
   // A timeout, signal or other failure is never the controller's own answer.
   const reported=error?.code===1&&!error.killed&&!error.signal;
   try{
    const output=JSON.parse(stdout);
    response='invalid_schema';
    const status=automationStatusSchema.safeParse(output);
    if(status.success){
     response='valid';
     if(!error||reported&&status.data.errors.length>0){resolve(status.data);return;}
    }
    const refusal=controllerRefusalSchema.safeParse(output);
    if(refusal.success){
     response='refusal';
     if(reported){
      const code=refusalCodes.find(([wording])=>wording.test(refusal.data.error))?.[1]??'other';
      resolve({schema:'bb-vpn-guard/automation-refusal/1',code});return;
     }
    }
   }catch{}
   const message=error?.code==='ABORT_ERR'
    ? 'Automation controller call was cancelled.'
    : error?.killed&&error.signal==='SIGTERM'
     ? 'Automation controller timed out.'
     : error?'Automation controller unavailable.':'Invalid automation controller response.';
   // The host daemon logs this error. Keep argv, output and raw errors out of it.
   const details=[`action=${parsed.action}`,`response=${response}`];
   const code=error?.code;
   if(typeof code==='number'&&Number.isInteger(code)&&code>=0&&code<=255)details.push(`exit=${code}`);
   if(typeof code==='string'&&safeExecCodes.has(code))details.push(`exec=${code}`);
   if(error?.signal&&Object.hasOwn(constants.signals,error.signal))details.push(`signal=${error.signal}`);
   reject(new Error(`${message} (${details.join(', ')})`));
  });
 });
}
