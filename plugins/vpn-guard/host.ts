import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import {readCommand,readPassiveState,selectVpnEvidence} from './passive-state.js';
import { homedir } from 'node:os';
import path from 'node:path';
import {automationCommand} from './automation-host.js';
import { hostContract } from './contract.js';
import {withSignals} from './linked-signal.js';
import { readVpnEvidence } from './trusted-read.js';
export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    automation:(input,context)=>withSignals([context.signal,context.lifecycle.signal],signal=>automationCommand(input,signal)),
    readState:(_input,context)=>withSignals([context.signal,context.lifecycle.signal],async signal=>{
      // Monotonic, host-local duration of this handler only; never compared with server clocks.
      const started=performance.now();
      const file=path.join(homedir(),'.local','state','vpnks','vpn-state.json');
      const stored=await readVpnEvidence(file);
      signal.throwIfAborted();
      const evidence=await selectVpnEvidence(file,stored,()=>readPassiveState((command,args)=>{
        signal.throwIfAborted();
        return readCommand(command,args,signal);
      }));
      signal.throwIfAborted();
      return {state:evidence.state,evidence,timing:{executionMs:Math.round((performance.now()-started)*10)/10}};
    }),
  },
});
