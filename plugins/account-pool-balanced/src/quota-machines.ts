import {z} from 'zod';

const REFRESH_MS = 60_000;
const RETRY_MS = 10_000;
const ANSWER_MS = 5_000;
const machineSchema = z.object({id: z.string(), os: z.object({family: z.string()}).nullable().optional().catch(null)});

export interface QuotaMachines {
  /** The machine this server runs on; null while it is unknown. */
  server: string | null;
  /** Machines that BB names as something other than Linux. One that BB does not know stays usable. */
  unsupported: ReadonlySet<string>;
}

export interface QuotaMachineAccess {
  server: (signal: AbortSignal) => Promise<string | null>;
  hosts: (signal: AbortSignal) => Promise<readonly unknown[]>;
}

/** Where a native quota can be read. BB is asked at most once a minute, and only the very first question is
 * waited for: a chat header reads this too. A failed question keeps the last answer. */
export function quotaMachines(access: QuotaMachineAccess, now: () => number) {
  let known: QuotaMachines | undefined;
  let until = 0;
  let asking: Promise<void> | null = null;
  const within = async <T>(question: (signal: AbortSignal) => Promise<T>) => {
    const signal = AbortSignal.timeout(ANSWER_MS);
    let stop = () => {};
    const expired = new Promise<never>((_resolve, reject) => {
      stop = () => reject(signal.reason as Error);
      signal.addEventListener('abort', stop, {once: true});
    });
    // Until its time is up, the signal would keep the listener and this plugin with it.
    try {return await Promise.race([question(signal), expired]);} finally {signal.removeEventListener('abort', stop);}
  };
  const ask = async () => {
    const [server, hosts] = await Promise.allSettled([within(access.server), within(access.hosts)]);
    const complete = server.status === 'fulfilled' && server.value !== null && hosts.status === 'fulfilled';
    known = {
      server: (server.status === 'fulfilled' ? server.value : null) ?? known?.server ?? null,
      unsupported: hosts.status === 'fulfilled'
        ? new Set(hosts.value.flatMap(host => {
          const machine = machineSchema.safeParse(host);
          return machine.success && machine.data.os && machine.data.os.family !== 'linux' ? [machine.data.id] : [];
        }))
        : known?.unsupported ?? new Set(),
    };
    until = now() + (complete ? REFRESH_MS : RETRY_MS);
  };
  return async (): Promise<QuotaMachines> => {
    if (now() >= until) asking ??= ask().finally(() => {asking = null;});
    if (!known) await asking;
    return known ?? {server: null, unsupported: new Set()};
  };
}
