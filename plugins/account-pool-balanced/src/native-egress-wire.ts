import {z} from 'zod';

const id=z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const nativeEgressRefSchema=z.object({id,version:z.number().int().positive()}).strict();
export type NativeEgressRef=z.infer<typeof nativeEgressRefSchema>;

export const nativeAddAccountInputSchema=z.object({label:z.string().trim().min(1).max(120)}).strict();
export const nativeAddAccountResultSchema=z.discriminatedUnion('state',[
  z.object({state:z.literal('added'),accountId:id}).strict(),
  z.object({state:z.literal('refused'),code:z.enum(['label-exists','executor-limit'])}).strict(),
]);
export type NativeAddAccountResult=z.infer<typeof nativeAddAccountResultSchema>;

export const nativeEgressInputSchema=z.object({accountId:id}).strict();
export const nativeSetEgressInputSchema=z.object({accountId:id,ref:nativeEgressRefSchema.nullable()}).strict();
export const nativeEgressViewSchema=z.object({
  /** Only an account that runs on the pool server can use the pool's local address. */
  supported:z.boolean(),
  ref:nativeEgressRefSchema.nullable(),
  /** Stays the same for the account, so its launcher is pointed at it once. */
  port:z.number().int().min(1).max(65535).nullable(),
  listening:z.boolean(),
  /** Last tunnel opened through the exit since the plugin started. */
  lastConnectedAt:z.number().nullable(),
}).strict();
export type NativeEgressView=z.infer<typeof nativeEgressViewSchema>;
export const nativeSetEgressResultSchema=z.discriminatedUnion('state',[
  z.object({state:z.literal('saved'),egress:nativeEgressViewSchema}).strict(),
  z.object({state:z.literal('refused'),code:z.enum(['account-not-found','unsupported-host','account-busy','profile-unavailable','port-limit'])}).strict(),
]);
export type NativeSetEgressResult=z.infer<typeof nativeSetEgressResultSchema>;
