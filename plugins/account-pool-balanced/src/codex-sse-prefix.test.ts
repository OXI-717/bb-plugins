import { describe, expect, it, vi } from 'vitest';
import { canReplayCodexResponses, inspectCodexSse } from './codex-sse-prefix.js';

const encoder = new TextEncoder();
const headers = { 'content-type': 'text/event-stream; charset=utf-8' };
const event = (type: string, value: object, nl = '\n') =>
  `event: ${type}${nl}data: ${JSON.stringify({ type, ...value })}${nl}${nl}`;
const created = event('response.created', { response: { output: [] } }, '\r\n');
const overload = event('error', { code: 'server_is_overloaded' }, '\r\n');
const failed = event('response.failed', { response: { error: { type: 'service_unavailable_error' } } });
const delta = event('response.output_text.delta', { delta: 'café' });
const stream = (...chunks: string[]) => new Response(new ReadableStream({
  start(c) { for (const chunk of chunks) c.enqueue(encoder.encode(chunk)); c.close(); },
}), { headers });

describe('Codex Responses prefix', () => {
  it.each([[overload, 'server_is_overloaded'], [failed, 'service_unavailable_error']] as const)(
    'detects allowlisted errors across split frames and preserves exact bytes',
    async (error, code) => {
      const expected = ': heartbeat\r\n\r\n' + created + error;
      const out = await inspectCodexSse(stream(expected.slice(0, 27), expected.slice(27, -2), expected.slice(-2)));
      expect(out.overload).toBe(code);
      expect(await out.response.text()).toBe(expected);
    },
  );

  it.each([delta, event('response.output_item.added', {}), event('synthetic.unknown', {}),
    event('response.created', { response: { output: [{}] } })])('does not retry after possible output', async first => {
    const out = await inspectCodexSse(stream(first + overload));
    expect(out.overload).toBeNull();
    expect(await out.response.text()).toBe(first + overload);
  });

  it('does not inspect beyond the byte cap or infer an overload from arbitrary text', async () => {
    const long = ':' + 'x'.repeat(20_000) + '\n\n' + overload;
    const arbitrary = event('error', { message: 'server_is_overloaded' });
    for (const text of [long, arbitrary]) {
      const out = await inspectCodexSse(stream(text));
      expect(out.overload).toBeNull();
      expect(await out.response.text()).toBe(text);
    }
  });

  it('hands off the pending read if the prefix deadline expires', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const out = await inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
      start(c) { source = c; c.enqueue(encoder.encode(created)); },
    }), { headers }), { maxWaitMs: 5 });
    expect(out.overload).toBeNull();
    source.enqueue(encoder.encode(overload)); source.close();
    expect(await out.response.text()).toBe(created + overload);
  });

  it.each([false, true])('observes text/plain overload eleven seconds later, with initial output: %s', async hadOutput => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const first = created + (hadOutput ? delta : '');
      const onOverload = vi.fn();
      const awaiting = inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
        start(c) { source = c; c.enqueue(encoder.encode(first)); },
      }), { headers: { 'content-type': 'text/plain; charset=utf-8' } }), { onOverload });
      await vi.advanceTimersByTimeAsync(300);
      const out = await awaiting;
      expect(out.overload).toBeNull();
      const reader = out.response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(first);
      expect(onOverload).not.toHaveBeenCalled();
      const next = reader.read();
      await vi.advanceTimersByTimeAsync(10_700);
      source.enqueue(encoder.encode(overload.slice(0, -1)));
      expect(new TextDecoder().decode((await next).value)).toBe(overload.slice(0, -1));
      expect(onOverload).not.toHaveBeenCalled();
      source.enqueue(encoder.encode(overload.slice(-1) + failed)); source.close();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(overload.slice(-1) + failed);
      expect((await reader.read()).done).toBe(true);
      expect(onOverload).toHaveBeenCalledExactlyOnceWith('server_is_overloaded');
    } finally { vi.useRealTimers(); }
  });

  it('does not classify plain text without framing and resynchronizes after a large frame', async () => {
    const onOverload = vi.fn();
    const text = '{"type":"error","code":"server_is_overloaded"}';
    const plain = await inspectCodexSse(new Response(text), { onOverload });
    expect(await plain.response.text()).toBe(text);
    expect(onOverload).not.toHaveBeenCalled();
    const huge = 'data: ' + 'x'.repeat(20_000) + '\n\n';
    const out = await inspectCodexSse(stream(huge, failed), { onOverload });
    expect(out.overload).toBeNull();
    expect(await out.response.text()).toBe(huge + failed);
    expect(onOverload).toHaveBeenCalledExactlyOnceWith('service_unavailable_error');
  });

  it('propagates a real read failure rather than recasting it as an overload', async () => {
    const out = await inspectCodexSse(new Response(new ReadableStream<Uint8Array>({
      start(c) { c.error(new Error('synthetic failure')); },
    }), { headers }));
    expect(out.overload).toBeNull();
    await expect(out.response.text()).rejects.toThrow('synthetic failure');
  });

  it('limits request replay to stateless Responses without server-side tools', () => {
    const safe = (body: object, path = '/v1/responses') => canReplayCodexResponses(encoder.encode(JSON.stringify(body)), path);
    expect(safe({ store: false, tools: [{ type: 'function' }] })).toBe(true);
    for (const opts of [{ previous_response_id: 'resp_test' }, { conversation: 'conv_test' },
      { background: true }, { tools: [{ type: 'web_search' }] }, { store: true }]) expect(safe({ store: false, ...opts })).toBe(false);
    expect(safe({})).toBe(false);
    expect(safe({ store: false }, '/v1/responses/compact')).toBe(false);
  });
});
