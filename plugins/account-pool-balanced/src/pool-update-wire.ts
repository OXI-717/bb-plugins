import {z} from 'zod';

const modeSchema = z.enum(['drain','pause']);
export const updateInputSchema = z.object({mode:modeSchema}).strict().nullable();
const count = z.number().int().nonnegative();
export const progressSchema = z.object({
  phase:z.enum(['sessions','models','uncertain','sealed','cancelled']),
  activeBB:count, warmAGY:count, backgroundAGY:count, transportBusy:z.boolean(), uncertainAGY:count, modelRequests:count, seconds:count,
}).strict();

export const updateStateSchema = z.object({
  operationId: z.uuid(), startedAt: z.number().int().nonnegative(),
  hostId: z.string().min(1), terminalId: z.string().nullable(),
  state: z.enum(['starting', 'running', 'succeeded', 'failed', 'unknown', 'cancelled']),
  mode:modeSchema.optional(), progress:progressSchema.optional(),
  cancellable:z.boolean().optional(), cancelRequested:z.boolean().optional(),
  alreadyCurrent: z.literal(true).optional(),
}).strict();
export const updateStatusSchema = updateStateSchema.nullable();
export const updateStartSchema = z.union([
  updateStateSchema,
  z.object({error: z.enum(['server-unavailable', 'maintenance-unavailable', 'updater-unavailable'])}).strict(),
]);
export const updateCancelSchema=z.object({requested:z.boolean()}).strict();
