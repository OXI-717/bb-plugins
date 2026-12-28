// Adapted from plugins/vpn-guard/signal-record.ts in this repository (MIT).
// For tests: what stays attached to the signals that outlive a piece of work.
import {getEventListeners} from 'node:events';

/** Listeners, and the signals that Node remembers because `AbortSignal.any` was given this one. */
function attached(signal:AbortSignal):number {
  const remembered=Object.getOwnPropertySymbols(signal).find(symbol=>symbol.description==='kDependantSignals');
  const dependants=remembered?(signal as unknown as Record<symbol,Set<unknown>>)[remembered]!.size:0;
  return getEventListeners(signal,'abort').length+dependants;
}

/** Records every controller made from now on. `most` is the largest number of things attached to one of them. */
export function recordSignals() {
  const original=globalThis.AbortController,made:AbortController[]=[];
  globalThis.AbortController=class extends original {constructor(){super();made.push(this);}};
  return {
    most:()=>Math.max(0,...made.map(({signal})=>attached(signal))),
    restore(){globalThis.AbortController=original;},
  };
}
