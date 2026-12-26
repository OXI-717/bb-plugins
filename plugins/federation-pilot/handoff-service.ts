import type {RemoteConfig} from './configuration.ts';
import {handoffSourceSchema, handoffResultSchema} from './handoff-contract.ts';

type Dependencies = {
  selected(serverId: string): Promise<RemoteConfig>;
  exclusive(config: RemoteConfig, ids: string[]): Promise<void>;
  get(config: RemoteConfig, path: string): Promise<any>;
  load(operationId: string): Promise<unknown>;
};

export function createHandoffs(d: Dependencies) {
  function unavailable(): never {
    throw Error('Remote handoff creation and upload are disabled under this policy.');
  }
  return {
    /** Another plugin reads under its own rules; a direct call needs `allowAgentReads`. */
    async source(raw: unknown, fromPlugin = false) {
      const input = handoffSourceSchema.parse(raw);
      const c = await d.selected(input.serverId);
      if (!c.permissions.includes('read') || c.projectId !== input.projectId) {
        throw Error('Remote handoff source is outside the configured read scope.');
      }
      if (!fromPlugin && !c.allowAgentReads) throw Error('Agent reads are not enabled for this server.');
      const member = async () => {
        await d.exclusive(c, [input.projectId, input.threadId]);
        const thread = await d.get(c, `/api/v1/threads/${input.threadId}`);
        if (thread.id !== input.threadId || thread.projectId !== input.projectId) {
          throw Error('Source thread outside selected project');
        }
        return thread;
      };
      await member();
      const query = new URLSearchParams({limit:String(input.limit), order:input.order});
      if (input.afterSeq !== undefined) query.set('afterSeq', String(input.afterSeq));
      const events = await d.get(c, `/api/v1/threads/${input.threadId}/events?${query}`);
      if (!Array.isArray(events) || events.length > input.limit) throw Error('Invalid source event page');
      let previous = input.order === 'asc' ? (input.afterSeq ?? 0) : Infinity;
      for (const event of events) {
        if (event.threadId !== input.threadId || !Number.isSafeInteger(event.seq) || event.seq < 1 ||
            (input.order === 'asc' ? event.seq <= previous : event.seq >= previous)) {
          throw Error('Invalid source event sequence');
        }
        previous = event.seq;
      }
      const thread = await member();
      if (JSON.stringify(await d.selected(c.serverId)) !== JSON.stringify(c)) throw Error('Source connection changed');
      return {thread, events};
    },
    targets: () => [],
    options: unavailable,
    begin: unavailable,
    upload: unavailable,
    commit: unavailable,
    async status({operationId}: {operationId: string}) {
      const row = await d.load(operationId);
      const result = handoffResultSchema.parse((row as {result?: unknown} | null)?.result);
      // Old transitional records may describe an in-flight write at shutdown.
      if (result.state === 'uploading' || result.state === 'creating') result.state = 'uncertain';
      return result;
    },
  };
}
