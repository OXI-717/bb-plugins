import {z} from 'zod';
const id=z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const nativeProbeInputSchema=z.object({accountId:id,executorId:id,hostId:id,projectId:id,model:z.string().regex(/^[A-Za-z0-9_.:/-]{1,160}$/).optional()}).strict();
export const nativeProbeResultSchema=z.object({
 accountId:id,executorId:id,hostId:id,projectId:id,model:z.string().optional(),
 status:z.enum(['not-started','runtime-unavailable','catalog-received','model-responded','verification-required','model-unavailable','provider-error','stop-unconfirmed']),
 verified:z.boolean(),observedAt:z.number(),catalog:z.array(z.string().max(160)).max(128).default([]),
}).strict().refine(v=>v.verified===(v.status==='model-responded')&&(!v.verified||(v.model!==undefined&&v.catalog.includes(v.model))));
export const nativeProbeLaunchSchema=nativeProbeInputSchema.extend({protocol:z.literal(1),token:z.string().regex(/^[A-Za-z0-9_-]{43}$/),reservationId:z.string().uuid(),deadline:z.number()}).strict();
export type NativeProbeInput=z.infer<typeof nativeProbeInputSchema>;
export type NativeProbeResult=z.infer<typeof nativeProbeResultSchema>;
export type NativeProbeLaunch=z.infer<typeof nativeProbeLaunchSchema>;

export const nativeCatalogBootIdSchema = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);

export const nativeCatalogProcessSchema = z.object({
  groupId: z.number().int().min(2).max(2_147_483_647),
  bootId: nativeCatalogBootIdSchema,
}).strict();
export type NativeCatalogProcess = z.infer<typeof nativeCatalogProcessSchema>;

export const nativeLinuxTaskProcessSchema = z.object({
  bootId: nativeCatalogBootIdSchema,
  pidNamespace: z.string().regex(/^pid:\[[1-9][0-9]{0,19}\]$/),
  controllerPid: z.number().int().min(2).max(2_147_483_647),
  unit: z.string().regex(/^oxi-agy-[a-f0-9]{32}\.service$/),
}).strict();
export type NativeLinuxTaskProcess = z.infer<typeof nativeLinuxTaskProcessSchema>;
export const nativeTaskProcessSchema = z.union([nativeCatalogProcessSchema,nativeLinuxTaskProcessSchema]);
export type NativeTaskProcess = z.infer<typeof nativeTaskProcessSchema>;

/** Host-side question about one external task lease. The claim comes from the
 * acquire header; lease, session and pool scope come from the server record. */
export const nativeExternalTaskCheckSchema = z.object({
  ...nativeLinuxTaskProcessSchema.shape,
  leaseId: z.uuid(),
  sessionId: z.uuid(),
  poolScope: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type NativeExternalTaskCheck = z.infer<typeof nativeExternalTaskCheckSchema>;

const externalKeptReasons = [
  'unsupported-host', 'receipt-missing', 'receipt-unavailable', 'receipt-untrusted', 'receipt-mismatch',
  'namespace-mismatch', 'controller-alive', 'unit-active', 'unit-substituted', 'cgroup-populated', 'host-check-failed',
] as const;
export const nativeExternalKeptReasonSchema = z.enum(externalKeptReasons);
export type NativeExternalKeptReason = z.infer<typeof nativeExternalKeptReasonSchema>;
export const nativeExternalTaskVerdictSchema = z.discriminatedUnion('verdict', [
  z.object({verdict: z.literal('stopped')}).strict(),
  z.object({verdict: z.literal('rebooted')}).strict(),
  z.object({verdict: z.literal('kept'), reason: nativeExternalKeptReasonSchema}).strict(),
]);
export type NativeExternalTaskVerdict = z.infer<typeof nativeExternalTaskVerdictSchema>;

/** Fixed classification of why an unconfirmed lease keeps its slot. */
export const nativeKeptReasonSchema = z.enum([
  ...externalKeptReasons,
  'lease-active', 'lease-not-expired', 'no-binding', 'unlock-unconfirmed', 'stop-unconfirmed',
  'host-unavailable', 'lease-changed',
]);
export type NativeKeptReason = z.infer<typeof nativeKeptReasonSchema>;
