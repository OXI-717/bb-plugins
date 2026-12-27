import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { browserCallTimeout, hostContract } from './contract.ts';
import { readThreadFiles } from './files.ts';
import { BrowserTransport } from './transport.ts';
const browser = new BrowserTransport();
export default experimental_defineHostEntry({contract:hostContract,handlers:{
  call:(input,ctx)=>browser.call(input,ctx.experimental_paths.dataDir,
    AbortSignal.any([ctx.signal,ctx.lifecycle.signal,AbortSignal.timeout(browserCallTimeout(input.tool)-10_000)])),
  read:input=>readThreadFiles(input.storageRoot,input.names),
}});
