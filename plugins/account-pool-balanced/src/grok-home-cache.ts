/**
 * BB gives a provider environment contributor five seconds. The isolated Grok
 * home is a stable per-machine directory, so ask each machine once, bound that
 * call well inside the budget, and re-verify the directory periodically.
 */
export const GROK_HOME_TIMEOUT_MS = 3_000;
export const GROK_HOME_TTL_MS = 10 * 60_000;

type Read = (hostId: string, signal: AbortSignal) => Promise<string>;

export function grokHomeCache(read: Read, now: () => number = Date.now, timeoutMs = GROK_HOME_TIMEOUT_MS) {
  const resolved = new Map<string, {path: string; at: number}>();
  const pending = new Map<string, Promise<string>>();
  const fetchHome = (hostId: string) => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = Error(`Grok home lookup timed out after ${timeoutMs}ms`);
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });
    return Promise.race([read(hostId, controller.signal), deadline]).finally(() => clearTimeout(timer));
  };
  return {
    get(hostId: string): Promise<string> {
      const cached = resolved.get(hostId);
      if (cached && now() - cached.at <= GROK_HOME_TTL_MS) return Promise.resolve(cached.path);
      const inFlight = pending.get(hostId);
      if (inFlight) return inFlight;
      const started = now();
      const work = fetchHome(hostId).then(path => {
        resolved.set(hostId, {path, at: started});
        return path;
      }).finally(() => pending.delete(hostId));
      pending.set(hostId, work);
      return work;
    },
  };
}
