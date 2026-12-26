/**
 * The largest request that Pooler takes, the same through BB and in the standalone server. Anthropic
 * accepts up to 128 MB (long conversations with images and documents), and Pooler must not refuse
 * what the provider would answer.
 */
export const MAX_REQUEST_BYTES = 128 * 1024 * 1024;

export class RequestTooLarge extends Error {}

/** Refuses by the announced length first, then by what really arrives. */
export async function readRequestBody(body: AsyncIterable<Uint8Array> | null, announced: string | null | undefined): Promise<Uint8Array> {
  if (Number(announced ?? 0) > MAX_REQUEST_BYTES) throw new RequestTooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw new RequestTooLarge();
    chunks.push(chunk);
  }
  const whole = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { whole.set(chunk, offset); offset += chunk.length; }
  return whole;
}
