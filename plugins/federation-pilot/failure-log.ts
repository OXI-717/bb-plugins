export const DEFAULT_COOLDOWN_STEPS_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
export const MAX_TRACKED_SERVERS = 64;

const SERVER_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;

type Entry = {
 error: string;
 firstAt: number;
 lastEmitAt: number;
 suppressed: number;
 step: number;
};

function normalizeServerId(serverId: string): string {
 const trimmed = typeof serverId === 'string' ? serverId.trim() : '';
 return SERVER_ID_RE.test(trimmed) ? trimmed : 'unknown';
}

export function createFailureLog(deps: {
 now?: () => number;
 stepsMs?: readonly number[];
 maxServers?: number;
} = {}) {
 const now = deps.now ?? Date.now;
 const steps = deps.stepsMs && deps.stepsMs.length > 0 ? deps.stepsMs : DEFAULT_COOLDOWN_STEPS_MS;
 const maxServers = Math.max(1, Math.floor(deps.maxServers ?? MAX_TRACKED_SERVERS));
 const state = new Map<string, Entry>();

 function evictIfFull(): void {
  while (state.size >= maxServers) {
   const oldest = state.keys().next().value;
   if (oldest === undefined) break;
   state.delete(oldest);
  }
 }

 function recordFailure(serverId: string, error: string): string | null {
  const id = normalizeServerId(serverId);
  const at = now();
  const prev = state.get(id);
  if (!prev) {
   evictIfFull();
   state.set(id, { error, firstAt: at, lastEmitAt: at, suppressed: 0, step: 0 });
   return `Federation request failed (${id}): ${error}`;
  }
  if (prev.error !== error) {
   state.delete(id);
   state.set(id, { error, firstAt: at, lastEmitAt: at, suppressed: 0, step: 0 });
   return prev.suppressed > 0
    ? `Federation request failed (${id}): ${error} (prior ${prev.error}: ${prev.suppressed} suppressed)`
    : `Federation request failed (${id}): ${error}`;
  }
  const cooldown = steps[Math.min(prev.step, steps.length - 1)];
  if (at - prev.lastEmitAt < cooldown) {
   prev.suppressed += 1;
   return null;
  }
  const count = prev.suppressed;
  prev.suppressed = 0;
  prev.lastEmitAt = at;
  prev.step = Math.min(prev.step + 1, steps.length - 1);
  return count > 0
   ? `Federation request failed (${id}): ${error} (${count} suppressed)`
   : `Federation request failed (${id}): ${error}`;
 }

 function recordRecovery(serverId: string): string | null {
  const id = normalizeServerId(serverId);
  const prev = state.get(id);
  if (!prev) return null;
  state.delete(id);
  return prev.suppressed > 0
   ? `Federation connection recovered (${id}) after ${prev.error} (${prev.suppressed} suppressed)`
   : `Federation connection recovered (${id}) after ${prev.error}`;
 }

 function forget(serverId: string): void {
  state.delete(normalizeServerId(serverId));
 }

 function clear(): void {
  state.clear();
 }

 function size(): number {
  return state.size;
 }

 return { recordFailure, recordRecovery, forget, clear, size };
}
