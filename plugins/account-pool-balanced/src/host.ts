import {isLinuxTaskProcessStopped} from './native-linux-task-process.js';
import {inspectExternalTask} from './native-external-task.js';
import {isNativeCatalogProcessStopped} from './native-catalog-process.js';
import {collectNativeQuota} from './native-quota-host.js';
import {nativeProbeCapabilities,runNativeProbe} from './native-probe-host.js';
import {ensureGrokAcpHome} from './grok-acp-home.js';
import {experimental_defineHostEntry} from '@get-bb/plugin-sdk/host';
import {browserHostContract,createMacBrowserHandlers} from './browser-host.js';
import {BrowserExitHost} from './browser-exit-host.js';
const exits=new BrowserExitHost();
const browser=createMacBrowserHandlers(undefined,key=>exits.socketPath(key));
export default experimental_defineHostEntry({contract:browserHostContract,handlers:{
 nativeProbeCapabilities:async input=>nativeProbeCapabilities(input.executorId),
 nativeProbe:async(input,context)=>runNativeProbe(input,context.signal),
 nativeQuota:async(input,context)=>collectNativeQuota(input,context.signal),
 linuxTaskProcessStatus:async input=>({stopped:await isLinuxTaskProcessStopped(input)}),
 catalogProcessStatus:async input=>({stopped:await isNativeCatalogProcessStopped(input)}),
 externalTaskStatus:async input=>inspectExternalTask(input),
 grokHome:async(_input,context)=>({path:await ensureGrokAcpHome(context.experimental_paths.dataDir)}),
 open:async(input,context)=>{context.signal.throwIfAborted();return browser.open(input,context.signal);},
 list:async(input,context)=>{context.signal.throwIfAborted();return browser.list(input);},
 browserExitStart:async({key,tunnelId})=>{await exits.start(key,tunnelId);return {started:true as const};},
 browserExitPull:async({key,tunnelId},context)=>exits.pull(key,tunnelId,context.signal),
 browserExitPush:async({key,tunnelId,frames})=>exits.push(key,tunnelId,frames),
 browserExitStop:async({key,tunnelId})=>exits.stop(key,tunnelId),
},dispose:()=>exits.dispose()});
