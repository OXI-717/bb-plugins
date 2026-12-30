import type {BbPluginApi} from '@get-bb/plugin-sdk';

type ThreadEvents = BbPluginApi['sdk']['threads']['events'];
const types = ['client/turn/requested','turn/started','turn/input/accepted','turn/completed','system/thread/interrupted'] as const;

// Tool context supplies no turn ID. Match a bounded native request, root
// start and input acceptance. A detached approval may outlive that same root.
export async function inspectWriteOrigin(events: ThreadEvents, threadId: string, signal: AbortSignal, allowCompleted = false) {
  const rows = await events.list({threadId, signal, order:'desc', limit:'40', types});
  if (!Array.isArray(rows) || rows.length > 40) return null;
  let previous = Number.MAX_SAFE_INTEGER;
  for (const row of rows) {
    if (row?.threadId !== threadId || !Number.isSafeInteger(row.seq) || row.seq < 1 ||
        row.seq >= previous || !types.includes(row.type as typeof types[number])) return null;
    previous = row.seq;
  }
  const start = rows.find(row=>row.type === 'turn/started');
  const request = rows.find(row=>row.type === 'client/turn/requested');
  if (start?.type !== 'turn/started' || request?.type !== 'client/turn/requested' ||
      start.scope.kind !== 'turn' || start.data.parentToolCallId !== undefined ||
      request.seq >= start.seq) return null;

  const turnId = start.scope.turnId;
  const {data} = request;
  if (data.initiator !== 'user' || data.senderThreadId !== null ||
      data.originPluginId !== undefined ||
      // BB 0.52 reads a request without a label as 'unlabeled'. It names no author.
      (data.systemMessageKind !== undefined && data.systemMessageKind !== 'unlabeled') ||
      data.inputGroups !== undefined || data.retryOfRequestId !== undefined ||
      data.retryAttempt !== undefined ||
      // Only a later message authorizes an action, not the request that starts a thread.
      !(data.target.kind === 'new-turn' ||
        (data.target.kind === 'auto' && data.target.expectedTurnId === null))) return null;

  let acceptedSeq: number | undefined;
  let completedSeq: number | undefined;
  for (const row of rows) {
    if (row.seq <= start.seq) break;
    // BB records the stop request at thread scope before the daemon settles.
    if (row.type === 'system/thread/interrupted') return null;
    if (row.scope.kind !== 'turn' || row.scope.turnId !== turnId) continue;
    if (row.type === 'turn/completed') {
      if (!allowCompleted || row.data.status !== 'completed' || completedSeq !== undefined) return null;
      completedSeq = row.seq;
    }
    if (row.type === 'turn/input/accepted') {
      if (row.data.clientRequestId !== data.requestId || acceptedSeq !== undefined) return null;
      acceptedSeq = row.seq;
    }
  }
  if (acceptedSeq === undefined || (completedSeq !== undefined && acceptedSeq >= completedSeq)) return null;
  return JSON.stringify([turnId, data.requestId, request.seq, start.seq, acceptedSeq]);
}
