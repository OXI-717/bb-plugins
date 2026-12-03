import {sendMessageInput, type SendMessageInput, type sendDelivery} from './send-contract.ts';
import type {z} from 'zod';

export async function requestSend(port: number, raw: SendMessageInput, signal: AbortSignal): Promise<z.infer<typeof sendDelivery>> {
  const {threadId, relayThreadId, text, mode, originServerId, originThreadId, hop} = sendMessageInput.parse(raw);
  if (threadId === relayThreadId) throw Error('Relay and target must differ');
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/threads/${threadId}/send`, {
    method:'POST', redirect:'error', signal, headers:{'content-type':'application/json'},
    body:JSON.stringify({
      input:[{type:'text', text:`Federated agent follow-up:\n\n${text}`, mentions:[]}],
      mode:mode === 'queue' ? 'queue-if-active' : mode,
      senderThreadId:relayThreadId,
      originPluginId:'federation-pilot',
      pluginSubmission:{pluginId:'federation-pilot',data:{originServerId,originThreadId,hop}},
    }),
  });
  const reader = response.body?.getReader();
  if (!reader) return 'uncertain';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if ((size += part.value.length) > 256*1024) {
        await reader.cancel();
        return 'uncertain';
      }
      chunks.push(part.value);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (response.status !== 200 || result?.ok !== true) return 'uncertain';
    if (result.delivery === 'sent' && Number.isSafeInteger(result.messageSequence) && result.messageSequence>0) return 'sent';
    if (result.delivery === 'queued' && result.queuedMessage?.threadId === threadId &&
        result.queuedMessage?.senderThreadId === relayThreadId && result.queuedMessage?.initiator === 'agent') return 'queued';
    return 'uncertain';
  } catch {
    return 'uncertain';
  } finally {
    reader.releaseLock();
  }
}
