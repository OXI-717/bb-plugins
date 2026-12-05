import {execFile} from 'node:child_process';
import {constants} from 'node:os';
import path from 'node:path';
import {automationInputSchema,automationStatusSchema} from './automation-contract.js';

const safeExecCodes = new Set(['ENOENT','EACCES','EPERM','ENOMEM','EAGAIN','ERR_CHILD_PROCESS_STDIO_MAXBUFFER']);
export async function automationCommand(input:unknown) {
 const parsed=automationInputSchema.parse(input);
 const args=['protection',parsed.action,'--server',parsed.instanceId,'--json'];
 if(parsed.action==='hold'||parsed.action==='release')args.push('--owner',`vpn-guard:${parsed.instanceId}`);
 if(parsed.action==='hold')args.push('--reason','VPN Guard protection block');
 if(parsed.reviewed)args.push('--reviewed');
 if(parsed.restoreRevision)args.push('--expected-revision',parsed.restoreRevision);
 if(parsed.action==='resume'&&parsed.schedulesOnly)args.push('--schedules-only');
 if(path.basename(parsed.executable)!=='oxi-auto')throw new Error('Expected the oxi-auto controller executable.');
 if(!path.isAbsolute(parsed.executable))throw new Error('Automation controller path must be absolute.');
 return new Promise<ReturnType<typeof automationStatusSchema.parse>>((resolve,reject)=>{
  execFile(parsed.executable,args,{timeout:30_000,maxBuffer:262144,encoding:'utf8'},(error,stdout)=>{
   let response = stdout.trim() ? 'invalid_json' : 'empty';
   try{
    const output=JSON.parse(stdout);
    response='invalid_schema';
    const status=automationStatusSchema.safeParse(output);
    if(status.success)response='valid';
    // Exit 1 is the protocol's explicit partial-action report. A timeout,
    // signal, other failure, or exit 1 without reported errors is not success.
    const partial=error&&error.code===1&&!error.killed&&!error.signal&&status.success&&status.data.errors.length>0;
    if(status.success&&(!error||partial)){resolve(status.data);return;}
   }catch{}
   const message=error?.killed&&error.signal==='SIGTERM'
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
