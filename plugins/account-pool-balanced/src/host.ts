import {isLinuxTaskProcessStopped} from './native-linux-task-process.js';
import {inspectExternalTask} from './native-external-task.js';
import {isNativeCatalogProcessStopped} from './native-catalog-process.js';
import {collectNativeQuota} from './native-quota-host.js';
import {nativeProbeCapabilities,runNativeProbe} from './native-probe-host.js';
import {ensureGrokAcpHome} from './grok-acp-home.js';
import {experimental_defineHostEntry} from '@get-bb/plugin-sdk/host';
import {browserHostContract,createMacBrowserHandlers} from './browser-host.js';
import {BrowserExitHost} from './browser-exit-host.js';
import {GoogleUltraHost} from './google-ultra-host.js';
import {AgyAccountHost} from './agy-account-host.js';
import {agyKeyReady} from './agy-key-host.js';
const exits=new BrowserExitHost();
const googleUltra=new GoogleUltraHost();
const agyAccounts=new AgyAccountHost();
const browser=createMacBrowserHandlers(undefined,key=>exits.socketPath(key));
export default experimental_defineHostEntry({contract:browserHostContract,handlers:{
 nativeProbeCapabilities:async input=>nativeProbeCapabilities(input.executorId),
 nativeProbe:async(input,context)=>runNativeProbe(input,context.signal),
 nativeQuota:async(input,context)=>collectNativeQuota(input,context.signal),
 linuxTaskProcessStatus:async input=>({stopped:await isLinuxTaskProcessStopped(input)}),
 catalogProcessStatus:async input=>({stopped:await isNativeCatalogProcessStopped(input)}),
 externalTaskStatus:async input=>inspectExternalTask(input),
 agyKeyReady:async()=>({ready:await agyKeyReady()}),
 grokHome:async(_input,context)=>({path:await ensureGrokAcpHome(context.experimental_paths.dataDir)}),
 open:async(input,context)=>{context.signal.throwIfAborted();return browser.open(input,context.signal);},
 list:async(input,context)=>{context.signal.throwIfAborted();return browser.list(input);},
 ...exits.handlers,
 ...googleUltra.handlers,
 ...agyAccounts.handlers,
},dispose:()=>{googleUltra.dispose();agyAccounts.dispose();return exits.dispose();}});
