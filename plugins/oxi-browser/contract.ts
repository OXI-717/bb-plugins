import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { reasonNames, uploadCount, uploadLimit } from './files.ts';

const file=z.object({name:z.string().min(1).max(1000),data:z.string().max(Math.ceil(uploadLimit/3)*4)}).strict();
export const hostContract = defineRpcContract({
  call: {
    input: z.object({threadId:z.string().min(1).max(160), projectId:z.string().min(1).max(160), profile:z.string().min(1).max(200), tool:z.string(), args:z.record(z.string(),z.unknown()), closedPorts:z.array(z.number().int().min(1).max(65535)).max(200).default([]),
      files:z.array(z.union([file,z.object({own:z.string()}).strict()])).max(uploadCount).optional(),
      /** False if the thread has no storage folder. Refusals then do not send the agent there. */
      storage:z.boolean().optional()}).strict(),
    output: z.unknown(),
  },
  /** Runs on the machine of the thread, the other method on the browser host. */
  read: {
    input: z.object({storageRoot:z.string().min(1),names:z.array(z.string()).min(1).max(uploadCount)}).strict(),
    output: z.union([z.object({files:z.array(file)}).strict(),
      z.object({refused:z.object({reason:z.enum(reasonNames),index:z.number().int().min(0)}).strict()}).strict()]),
  },
});

// The handler gets a shorter deadline than the client, leaving time to return its result.
export function browserCallTimeout(tool: string): number {
  return tool === 'pursue' ? 140_000 : 100_000;
}
