import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import {readCommand,readPassiveState,selectVpnEvidence} from './passive-state.js';
import { homedir } from 'node:os';
import path from 'node:path';
import {automationCommand} from './automation-host.js';
import { hostContract } from './contract.js';
import { readVpnEvidence } from './trusted-read.js';
export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    automation:(input,context)=>automationCommand(input,AbortSignal.any([context.signal,context.lifecycle.signal])),
    async readState(_input,context) {
      // Monotonic, host-local duration of this handler only; never compared with server clocks.
      const started=performance.now();
      const file=path.join(homedir(),'.local','state','vpnks','vpn-state.json');
      const signal=AbortSignal.any([context.signal,context.lifecycle.signal]);
      const stored=await readVpnEvidence(file);
      signal.throwIfAborted();
      const evidence=await selectVpnEvidence(file,stored,()=>readPassiveState((command,args)=>{
        signal.throwIfAborted();
        return readCommand(command,args,signal);
      }));
      signal.throwIfAborted();
      return {state:evidence.state,evidence,timing:{executionMs:Math.round((performance.now()-started)*10)/10}};
    },
  },
});
