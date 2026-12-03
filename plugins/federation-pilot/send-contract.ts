import {z} from 'zod';
import {threadIdSchema} from './configuration.ts';

export const sendMode = z.enum(['steer','queue','auto']);
export const sendText = z.string().min(1).max(16_000).refine(text=>text.trim().length>0);
export const sendDelivery = z.enum(['sent','queued','uncertain']);
export const sendMessageInput = z.object({
  threadId:threadIdSchema,
  relayThreadId:threadIdSchema,
  text:sendText,
  mode:sendMode,
  originServerId:z.uuidv4(),
  originThreadId:threadIdSchema,
  // This controller only originates a direct first hop.
  hop:z.literal(1),
}).strict();
export type SendMessageInput = z.infer<typeof sendMessageInput>;
