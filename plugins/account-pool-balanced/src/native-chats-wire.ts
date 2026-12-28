import {z} from 'zod';
import {accountRefSchema} from './contracts.js';
import {nativeAutoMoveSchema,nativeThreadChoicesSchema} from './native-accounts.js';

export const nativeAccountChatsInputSchema=z.object({accountId:accountRefSchema}).strict();
/** One chat that stays with the account. An unknown name stays null: an identifier never takes its place. */
export const nativeAccountChatSchema=z.object({
  id:z.string().min(1).max(256),
  accountId:accountRefSchema,
  title:z.string().min(1).nullable(),
  project:z.string().min(1).nullable(),
  /** `failed`: the last turn ended with an error, whatever its reason. */
  state:z.enum(['running','failed','idle']),
  /** Messages in the queue of BB. */
  queued:z.number().int().nonnegative(),
  /** The account is switched off, or closed to this chat: its next message waits. */
  closed:z.boolean(),
  /** Where the chat can go on without its memory. */
  choices:nativeThreadChoicesSchema.shape.accounts,
  refusedTurn:nativeThreadChoicesSchema.shape.refusedTurn,
  /** What its next message does. While the account serves the chat: what it would do if the account were switched off now. */
  autoMove:nativeAutoMoveSchema.optional(),
}).strict();
export type NativeAccountChat=z.infer<typeof nativeAccountChatSchema>;
/** The latest first. Archived chats are left out. */
export const nativeAccountChatsSchema=z.object({chats:z.array(nativeAccountChatSchema)}).strict();
export type NativeAccountChats=z.infer<typeof nativeAccountChatsSchema>;
/** How many chats wait on each account that is closed to them, without those that Pooler moves with their next message. An account without such chats is left out. */
export const nativeWaitingChatsSchema=z.object({waiting:z.record(accountRefSchema,z.number().int().positive())}).strict();
export type NativeWaitingChats=z.infer<typeof nativeWaitingChatsSchema>;
