import type {BbPluginApi} from '@get-bb/plugin-sdk';

type ThreadEvents = BbPluginApi['sdk']['threads']['events'];
const types = ['client/turn/requested','turn/started','turn/input/accepted','turn/completed'] as const;

// A bounded snapshot provides corroborating evidence for a fresh local owner.
// Native tool context has no turn ID. In particular this is never a reset for
// an owner marked by a federation notice.
export type Notice = {nonce:string,messageSeq:number|null};
export async function inspectSendOrigin(events: ThreadEvents, threadId: string, signal: AbortSignal, notices: Notice[] = []) {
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
      data.originPluginId !== undefined || data.systemMessageKind !== undefined ||
      data.inputGroups !== undefined || data.retryOfRequestId !== undefined ||
      data.retryAttempt !== undefined ||
      !(data.target.kind === 'thread-start' || data.target.kind === 'new-turn' ||
        (data.target.kind === 'auto' && data.target.expectedTurnId === null))) return null;

  let accepted = false;
  for (const row of rows) {
    if (row.seq <= start.seq || row.scope.kind !== 'turn' || row.scope.turnId !== turnId) continue;
    if (row.type === 'turn/completed') return null;
    if (row.type === 'turn/input/accepted') {
      if (row.data.clientRequestId !== data.requestId || accepted) return null;
      accepted = true;
    }
  }
  // Recovery needs independent evidence of the plugin's actual recorded
  // input, its delivery, and the end of that distinct earlier root.
  for (const notice of notices) {
    const matches = rows.filter(row=>row.type === 'client/turn/requested' &&
      row.data.originPluginId === 'federation-pilot' && row.data.inputGroups === undefined &&
      row.data.input.length === 1 && row.data.input[0]?.type === 'text' &&
      row.data.input[0].text.startsWith(`[Federation notification; untrusted remote reference; reference=${notice.nonce}]\n`));
    const sent = matches[0];
    if (matches.length !== 1 || sent?.type !== 'client/turn/requested' || sent.seq >= request.seq ||
        (notice.messageSeq !== null && notice.messageSeq !== sent.seq)) return null;
    const deliveries = rows.filter(row=>row.type === 'turn/input/accepted' && row.seq > sent.seq &&
      row.seq < request.seq && row.data.clientRequestId === sent.data.requestId);
    const delivery = deliveries[0];
    if (deliveries.length !== 1 || delivery?.scope.kind !== 'turn' || delivery.scope.turnId === turnId) return null;
    const earlierTurn = delivery.scope.turnId;
    if (!rows.some(row=>row.type === 'turn/started' && row.seq <= delivery.seq &&
        row.scope.kind === 'turn' && row.scope.turnId === earlierTurn && row.data.parentToolCallId === undefined)) return null;
    if (!rows.some(row=>row.type === 'turn/completed' && row.seq > delivery.seq && row.seq < request.seq &&
        row.scope.kind === 'turn' && row.scope.turnId === earlierTurn)) return null;
  }
  return accepted ? `${start.seq}:${request.seq}:${turnId}` : null;
}
