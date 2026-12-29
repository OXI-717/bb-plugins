import {z} from 'zod';
import type {VpnState} from './vpn-evidence.js';
import type {VpnEvidence} from './passive-state.js';
const VPN_FILE_TTL_MS=90_000;
const VPN_PROBE_TTL_MS=390_000;

export const rpcDiagnosticSchema=z.object({category:z.enum(['ok','timeout','host_unavailable','cancelled','rpc_error']),elapsedMs:z.number().int().nonnegative()});
type Diagnostic=z.infer<typeof rpcDiagnosticSchema>;
export type HostState={state:VpnState;evidence?:VpnEvidence;timing?:{executionMs:number};
  /** Server time at which the read that brought this answer began. */
  readAt?:number};
const errorShape=z.object({code:z.string().optional(),body:z.object({code:z.string().optional()}).optional()});
function rpcErrorCode(error:unknown) {
  const parsed=errorShape.safeParse(error);
  return parsed.success?(parsed.data.body?.code??parsed.data.code):undefined;
}
export function invalidRpcOutput(error:unknown):boolean {
  return rpcErrorCode(error)==='invalid_output';
}
export function errorCategory(error:unknown):Diagnostic['category'] {
  const code=rpcErrorCode(error);
  if(code==='command_timeout'||code==='host_rpc_timeout'||error instanceof Error&&/deadline|timed out|timeout/i.test(error.message))return 'timeout';
  if(code==='host_unavailable'||error instanceof Error&&error.message==='Host is not connected')return 'host_unavailable';
  if(code==='request_cancelled'||z.object({name:z.literal('AbortError')}).safeParse(error).success)return 'cancelled';
  return 'rpc_error';
}
const evidenceTimestampIsFresh=(at:number|null,now:number,ttl:number)=>
  at!==null&&Number.isSafeInteger(at)&&at>=0&&now-at>=0&&now-at<=ttl;
export const fileEvidenceIsFresh=(at:number|null,now:number)=>evidenceTimestampIsFresh(at,now,VPN_FILE_TTL_MS);
export const probeEvidenceIsFresh=(at:number|null,now:number)=>evidenceTimestampIsFresh(at,now,VPN_PROBE_TTL_MS);

/** Host-side execution time, measured on the host's monotonic clock; null when the worker does not report it. */
export function hostExecutionMs(result:{timing?:{executionMs:number}}):number|null {
  const value=result.timing?.executionMs;
  return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
}
/** Evidence that is stale or contradicts itself says nothing: the machine then counts as unknown. */
export function judgeEvidence(result:HostState):HostState {
  const evidence=result.evidence;
  const now=Date.now();
  const fresh=(at:number|null,ttl:number)=>evidenceTimestampIsFresh(at,now,ttl);
  let reason:string|null=null;
  if(evidence?.assurance==='system_ipv4') {
    if(result.state!=='connected'||evidence.state!=='connected'||evidence.reason!=='ok'||!['incy','tailscale','happ'].includes(evidence.source??'')||evidence.probeAt!==null)reason='invalid_evidence';
    else if(!fresh(evidence.updatedAt,10_000))reason='file_stale_or_schema';
  }
  if(evidence&&evidence.assurance==='verified_ipv4') {
    if(result.state!==evidence.state||evidence.state!=='connected'||evidence.reason!=='ok')reason='invalid_evidence';
    else if(!fresh(evidence.updatedAt,VPN_FILE_TTL_MS))reason='file_stale_or_schema';
    else if(!fresh(evidence.probeAt,VPN_PROBE_TTL_MS)||evidence.probeAt===null||evidence.updatedAt===null||evidence.probeAt>evidence.updatedAt)reason='probe_unverified';
  }
  const {timing:_timing,...reported}=result;
  return reason?{...(result.readAt===undefined?{}:{readAt:result.readAt}),state:'unknown',evidence:{state:'unknown',assurance:'invalid',reason,updatedAt:null,probeAt:null}}:reported;
}
export async function readRemoteEvidence(call:(timeoutMs:number)=>Promise<HostState>,onFailure:(diagnostic:Diagnostic)=>void):Promise<HostState&{rpc:Diagnostic;hostExecutionMs:number|null}> {
  const started=performance.now();
  const diagnostic=(category:Diagnostic['category']):Diagnostic=>({category,elapsedMs:Math.max(0,Math.round(performance.now()-started))});
  let result:HostState;
  try {result=await call(10_000);}
  catch(error){const rpc=diagnostic(errorCategory(error));onFailure(rpc);return {state:'unknown',rpc,hostExecutionMs:null};}
  return {...judgeEvidence(result),rpc:diagnostic('ok'),hostExecutionMs:hostExecutionMs(result)};
}
