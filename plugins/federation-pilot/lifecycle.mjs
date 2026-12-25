import { createFederation, loadConfig } from './federation-core.mjs';

const REFRESH_INTERVAL_MS = 5000;
// Long enough for a busy server, short enough that a lost request is asked again.
const CONFIG_READ_LIMIT_MS = 30_000;

// Server reloads with an unchanged app hash do not remount content scripts.
// Watch public configuration so enable/disable and write mode apply to open tabs.
// BB cancels a content script whose mount takes 10 seconds, so mounting only starts
// the watch: the transport and win.__federationPilot appear after the first answer.
export async function mountFederation(context, win, pluginId, deps = {}) {
  if (win.__federationPilotMount) return undefined;
  const readConfig = deps.readConfig ?? loadConfig;
  const createTransport = deps.createTransport ?? createFederation;
  const configWindow = { fetch: win.fetch.bind(win) };
  let stopped = false, timer = null, cancelRead = null, current = null, fingerprint = null;
  const owner = { dispose, generation: context.generation };
  win.__federationPilotMount = owner;
  function clearTransport() {
    const previous = current;
    current = null;
    previous?.dispose();
    if (win.__federationPilot?.state === previous?.state) delete win.__federationPilot;
  }
  function dispose() {
    if (stopped) return;
    stopped = true;
    if (timer !== null) win.clearTimeout(timer);
    cancelRead?.(new Error('federation stopped'));
    context.signal.removeEventListener('abort', dispose);
    clearTransport();
    if (win.__federationPilotMount === owner) delete win.__federationPilotMount;
  }
  // Settles within the limit even if the request ignores its abort signal.
  async function readWithinLimit() {
    const request = new AbortController();
    let limit;
    const cancelled = new Promise((_, reject) => {
      cancelRead = reason => { win.clearTimeout(limit); reject(reason); request.abort(); };
      limit = win.setTimeout(() => cancelRead(new Error(`no answer in ${CONFIG_READ_LIMIT_MS} ms`)), CONFIG_READ_LIMIT_MS);
    });
    try {
      return await Promise.race([readConfig({win: configWindow, pluginId, signal: request.signal}), cancelled]);
    } finally {
      win.clearTimeout(limit);
      cancelRead = null;
    }
  }
  async function refresh() {
    try {
      const config = await readWithinLimit();
      if (stopped || context.signal.aborted) return;
      const next = JSON.stringify(config);
      if (fingerprint === next) return;
      clearTransport();
      if (!config) {fingerprint=next;return;}
      const diagnostics = [];
      const setRowStatus = typeof context.experimental_setThreadRowStatus === 'function'
        ? (id, status) => context.experimental_setThreadRowStatus(id, status) : null;
      current = createTransport({win, config, pluginId, setRowStatus, log: (kind,data) => {
        diagnostics.push({t:Date.now(),kind,...data});
        if(diagnostics.length>500)diagnostics.splice(0,diagnostics.length-500);
      }});
      fingerprint=next;
      win.__federationPilot = {state:current.state,diagnostics,knownRemoteIds:current.knownRemoteIds,conflicts:current.conflicts,ownsRemoteThread:current.ownsRemoteThread,ensureRemoteThread:current.ensureRemoteThread,generation:context.generation};
    } catch (e) {
      if (!stopped) console.warn('[federation-pilot] config refresh failed:', String(e));
    } finally {
      if (!stopped && !context.signal.aborted) timer = win.setTimeout(refresh,REFRESH_INTERVAL_MS);
    }
  }
  context.signal.addEventListener('abort',dispose,{once:true});
  if(context.signal.aborted){dispose();return dispose;}
  void refresh();
  return dispose;
}
