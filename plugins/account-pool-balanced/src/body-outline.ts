import { isUtf8 } from "node:buffer";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Worker, type MessagePort } from "node:worker_threads";
import type zlib from "node:zlib";
import { codexReplay, type CodexReplay } from "./codex-sse-prefix.js";
import { COPIES, COUNTED_BYTES, MAX_REQUEST_BYTES, MAX_REQUEST_VALUES, ORDINARY_REQUEST_BYTES, RequestTooComplex, RequestTooLarge } from "./request-limit.js";

/** The texts of a request that Pooler reads. Everything else of it goes to the provider unread. */
const TEXTS = [["model"], ["metadata", "user_id"], ["prompt_cache_key"], ["service_tier"], ["reasoning", "effort"], ["client_metadata", "thread_id"],
  ["client_metadata", "session_id"], ["client_metadata", "x-codex-turn-metadata"], ["client_metadata", "x-codex-parent-thread-id"]] as const;
type TextName = "model" | "metadata.user_id" | "prompt_cache_key" | "service_tier" | "reasoning.effort" | `client_metadata.${"thread_id" | "session_id" | "x-codex-turn-metadata" | "x-codex-parent-thread-id"}`;

/** What Pooler reads from the JSON object of a request. It is small, whatever the size of the request. */
export interface BodyOutline {
  texts: Partial<Record<TextName, string>>;
  /** The request names something as its model that is no text. */
  oddModel: boolean;
  /** A Chat Completions body. */
  chat: boolean;
  replay: CodexReplay;
  /** The whole object. Only for a body that came unpacked. */
  request?: Record<string, unknown>;
}

export const CHUNK_BYTES = 256 * 1024;
const RULES = { texts: TEXTS, most: MAX_REQUEST_VALUES, counted: COUNTED_BYTES, text: 64 * 1024, model: 1024,
  chunk: CHUNK_BYTES, ordinary: ORDINARY_REQUEST_BYTES, largest: MAX_REQUEST_BYTES, copies: COPIES };
export type Decoder = "createZstdDecompress" | "createGunzip" | "createBrotliDecompress" | "createInflate";

/**
 * The outline of a request; null when it is no JSON object, "complex" when it has too many values.
 *
 * Its own text also runs in a thread, and so do those of `readPacked` and `codexReplay`. The build
 * renames what is outside and marks each named function, so they use nothing but their arguments and
 * have no named function inside. `body-outline.test.ts` runs them as they are built.
 */
function readOutline(json: Uint8Array, utf8: typeof isUtf8, replay: typeof codexReplay, rules: typeof RULES): BodyOutline | "complex" | null {
  if (json.length > rules.counted) {
    let at = 0, values = 0, first = json[0];
    // White space and the byte order mark. Packed and binary bodies are no objects, and their bytes mean nothing here.
    while (first === 0x20 || first === 0x09 || first === 0x0a || first === 0x0d || first === 0xef || first === 0xbb || first === 0xbf) first = json[++at];
    if (first !== 0x7b) return null;
    // Commas and opened arrays and objects outside of strings are never fewer than the values.
    while (at < json.length) {
      const byte = json[at++];
      if (byte === 0x22) { // "
        while (at < json.length) {
          const inside = json[at++];
          if (inside === 0x5c) at++; // a backslash and what it escapes
          else if (inside === 0x22) break;
        }
      } else if ((byte === 0x2c || byte === 0x5b || byte === 0x7b) && ++values > rules.most) return "complex"; // , [ {
    }
  }
  let request: Record<string, unknown>;
  try {
    request = JSON.parse(new TextDecoder().decode(json));
  } catch {
    return null;
  }
  if (typeof request !== "object" || request === null || Array.isArray(request)) return null;
  const texts: BodyOutline["texts"] = {};
  for (const path of rules.texts) {
    let value: unknown = request;
    for (const key of path) value = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
    if (typeof value !== "string") continue;
    // The rules for a model compare no more than its beginning. Any other text of such a length names nothing.
    if (path[0] === "model") texts.model = value.slice(0, rules.model);
    else if (value.length <= rules.text) texts[path.join(".") as TextName] = value;
  }
  return { texts, oddModel: request.model != null && typeof request.model !== "string",
    chat: Array.isArray(request.messages) && !("input" in request) && !("instructions" in request),
    replay: replay(utf8(json) ? request : null), request };
}

/** Reads it here and now. */
export function outlineBody(json: Uint8Array): BodyOutline | null {
  const outline = readOutline(json, isUtf8, codexReplay, RULES);
  if (outline === "complex") throw new RequestTooComplex();
  return outline;
}

/** The longest that a thread may read. The largest request takes a second or two on a busy server. */
const THREAD_MS = 10_000;
/** The text of the largest request, twice, two bytes for a character. */
const THREAD_MEMORY_MB = 1024;

/** A copy of so many packed bytes takes the event loop a millisecond or two. */
const PIECE_BYTES = 4 * 1024 * 1024;

/** To the thread: the packed body in pieces, null after the last one, "go" when there is memory. */
type ToThread = Uint8Array | null | "go";
/** From the thread: how much memory it needs next, or how it ended. */
type FromThread = number | "large" | "complex" | "unreadable" | BodyOutline;

/** Runs in the thread only. See `readOutline`. */
async function readPacked(port: MessagePort, { decoder: name, rules }: { decoder: Decoder; rules: typeof RULES }, coding: typeof zlib,
  utf8: typeof isUtf8, read: typeof readOutline, replay: typeof codexReplay): Promise<void> {
  const decoder = coding[name]({ chunkSize: rules.chunk });
  let go: (() => void) | undefined;
  port.on("message", (piece: ToThread) => { if (piece === "go") go!(); else if (piece === null) decoder.end(); else decoder.write(piece); });
  const chunks: Uint8Array[] = [];
  let size = 0, room = rules.ordinary, taken = 0;
  try {
    for await (const chunk of decoder as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > rules.largest) return port.postMessage("large");
      if (size > room) {
        room = Math.min(room + rules.ordinary, rules.largest);
        port.postMessage(rules.copies * (room - taken));
        await new Promise<void>(resolve => { go = resolve; });
        taken = room;
      }
      chunks.push(chunk);
    }
  } catch {
    return port.postMessage("unreadable");
  }
  const outline = read(Buffer.concat(chunks), utf8, replay, rules);
  if (outline !== null && outline !== "complex") delete outline.request;
  port.postMessage(outline ?? "unreadable");
}

const threadSource = () => `
const { isUtf8 } = require("node:buffer"), { parentPort, workerData } = require("node:worker_threads");
(${readPacked})(parentPort, workerData, require("node:zlib"), isUtf8, ${readOutline}, ${codexReplay});`;

/**
 * Unpacks and reads a body in a thread of its own, so that a large one does not hold up the event
 * loop. A few packed bytes can stand for very many, so `grow` is asked for memory, as much as is needed
 * next, before more than an ordinary body is unpacked. Null when it cannot be read. The thread has
 * ended when this settles, whatever the outcome.
 */
export async function outlineInThread(packed: Uint8Array, decoder: Decoder,
  { grow, signal, limitMs = THREAD_MS }: { grow?: (bytes: number) => void; signal?: AbortSignal; limitMs?: number } = {}): Promise<BodyOutline | null> {
  signal?.throwIfAborted();
  const thread = new Worker(threadSource(), { eval: true, name: "account-pool-request", env: {}, execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: THREAD_MEMORY_MB }, workerData: { decoder, rules: RULES } });
  const tell = (message: ToThread) => thread.postMessage(message, message instanceof Uint8Array ? [message.buffer as ArrayBuffer] : []);
  let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined, over = false;
  try {
    const answer = new Promise<Exclude<FromThread, number>>((resolve, reject) => {
      thread.on("message", (message: FromThread) => {
        if (typeof message !== "number") return resolve(message);
        try { grow?.(message); tell("go"); } catch (error) { reject(error); }
      });
      thread.once("error", (error: NodeJS.ErrnoException) => reject(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? new RequestTooComplex() : error));
      thread.once("exit", () => reject(new Error("The thread that reads a request ended early.")));
      timer = setTimeout(() => reject(new RequestTooComplex()), limitMs);
      abort = () => reject(signal!.reason);
      signal?.addEventListener("abort", abort, { once: true });
    }).finally(() => { over = true; });
    const send = async () => {
      for (let at = 0; at < packed.length && !over; at += PIECE_BYTES) {
        tell(new Uint8Array(packed.subarray(at, at + PIECE_BYTES)));
        await nextTurn();
      }
      tell(null);
    };
    const [outline] = await Promise.all([answer, send()]);
    if (outline === "large") throw new RequestTooLarge();
    if (outline === "complex") throw new RequestTooComplex();
    return outline === "unreadable" ? null : outline;
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
    await thread.terminate();
  }
}
