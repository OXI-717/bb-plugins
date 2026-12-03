import {z} from 'zod';
import {projectIdSchema, serverIdSchema, threadIdSchema} from './configuration.ts';

export const STOP_APPROVAL_RENDERER = 'stop-approval';
export const stopApprovalTarget = z.object({
  serverId: serverIdSchema,
  projectId: projectIdSchema,
  threadId: threadIdSchema,
}).strict();
export const stopApprovalAnswer = z.object({decision:z.enum(['approve','deny'])}).strict();
