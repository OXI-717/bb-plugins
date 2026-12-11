const MAX_BYTES = 16 * 1024;
const MAX_CHUNKS = 32;
const MAX_WAIT_MS = 300;

export type CodexSseOverload = 'server_is_overloaded' | 'service_unavailable_error';

type FrameKind = 'metadata' | 'output' | 'stop' | CodexSseOverload;
type Frame = { kind: FrameKind; output?: boolean; terminal?: boolean; moderation?: boolean };
const hasKeys = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function isEmptyModerationFrame(value: unknown): boolean {
  if (!hasKeys(value, ['type', 'response_id', 'sequence_number', 'metadata']) ||
      typeof value.response_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.response_id) ||
      typeof value.sequence_number !== 'number' || !Number.isSafeInteger(value.sequence_number) || value.sequence_number < 0 ||
      !hasKeys(value.metadata, ['openai_chatgpt_moderation_metadata'])) return false;
  const moderation = value.metadata.openai_chatgpt_moderation_metadata;
  const keys = ['generation', 'prompt', 'tool_call', 'tool_response'];
  return hasKeys(moderation, keys) && keys.every(key => hasKeys(moderation[key], []));
}

function frameKind(frame: string): Frame {
  let event: string | undefined;
  const data: string[] = [];
  const lines = frame.split(/\r?\n/).filter(line => line && line !== '\r');
  for (const line of lines) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (!data.length) return { kind: !event && lines.every(line => line.startsWith(':')) ? 'metadata' : 'stop' };
  try {
    const value = JSON.parse(data.join('\n'));
    const type = value?.type ?? event;
    if (event && type !== event) return { kind: 'stop' };
    if (type === 'response.created' || type === 'response.in_progress' || type === 'response.queued') {
      return { kind: Array.isArray(value.response?.output) && !value.response.output.length && value.response.error == null ? 'metadata' : 'stop' };
    }
    if (type === 'response.metadata' && isEmptyModerationFrame(value)) return { kind: 'metadata', moderation: true };
    if (typeof type === 'string' && (type.startsWith('response.output_') ||
      type.startsWith('response.content_part.') || type.startsWith('response.function_call_arguments.'))) return { kind: 'output' };
    const output = type === 'response.failed' && value.response?.output != null &&
      (!Array.isArray(value.response.output) || value.response.output.length > 0);
    const error = type === 'response.failed' ? value.response?.error : type === 'error' ? value.error ?? value : null;
    for (const code of [error?.code, error?.type]) {
      if (code === 'server_is_overloaded' || code === 'service_unavailable_error') return { kind: code, output, terminal: type === 'response.failed' };
    }
  } catch { /* An unknown frame may represent output, so never retry past it. */ }
  return { kind: 'stop' };
}

/** Copy at most one bounded frame while inspecting already-read bytes. Large frames
 * are skipped up to the next empty line. Nothing here buffers client delivery. */
function frameScanner(onFrame: (frame: Frame) => void) {
  const storage = new Uint8Array(MAX_BYTES);
  const decoder = new TextDecoder();
  let length = 0, lineLength = 0, carriage = false, skip = false;
  function append(chunk: Uint8Array) {
    if (skip) return;
    if (chunk.length > storage.length - length) { skip = true; length = 0; onFrame({ kind: 'stop' }); return; }
    storage.set(chunk, length);
    length += chunk.length;
  }
  return (chunk: Uint8Array) => {
    for (let from = 0; from < chunk.length;) {
      const newline = chunk.indexOf(10, from);
      const end = newline < 0 ? chunk.length : newline;
      if (end > from) {
        if (lineLength === 0) carriage = chunk[from] === 13;
        lineLength = Math.min(2, lineLength + end - from);
      }
      if (newline >= 0 && (lineLength === 0 || (lineLength === 1 && carriage))) {
        if (!skip && length) onFrame(frameKind(decoder.decode(storage.subarray(0, length))));
        length = 0;
        skip = false;
      } else {
        append(chunk.subarray(from, newline < 0 ? end : end + 1));
      }
      if (newline < 0) break;
      lineLength = 0;
      from = end + 1;
    }
  };
}

type Options = { maxWaitMs?: number; requireFailedEvent?: boolean; onOverload?: (code: CodexSseOverload) => void };

/** Observe throughout delivery. Only the bounded peek can authorize a replay;
 * the forwarding stream owns the reader, including any pending read. */
export async function inspectCodexSse(response: Response, options: Options = {}): Promise<{ response: Response; overload: CodexSseOverload | null }> {
  const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (response.status !== 200 || response.body === null) {
    return { response, overload: null };
  }
  const reader = response.body.getReader();
  const prefix: Uint8Array[] = [];
  // Some Responses streams have generic or absent MIME metadata. Inspect their
  // frames during delivery, but only known streaming media may authorize a replay.
  let mayReplay = mediaType === 'text/event-stream' || mediaType === 'text/plain';
  let bytes = 0, ended = false, seenOverload = false;
  let overload: CodexSseOverload | null = null;
  let pending: ReturnType<typeof reader.read> | undefined;
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;
  const deadline = performance.now() + maxWaitMs;
  const feed = frameScanner(({ kind, output, terminal, moderation }) => {
    if (kind === 'metadata' && (!moderation || options.requireFailedEvent)) return;
    if (kind === 'server_is_overloaded' || kind === 'service_unavailable_error') {
      if (!seenOverload) {
        seenOverload = true;
        try { options.onOverload?.(kind); } catch { /* Diagnostics cannot change delivery. */ }
      }
      if (mayReplay && !output && performance.now() < deadline) {
        if (options.requireFailedEvent && !terminal) return;
        overload = kind;
      }
    } else if (options.requireFailedEvent) {
      // If the same read contains non-metadata after a terminal error, it is ambiguous.
      overload = null;
    }
    mayReplay = false;
  });
  const scan = (chunk: Uint8Array) => { if (!seenOverload || (options.requireFailedEvent && (mayReplay || overload !== null))) feed(chunk); };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const wait = mayReplay ? new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), maxWaitMs); }) : null;
  try {
    while (mayReplay && prefix.length < MAX_CHUNKS && bytes < MAX_BYTES && performance.now() < deadline) {
      pending = reader.read();
      const chunk = await Promise.race([pending, wait!]);
      if (chunk === null) break;
      pending = undefined;
      if (chunk.done) { ended = true; break; }
      prefix.push(chunk.value);
      bytes += chunk.value.byteLength;
      if (bytes > MAX_BYTES) mayReplay = false;
      scan(chunk.value);
    }
  } catch { /* Delivery propagates the same reader error after any retained bytes. */ }
  finally { clearTimeout(timeout); }
  mayReplay = false;
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (index < prefix.length) {
          controller.enqueue(prefix[index]!);
          prefix[index++] = new Uint8Array(0);
          return;
        }
        const next = ended ? { done: true } as const : await (pending ?? reader.read());
        pending = undefined;
        if (next.done) { reader.releaseLock(); controller.close(); }
        else { scan(next.value); controller.enqueue(next.value); }
      } catch (error) {
        reader.releaseLock();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally { reader.releaseLock(); }
    },
  }, { highWaterMark: 0 });
  return { response: new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }), overload };
}

/** A rejected first attempt must not replay server-side tools or reuse account-bound state. */
export function canReplayCodexResponses(body: Uint8Array, endpoint: string, requireStreaming = false): boolean {
  if (!endpoint.endsWith('/v1/responses')) return false;
  try {
    const value = JSON.parse(new TextDecoder().decode(body));
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
      (!requireStreaming || value.stream === true) && value.previous_response_id == null && value.conversation == null && value.store === false &&
      value.background !== true && (value.tools == null ||
        (Array.isArray(value.tools) && value.tools.every((tool: { type?: string } | null) => tool?.type === 'function')));
  } catch { return false; }
}
