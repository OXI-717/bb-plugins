import type {BbPluginApi} from '@get-bb/plugin-sdk';

import {machineHostSchema} from './machine-marks-contract';

const ROSTER_TIMEOUT_MS=5000;
const LOOP_PROBE_MS=20;
const networkCodes=new Set(['ECONNREFUSED','ECONNRESET','EPIPE','ENOTFOUND','EAI_AGAIN','EHOSTUNREACH','ENETUNREACH','UND_ERR_SOCKET']);
const timeoutCodes=new Set(['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT']);
type RosterFailure={category:'own_timeout'|'transport_timeout'|'cancelled'|'invalid_response'|'network'|'unknown'|`http_${number}`;code?:string};

/** Reports fixed names and allowlisted codes only: SDK error messages and bodies contain the upstream response. */
function classifyRosterFailure(error:unknown,deadline:AbortSignal):RosterFailure{
 let current=error,fetchFailed=false;
 // The SDK wraps some transport errors, so the recognizable one may be a cause.
 for(let depth=0;depth<4&&typeof current==='object'&&current!==null;depth++){
  const {name,message,code,status,cause}=current as Record<string,unknown>;
  if(name==='BbHttpError'&&typeof status==='number'&&Number.isInteger(status)&&status>=400&&status<=599)return {category:`http_${status}`};
  if(deadline.aborted&&(name==='AbortError'||name==='TimeoutError'))return {category:'own_timeout'};
  if(name==='AbortError')return {category:'cancelled'};
  if(name==='TimeoutError'||name==='BbRequestTimeoutError')return {category:'transport_timeout'};
  if(name==='SyntaxError'||name==='ZodError'||name==='$ZodError')return {category:'invalid_response'};
  if(typeof code==='string'){
   if(timeoutCodes.has(code))return {category:'transport_timeout',code};
   if(networkCodes.has(code))return {category:'network',code};
  }
  if(name==='TypeError'&&message==='fetch failed')fetchFailed=true;
  current=cause;
 }
 return {category:fetchFailed?'network':'unknown'};
}

/** Longest time this process could not run timers, including a pause still in progress when read. */
function watchLoopPause(){
 let last=performance.now(),longest=0;
 const sample=()=>{const now=performance.now();longest=Math.max(longest,now-last-LOOP_PROBE_MS);last=now;};
 const timer=setInterval(sample,LOOP_PROBE_MS);
 return {measure(){sample();return Math.round(longest);},stop(){clearInterval(timer);}};
}

/** Reads the complete machine roster or throws; a failure never becomes an empty or stale list. */
export async function readMachineRoster(bb:BbPluginApi){
 const startedAt=performance.now();
 const signal=AbortSignal.timeout(ROSTER_TIMEOUT_MS);
 const pause=watchLoopPause();
 let onAbort:()=>void;
 const expired=new Promise<never>((_,reject)=>{
  onAbort=()=>reject(signal.reason);
  signal.addEventListener('abort',onAbort,{once:true});
 });
 try{
  // The deadline holds even if the transport ignores cancellation, so the probe always stops.
  const request=bb.sdk.hosts.list({signal});
  const hosts=await Promise.race([request,expired]);
  if(!Array.isArray(hosts))throw new SyntaxError('Machine roster is not a list');
  return hosts.map(host=>machineHostSchema.parse({id:host?.id,name:host?.name}));
 }catch(error){
  const loopPauseMs=pause.measure();const {category,code}=classifyRosterFailure(error,signal);
  bb.log.warn(`Machine roster read failed: category=${category}${code?` code=${code}`:''} durationMs=${Math.round(performance.now()-startedAt)} loopPauseMs=${loopPauseMs}`);
  // No `cause`: BB logs the whole chain, which would publish the upstream response.
  throw Error(`Не удалось получить список машин (${category}). Повторите загрузку.`);
 }finally{
  pause.stop();
  signal.removeEventListener('abort',onAbort!);
 }
}
