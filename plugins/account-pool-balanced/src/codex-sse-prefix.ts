const MAX_BYTES = 16 * 1024;
const MAX_CHUNKS = 32;
const REPLAY_BYTES = 512 * 1024;
const REPLAY_CHUNKS = 64;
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

const preludeEvents = new Set(['response.created', 'response.in_progress', 'response.queued',
  'response.metadata', 'error', 'response.failed']);
const isOutput = (type: unknown) => typeof type === 'string' &&
  /^response\.(output_|content_part\.|function_call_arguments\.|reasoning|[a-z_]*tool_call)/.test(type);

function frameKind(frame: string, strict: boolean): Frame {
  let event: string | undefined;
  const data: string[] = [];
  const lines = frame.split(/\r?\n/).filter(line => line && line !== '\r');
  for (const line of lines) {
    if (line.startsWith('event:')) {
      if (event !== undefined) return { kind:'stop' };
      event = line.slice(6).trim();
    } else if (!line.startsWith('data:') && !line.startsWith(':')) return { kind:'stop' };
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (!data.length) return { kind: !event && lines.every(line => line.startsWith(':')) ? 'metadata' : 'stop' };
  try {
    const value = JSON.parse(data.join('\n'));
    const type = value?.type ?? event;
    if (event && type !== event) return { kind: 'stop' };
    const envelope = (keys: string[]) => Object.keys(value).every(key =>
      key === 'type' || key === 'sequence_number' || keys.includes(key));
    if (type === 'response.created' || type === 'response.in_progress' || type === 'response.queued') {
      return { kind: envelope(['response']) && Array.isArray(value.response?.output) && !value.response.output.length && value.response.error == null ? 'metadata' : 'stop' };
    }
    if (type === 'response.metadata' && isEmptyModerationFrame(value)) return { kind: 'metadata', moderation: true };
    if (isOutput(type)) return { kind: 'output' };
    const output = type === 'response.failed'
      ? !envelope(['response']) || (strict && (value.response?.output == null ||
          (value.response.status !== undefined && value.response.status !== 'failed'))) ||
        (value.response?.output != null && (!Array.isArray(value.response.output) || value.response.output.length > 0))
      : type === 'error' && !envelope(['error','code','message','param','response_id']);
    const error = type === 'response.failed' ? value.response?.error : type === 'error' ? value.error ?? value : null;
    for (const code of [error?.code, error?.type]) {
      if (code === 'server_is_overloaded' || code === 'service_unavailable_error') return { kind: code, output, terminal: type === 'response.failed' };
    }
  } catch { /* An unknown frame may represent output, so never retry past it. */ }
  return { kind: 'stop' };
}

/** Copy at most one bounded frame while inspecting already-read bytes. Large frames
 * are skipped up to the next empty line. Nothing here buffers client delivery. */
function frameScanner(strict: boolean, onFrame: (frame: Frame) => void) {
  let capacity = strict ? REPLAY_BYTES : MAX_BYTES;
  let storage = new Uint8Array(MAX_BYTES);
  const decoder = new TextDecoder();
  let length = 0, lineStart = 0, lineLength = 0, carriage = false, skip = false;
  function append(chunk: Uint8Array) {
    if (skip) return;
    if (chunk.length > capacity - length) { skip = true; length = 0; onFrame({ kind: 'stop' }); return; }
    if (length + chunk.length > storage.length) {
      const larger = new Uint8Array(Math.min(capacity, Math.max(storage.length * 2, length + chunk.length)));
      larger.set(storage.subarray(0, length));
      storage = larger;
    }
    storage.set(chunk, length);
    length += chunk.length;
  }
  return (chunk: Uint8Array, peeking: boolean) => {
    if (!peeking && capacity !== MAX_BYTES) {
      capacity = MAX_BYTES;
      if (length > capacity) { length = 0; skip = true; }
      if (storage.length > capacity) storage = storage.slice(0, capacity);
    }
    for (let from = 0; from < chunk.length;) {
      const newline = chunk.indexOf(10, from);
      const end = newline < 0 ? chunk.length : newline;
      if (end > from) {
        if (lineLength === 0) carriage = chunk[from] === 13;
        lineLength = Math.min(2, lineLength + end - from);
      }
      if (newline >= 0 && (lineLength === 0 || (lineLength === 1 && carriage))) {
        if (!skip && length) onFrame(frameKind(decoder.decode(storage.subarray(0, length)), strict));
        length = 0;
        skip = false;
      } else {
        append(chunk.subarray(from, newline < 0 ? end : end + 1));
        // Hand off immediately, even when the data line has not arrived yet.
        if (strict && peeking && !skip && newline >= 0 && storage[lineStart] === 101 /* e */) {
          const line = decoder.decode(storage.subarray(lineStart, length));
          const event = line.slice(6).trim();
          if (!line.startsWith('event:') || !preludeEvents.has(event))
            onFrame({kind: isOutput(event) ? 'output' : 'stop'});
        }
      }
      if (newline < 0) break;
      lineStart = length;
      lineLength = 0;
      from = end + 1;
    }
    return length > 0 || skip;
  };
}

type StopReason = 'mime' | 'byte_limit' | 'chunk_limit' | 'deadline' | 'output' | 'unknown_frame' | 'missing_terminal';
type Options = { maxWaitMs?: number; requireFailedEvent?: boolean; onOverload?: (code: CodexSseOverload) => void };

/** Observe throughout delivery. Only the bounded peek can authorize a replay;
 * the forwarding stream owns the reader, including any pending read. */
export async function inspectCodexSse(response: Response, options: Options = {}): Promise<{ response: Response; overload: CodexSseOverload | null; reason?: StopReason }> {
  const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (response.status !== 200 || response.body === null) {
    return { response, overload: null };
  }
  const reader = response.body.getReader();
  const prefix: Uint8Array[] = [];
  // Some Responses streams have generic or absent MIME metadata. Inspect their
  // frames during delivery, but only known streaming media may authorize a replay.
  let mayReplay = mediaType === 'text/event-stream' || mediaType === 'text/plain';
  const strict = options.requireFailedEvent === true;
  const maxBytes = strict ? REPLAY_BYTES : MAX_BYTES;
  const maxChunks = strict ? REPLAY_CHUNKS : MAX_CHUNKS;
  let reason: StopReason | undefined = mayReplay ? undefined : 'mime';
  let bytes = 0, ended = false, seenOverload = false;
  let overload: CodexSseOverload | null = null;
  let pending: ReturnType<typeof reader.read> | undefined;
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;
  const deadline = performance.now() + maxWaitMs;
  const feed = frameScanner(strict, ({ kind, output, terminal, moderation }) => {
    if (strict && overload !== null) {
      overload = null;
      reason ??= 'unknown_frame';
    }
    if (kind === 'metadata' && (!moderation || strict)) return;
    if (output || kind === 'output') reason ??= 'output';
    if (kind === 'stop' || moderation) reason ??= 'unknown_frame';
    if (kind === 'server_is_overloaded' || kind === 'service_unavailable_error') {
      if (!seenOverload) {
        seenOverload = true;
        try { options.onOverload?.(kind); } catch { /* Diagnostics cannot change delivery. */ }
      }
      if (mayReplay && !output && performance.now() < deadline) {
        if (options.requireFailedEvent && !terminal) return;
        overload = kind;
      }
    }
    mayReplay = false;
  });
  const scan = (chunk: Uint8Array) => {
    if (seenOverload && !(strict && mayReplay)) return;
    if (feed(chunk, mayReplay) && strict && overload !== null) {
      // A partial frame following the failure could already be output.
      overload = null;
      reason = 'unknown_frame';
    }
  };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const wait = mayReplay ? new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), maxWaitMs); }) : null;
  try {
    while (mayReplay && prefix.length < maxChunks && bytes < maxBytes && performance.now() < deadline) {
      pending = reader.read();
      const chunk = await Promise.race([pending, wait!]);
      if (chunk === null) { reason = 'deadline'; break; }
      pending = undefined;
      if (chunk.done) { ended = true; break; }
      prefix.push(chunk.value);
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) { reason = 'byte_limit'; mayReplay = false; }
      scan(chunk.value);
    }
  } catch { /* Delivery propagates the same reader error after any retained bytes. */ }
  finally { clearTimeout(timeout); }
  if (overload === null) reason ??= bytes >= maxBytes ? 'byte_limit' : prefix.length >= maxChunks ? 'chunk_limit' :
    performance.now() >= deadline ? 'deadline' : 'missing_terminal';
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
  return { response: new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }), overload, reason };
}

/** A rejected first attempt must not replay server-side tools or reuse account-bound state. */
export function canReplayCodexResponses(body: Uint8Array, endpoint: string, requireStreaming = false): boolean {
  if (!endpoint.endsWith('/v1/responses')) return false;
  try {
    const value = JSON.parse(new TextDecoder().decode(body));
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
      (!requireStreaming || value.stream === true) && value.previous_response_id == null && value.conversation == null && value.store === false &&
      (value.background == null || value.background === false) &&
      value.client_metadata?.['x-codex-turn-state'] == null && value.turn_state == null && (value.tools == null ||
        (Array.isArray(value.tools) && value.tools.every((tool: { type?: string } | null) => tool?.type === 'function')));
  } catch { return false; }
}

/** Only self-contained input can move between accounts. */
export function portableCodexInput(body: Uint8Array): boolean {
  try {
    const { input } = JSON.parse(new TextDecoder().decode(body));
    if (typeof input === 'string') return true;
    if (!Array.isArray(input)) return false;
    return input.every(item => item && (item.type === undefined || item.type === 'message') &&
      item.id == null && item.encrypted_content == null &&
      (typeof item.content === 'string' || (Array.isArray(item.content) &&
        item.content.every((part: {type?:string; text?:string}) =>
          (part?.type === 'input_text' || part?.type === 'output_text') && typeof part.text === 'string'))));
  } catch { return false; }
}
