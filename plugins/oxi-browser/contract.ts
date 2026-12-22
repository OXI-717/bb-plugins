import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
export const hostContract = defineRpcContract({
  call: {
    input: z.object({threadId:z.string().min(1).max(160), projectId:z.string().min(1).max(160), profile:z.string().min(1).max(200), tool:z.string(), args:z.record(z.string(),z.unknown())}).strict(),
    output: z.unknown(),
  },
});

// The handler gets a shorter deadline than the client, leaving time to return its result.
export function browserCallTimeout(tool: string): number {
  return tool === 'pursue' ? 140_000 : 100_000;
}
