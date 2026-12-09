const MAX_BYTES = 16 * 1024;
const MAX_CHUNKS = 32;
const MAX_WAIT_MS = 300;

export type CodexSseOverload = 'server_is_overloaded' | 'service_unavailable_error';

function frameKind(frame: string): 'metadata' | 'stop' | CodexSseOverload {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (!data.length) return !event && frame.split(/\r?\n/).every(line => line.startsWith(':')) ? 'metadata' : 'stop';
  try {
    const value = JSON.parse(data.join('\n'));
    const type = value?.type ?? event;
    if (event && type !== event) return 'stop';
    if (type === 'response.created' || type === 'response.in_progress' || type === 'response.queued') {
      return Array.isArray(value.response?.output) && !value.response.output.length && value.response.error == null ? 'metadata' : 'stop';
    }
    if (type === 'response.failed' && value.response?.output != null &&
      (!Array.isArray(value.response.output) || value.response.output.length > 0)) return 'stop';
    const error = type === 'response.failed' ? value.response?.error : type === 'error' ? value.error ?? value : null;
    for (const code of [error?.code, error?.type]) {
      if (code === 'server_is_overloaded' || code === 'service_unavailable_error') return code;
    }
  } catch { /* An unknown frame may represent output, so never retry past it. */ }
  return 'stop';
}

/** Peek at a bounded prefix. The replay stream owns the original reader, including any pending read. */
export async function inspectCodexSse(response: Response, maxWaitMs = MAX_WAIT_MS): Promise<{ response: Response; overload: CodexSseOverload | null }> {
  if (response.status !== 200 || response.body === null || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') {
    return { response, overload: null };
  }
  const reader = response.body.getReader();
  const prefix: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let bytes = 0, text = '', ended = false;
  let overload: CodexSseOverload | null = null;
  let pending: ReturnType<typeof reader.read> | undefined;
  const deadline = performance.now() + maxWaitMs;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), maxWaitMs); });
  try {
    peek: while (prefix.length < MAX_CHUNKS && bytes < MAX_BYTES && performance.now() < deadline) {
      pending = reader.read();
      const chunk = await Promise.race([pending, wait]);
      if (chunk === null) break;
      pending = undefined;
      if (chunk.done) { ended = true; break; }
      prefix.push(chunk.value);
      const n = Math.min(chunk.value.byteLength, MAX_BYTES - bytes);
      bytes += n;
      if (performance.now() >= deadline) break;
      text += decoder.decode(chunk.value.subarray(0, n), { stream: true });
      let sep: RegExpExecArray | null;
      while ((sep = /\r?\n\r?\n/.exec(text)) !== null) {
        const frame = text.slice(0, sep.index);
        text = text.slice(sep.index + sep[0].length);
        if (!frame) continue;
        const kind = frameKind(frame);
        if (kind === 'metadata') continue;
        if (kind !== 'stop') overload = kind;
        break peek;
      }
    }
  } catch { /* Replay delivers the same reader error after any retained bytes. */ }
  finally { clearTimeout(timeout); }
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
        else controller.enqueue(next.value);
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
export function canReplayCodexResponses(body: Uint8Array, endpoint: string): boolean {
  if (!endpoint.endsWith('/v1/responses')) return false;
  try {
    const value = JSON.parse(new TextDecoder().decode(body));
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
      value.previous_response_id == null && value.conversation == null && value.store === false &&
      value.background !== true && (value.tools == null ||
        (Array.isArray(value.tools) && value.tools.every((tool: { type?: string } | null) => tool?.type === 'function')));
  } catch { return false; }
}
