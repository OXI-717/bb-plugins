import { Worker } from "node:worker_threads";
import { RequestTooComplex } from "./request-limit.js";

/** The longest that a thread may work. The largest request takes a second or two on a busy server. */
const THREAD_MS = 10_000;
/** The text of the largest request, twice, two bytes for a character. */
const THREAD_MEMORY_MB = 1024;

interface Work<Said, Told> {
  /** Handed over, not copied. */
  transfer?: ArrayBuffer[];
  /** What the thread says. Undefined: it goes on. */
  hear: (said: Said, tell: (message: Told, transfer?: ArrayBuffer[]) => void) => unknown;
  /** Tells the thread more while it works. */
  feed?: (tell: (message: Told, transfer?: ArrayBuffer[]) => void, over: () => boolean) => Promise<void>;
  signal?: AbortSignal;
  limitMs?: number;
}

/**
 * Runs `source` in a thread of its own, so that a costly request does not hold up the event loop. The
 * thread has ended when this settles: with its answer, with the caller or after its time.
 */
export async function inThread<Answer, Said = Answer, Told = never>(source: string, data: unknown,
  { transfer = [], hear, feed, signal, limitMs = THREAD_MS }: Work<Said, Told>): Promise<Answer> {
  signal?.throwIfAborted();
  const thread = new Worker(source, { eval: true, name: "account-pool-request", env: {}, execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: THREAD_MEMORY_MB }, workerData: data, transferList: transfer });
  const tell = (message: Told, moved: ArrayBuffer[] = []) => thread.postMessage(message, moved);
  let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined, over = false;
  try {
    const answer = new Promise<Answer>((resolve, reject) => {
      thread.on("message", (said: Said) => {
        try { const heard = hear(said, tell); if (heard !== undefined) resolve(heard as Answer); } catch (error) { reject(error); }
      });
      thread.once("error", (error: NodeJS.ErrnoException) => reject(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? new RequestTooComplex() : error));
      thread.once("exit", () => reject(new Error("The thread that reads a request ended early.")));
      timer = setTimeout(() => reject(new RequestTooComplex()), limitMs);
      abort = () => reject(signal!.reason);
      signal?.addEventListener("abort", abort, { once: true });
    }).finally(() => { over = true; });
    return (await Promise.all([answer, feed?.(tell, () => over)]))[0];
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
    await thread.terminate();
  }
}
