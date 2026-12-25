import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {evaluateVpnEvidence,type VpnEvidence} from './vpn-evidence.js';
import { requiresGuardCheck, type GuardLink } from './guard-network.js';
import {GuardRequiredError,VpnRequiredError} from './network-errors.js';
import type { AccountPoolConfig, PoolProvider } from './contracts.js';

export interface GuardObservation {durationMs:number;outcome:'direct'|'allowed'|'blocked'|'timeout'|'invalid_decision'|'rpc_failed'|'unavailable'}
export type VpnState = 'connected' | 'disconnected' | 'unknown';
export {VpnRequiredError} from './network-errors.js';
export function vpnStateFromPayload(payload:unknown,now:number):VpnState{return evaluateVpnEvidence(payload,now).state;}

const pendingReads = new Map<string, Promise<unknown>>();
const MAX_PENDING_READS = 16;
const activeReads = new Set<Promise<unknown>>();
const READ_TIMEOUT_MS = 1_000;

/** Open without following symlinks; validate the opened inode before reading. */
async function readTrustedPayload(file: string, opener: typeof open): Promise<unknown> {
  let handle;
  try {
    handle = await opener(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0 || stat.size > 4096) return null;
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 4096) return null;
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch { return null; }
  finally { await handle?.close().catch(() => undefined); }
}

export async function readVpnEvidence(file: string, now: number | (() => number), opener: typeof open = open): Promise<VpnEvidence> {
  let result = pendingReads.get(file);
  if (result === undefined) {
    if (activeReads.size >= MAX_PENDING_READS) return evaluateVpnEvidence(null,typeof now==='number'?now:now());
    const reading = readTrustedPayload(file,opener);
    activeReads.add(reading);
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS);
    });
    result = Promise.race([reading, timeout]);
    pendingReads.set(file, result);
    const current = result;
    void result.finally(() => {
      clearTimeout(timer);
      if (pendingReads.get(file) === current) pendingReads.delete(file);
    }).catch(() => undefined);
    void reading.finally(()=>activeReads.delete(reading)).catch(()=>undefined);
  }
  const payload = await result;
  return evaluateVpnEvidence(payload, typeof now === "number" ? now : now());
}

export async function readVpnState(file:string,now:number|(()=>number)):Promise<VpnState>{return (await readVpnEvidence(file,now)).state;}

export function createVpnPolicy(
  settings: () => AccountPoolConfig,
  now: () => number,
  injectedPayload?: (nowMs:number) => Promise<unknown>,
  guardCheck?: (provider:PoolProvider,waiter?:undefined,link?:(value:GuardLink)=>void)=>Promise<void|'direct'>,
) {
  const evidence=async():Promise<VpnEvidence>=>{
    try {
      return injectedPayload
        ? evaluateVpnEvidence(await injectedPayload(now()),now())
        : await readVpnEvidence(settings().vpnStatusFile??path.join(homedir(),'.local','state','vpnks','vpn-state.json'),now);
    } catch {return evaluateVpnEvidence(null,now());}
  };
  const state=async():Promise<VpnState>=>(await evidence()).state;
  // What the last answered Guard read allowed for each provider. Kept only to judge a
  // later unanswered read; it never admits a request by itself.
  const lastGuardRoute=new Map<PoolProvider,'direct'|'allowed'>();
  const vpnOnly=(provider:PoolProvider)=>settings().vpnOnlyProviders.includes(provider);
  const assertEvidence=async(provider:PoolProvider)=>{
    if (!vpnOnly(provider)) return;
    const current=await evidence();
    if(current.state!=='connected'||current.assurance!=='verified_ipv4') throw new VpnRequiredError(provider);
  };
  return {
    state, evidence,
    /**
     * The pool's own requirement while the Guard gives no answer. Fails unless the last
     * answered read allowed this provider, and, when that read was not "direct", unless
     * the local VPN evidence the provider requires still holds. Guard silence never
     * suspends that evidence.
     */
    async assertWithoutGuard(provider: PoolProvider) {
      const route=lastGuardRoute.get(provider);
      if(route===undefined) throw new VpnRequiredError(provider);
      if(route==='direct') return;
      await assertEvidence(provider);
    },
    async assert(provider: PoolProvider, observeGuard?:(result:GuardObservation)=>void, remember = true, link?:(value:GuardLink)=>void) {
      if(settings().vpnGuardEnabled && requiresGuardCheck(provider,vpnOnly(provider))) {
        const started=performance.now();let outcome:GuardObservation['outcome']='unavailable';
        let direct=false;
        try {
          if(!guardCheck)throw new GuardRequiredError(provider,true);
          direct=await (link?guardCheck(provider,undefined,link):guardCheck(provider))==='direct';outcome=direct?'direct':'allowed';
          if (remember) lastGuardRoute.set(provider,direct?'direct':'allowed');
        }catch(error){
          if(error instanceof GuardRequiredError)outcome=error.code==='VPN_GUARD_BLOCKED'?'blocked':error.failureReason??'unavailable';
          // Only an unanswered read keeps the previous answer; any decision replaces it.
          if(remember&&(!(error instanceof GuardRequiredError)||!(error.code==='VPN_GUARD_UNAVAILABLE'&&(error.failureReason==='timeout'||error.failureReason==='rpc_failed'))))lastGuardRoute.delete(provider);
          throw error;
        }finally{try{observeGuard?.({durationMs:Math.max(0,performance.now()-started),outcome});}catch{/* telemetry cannot affect admission */}}
        if(direct)return;
      }
      await assertEvidence(provider);
    },
  };
}
