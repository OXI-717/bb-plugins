import {z} from 'zod';

/** Why a sign-in ended. The page has a text for each: what a client prints never leaves its machine. */
export const hostLoginFailureSchema = z.enum([
  'client-missing', 'client-failed', 'cancelled', 'expired', 'declined', 'code-rejected',
  'account-not-allowed', 'no-access', 'network', 'no-answer',
]);
export type HostLoginFailure = z.infer<typeof hostLoginFailureSchema>;
/** The address does not fit. The sign-in goes on and takes another one. */
export const hostLoginRefusalSchema = z.enum(['not-address', 'other-login']);
export type HostLoginRefusal = z.infer<typeof hostLoginRefusalSchema>;

const failed = z.object({state: z.literal('failed'), reason: hostLoginFailureSchema}).strict();
const waiting = z.object({state: z.literal('waiting')}).strict();
const complete = z.object({state: z.literal('complete')}).strict();
export const hostLoginStartSchema = z.discriminatedUnion('state', [
  z.object({state: z.literal('started'), loginId: z.string().uuid(), authorizeUrl: z.string().url().max(8192), expiresAt: z.number().int()}).strict(),
  failed,
]);
export type HostLoginStart = z.infer<typeof hostLoginStartSchema>;
export const hostLoginProgressSchema = z.discriminatedUnion('state', [waiting, complete, failed]);
export type HostLoginProgress = z.infer<typeof hostLoginProgressSchema>;
export const hostLoginAnswerSchema = z.discriminatedUnion('state', [waiting, complete, failed,
  z.object({state: z.literal('refused'), reason: hostLoginRefusalSchema}).strict()]);
export type HostLoginAnswer = z.infer<typeof hostLoginAnswerSchema>;
export const hostLoginIdSchema = z.object({loginId: z.string().uuid()}).strict();
export const hostLoginSubmitSchema = hostLoginIdSchema.extend({address: z.string().min(1).max(8192)}).strict();
