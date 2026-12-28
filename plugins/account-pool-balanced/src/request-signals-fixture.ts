/** A response body that has begun and stays open until the test ends it. */
export function remoteBody() {
  let source!: ReadableStreamDefaultController<Uint8Array>, canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { source = controller; controller.enqueue(new TextEncoder().encode("event: ping\ndata: {}\n\n")); },
    cancel() { canceled = true; },
  });
  return { stream, canceled: () => canceled, finish: () => source.close(), fail: (reason: unknown) => { try { source.error(reason); } catch { /* Already ended. */ } } };
}
