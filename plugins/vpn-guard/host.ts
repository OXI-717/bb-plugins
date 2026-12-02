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
    automation:automationCommand,
    async readState(_input,context) {
      const file=path.join(homedir(),'.local','state','vpnks','vpn-state.json');
      const signal=AbortSignal.any([context.signal,context.lifecycle.signal]);
      const stored=await readVpnEvidence(file);
      signal.throwIfAborted();
      const evidence=await selectVpnEvidence(file,stored,()=>readPassiveState((command,args)=>{
        signal.throwIfAborted();
        return readCommand(command,args,signal);
      }));
      signal.throwIfAborted();
      return {state:evidence.state,evidence};
    },
  },
});
