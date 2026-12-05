import {defineRpcContract, type BbPluginApi} from '@get-bb/plugin-sdk';
import {z} from 'zod';
import {nativeCheckStoppedInputSchema, nativeCheckStoppedResultSchema} from './contracts.js';
import type {NativeSessions, NativeThreadScope, NativeStopVerifier} from './native-sessions.js';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const scope = z.object({threadId:id, projectId:id, hostId:id}).strict();
export const nativeThreadRecoveryContract = defineRpcContract({
  'native.threadRecovery': {
    input: scope,
    output: z.object({state:z.enum(['absent','active','uncertain','ambiguous']), leaseId:z.uuid().optional()}).strict(),
  },
  'native.checkThreadStopped': {
    input: scope.extend(nativeCheckStoppedInputSchema.shape),
    output: nativeCheckStoppedResultSchema,
  },
});

export function registerNativeThreadRecovery(bb:BbPluginApi, sessions:NativeSessions, verify:NativeStopVerifier) {
  async function authorize(target:NativeThreadScope, context:unknown) {
    const caller = (context as {experimental_caller?:{kind?:string}} | undefined)?.experimental_caller;
    // Browser SDK calls share the existing client boundary for native.checkStopped.
    if (caller?.kind !== 'client') throw Error('Native thread recovery requires a BB client');
    const thread = await bb.sdk.threads.get({threadId:target.threadId, include:'environment'});
    if (thread.id !== target.threadId || thread.projectId !== target.projectId || thread.providerId !== 'acp-agy' ||
        !('environment' in thread) || thread.environment?.hostId !== target.hostId)
      throw Error('Native thread recovery scope changed');
  }
  bb.rpc.register(nativeThreadRecoveryContract, {
    'native.threadRecovery': async (target, context?:unknown) => {
      await authorize(target, context);
      return sessions.threadRecovery(target);
    },
    'native.checkThreadStopped': async (target, context?:unknown) => {
      await authorize(target, context);
      return sessions.checkThreadStopped(target, target.leaseId, verify);
    },
  });
}
