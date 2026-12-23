// Each scoped listItems call covers just one repository. A per-listProject
// limit therefore cannot bound concurrent scans across the workspace.
const MAX_ACTIVE = 4;

export function createRepositoryReader(signal: AbortSignal) {
  const waiting: Array<{ start(): void; cancel(): void }> = [];
  let active = 0;
  let scheduled = false;

  function schedule() {
    if (scheduled || active >= MAX_ACTIVE || !waiting.length) return;
    scheduled = true;
    // Yield to pending tracker response bodies between CLI launches.
    setImmediate(() => {
      scheduled = false;
      waiting.shift()?.start();
      schedule();
    });
  }

  signal.addEventListener('abort', () => {
    for (const job of waiting.splice(0)) job.cancel();
  }, { once: true });

  return function read<T>(scan: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      waiting.push({
        cancel: () => reject(signal.reason),
        async start() {
          active++;
          try {
            resolve(await scan());
          } catch (error) {
            reject(error);
          } finally {
            active--;
            schedule();
          }
        }
      });
      schedule();
    });
  };
}
