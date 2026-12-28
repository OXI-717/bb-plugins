import { z } from "zod";
import { linkSignals } from "./linked-signal.js";
import { CODEX_RESET_FRESH_MS, CODEX_RESET_POLL_MS, codexResetIdSchema, codexResetKindSchema, codexResetSource, type CodexResetObservation, type CodexResetStatus } from "./codex-reset-wire.js";

const STATUS_URL = "https://codex-resets.com/api/v1/status";
const CLOCK_SKEW_MS = 60_000;
const TIMEOUT_MS = 4_000;
const MAX_BYTES = 64 * 1024;

const wireDate = z.iso.datetime({ offset: true })
  .refine(value => /T\d{2}:\d{2}:\d{2}/.test(value) && Number.isFinite(Date.parse(value)))
  .transform(value => new Date(value).toISOString())
  .pipe(z.iso.datetime({ precision: 3 }));
const eventSource = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("x_post"), author: z.literal("thsottiaux"), url: z.string() }),
  z.strictObject({ type: z.literal("observed"), url: z.string().optional() }),
]);
const event = z.strictObject({
  id: codexResetIdSchema,
  reset_type: codexResetKindSchema,
  announced_at: wireDate,
  source: eventSource,
  text: z.string(),
});
const wire = z.strictObject({
  meta: z.strictObject({ api_version: z.literal("v1"), generated_at: wireDate }),
  data: z.strictObject({
    latest_reset: event.nullable(),
    scheduled_reset: event.extend({ status: z.literal("scheduled"), scheduled_for: wireDate.nullable() }).nullable(),
    active_watch: z.object({}).nullable(),
    stats: z.object({}),
  }),
});

function safeEvent(input: z.output<typeof event>) {
  return { id: input.id, resetType: input.reset_type, announcedAt: input.announced_at, source: input.source.type };
}

function isFresh(timestamp: string, now: number): boolean {
  const age = now - Date.parse(timestamp);
  return age >= -CLOCK_SKEW_MS && age < CODEX_RESET_FRESH_MS;
}

async function readJson(response: Response): Promise<unknown> {
  const body = response.body;
  if (!body) throw Error("Missing status body");
  const reader = body.getReader();
  try {
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    const length = response.headers.get("content-length");
    if (response.status !== 200 || response.redirected || mediaType !== "application/json" ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES))) throw Error("Invalid status response");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw Error("Status body too large");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class CodexResetMonitor {
  private lastKnown: CodexResetObservation | null = null;
  private failed = false;
  private running = false;

  constructor(private readonly enabled: boolean, private readonly send: typeof fetch = globalThis.fetch,
    private readonly now = Date.now, private readonly onStatus?: (data: CodexResetObservation | null) => void) {}

  snapshot(): CodexResetStatus {
    const source = codexResetSource;
    if (!this.enabled) return { source, state: "disabled" };
    if (!this.lastKnown) return { source, state: "unknown" };
    const now = this.now();
    if (this.failed || !isFresh(this.lastKnown.generatedAt, now) || !isFresh(this.lastKnown.checkedAt, now)) {
      return { source, state: "stale", lastKnown: this.lastKnown };
    }
    return { source, state: "fresh", data: this.lastKnown };
  }

  async start(signal: AbortSignal): Promise<void> {
    if (!this.enabled || signal.aborted || this.running) return;
    this.running = true;
    let pending: Promise<void> | null = null;
    const poll = () => {
      if (!pending && !signal.aborted) pending = this.poll(signal).finally(() => { pending = null; });
    };
    try {
      await new Promise<void>(resolve => {
        const timer = setInterval(poll, CODEX_RESET_POLL_MS);
        timer.unref();
        signal.addEventListener("abort", () => { clearInterval(timer); resolve(); }, { once: true });
        poll();
      });
      await pending;
    } finally {
      this.running = false;
      this.failed = true;
      this.onStatus?.(null);
    }
  }

  private async poll(lifetime: AbortSignal): Promise<void> {
    const deadline = new AbortController();
    const timeout = setTimeout(() => deadline.abort(), TIMEOUT_MS);
    const { signal, release } = linkSignals(lifetime, deadline.signal);
    try {
      const response = await this.send(STATUS_URL, {
        method: "GET", headers: { accept: "application/json" }, credentials: "omit", redirect: "error", cache: "no-store", signal,
      });
      const { data, meta } = wire.parse(await readJson(response));
      signal.throwIfAborted();
      const now = this.now();
      const generatedAt = meta.generated_at;
      if (!isFresh(generatedAt, now) || (this.lastKnown && generatedAt < this.lastKnown.generatedAt)) throw Error("Outdated status");
      if ([data.latest_reset, data.scheduled_reset].some(item => item && item.announced_at > generatedAt)) throw Error("Future announcement");
      this.lastKnown = {
        generatedAt,
        checkedAt: new Date(now).toISOString(),
        latestReset: data.latest_reset && safeEvent(data.latest_reset),
        scheduledReset: data.scheduled_reset && { ...safeEvent(data.scheduled_reset), scheduledFor: data.scheduled_reset.scheduled_for },
      };
      this.failed = false;
      this.onStatus?.(this.lastKnown);
    } catch {
      this.failed = true;
      this.onStatus?.(null);
    } finally {
      clearTimeout(timeout);
      release();
    }
  }
}
