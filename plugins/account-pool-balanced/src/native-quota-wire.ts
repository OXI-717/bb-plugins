import {z} from 'zod';
import {accountCapSchema} from './contracts.js';
import {NATIVE_MODEL_GROUPS,nativeModelGroupSchema,reportedGroupOf} from './native-model-groups.js';

export const nativeQuotaMaxAgeMs = 5 * 60_000;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const nativeQuotaTargetSchema = z.object({hostId:id, executorId:id, accountId:id}).strict();
/** One measurement. `reading` is the permit of this very measurement, see NativeSessions.readQuota. */
export const nativeQuotaRequestSchema = nativeQuotaTargetSchema.extend({reading:z.uuid()});
export type NativeQuotaRequest = z.infer<typeof nativeQuotaRequestSchema>;
export const nativeQuotaRowSchema = z.object({
  group: z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/u),
  window: z.enum(['fiveHour','weekly']),
  remainingPercent: z.number().min(0).max(100),
  resetAt: z.number().int().positive().max(8_640_000_000_000_000),
}).strict();
export const nativeQuotaViewSchema = z.object({
  observedAt: z.number().int().positive().max(8_640_000_000_000_000),
  rows: z.array(nativeQuotaRowSchema).min(1).max(128),
}).strict();
export const nativeQuotaReportSchema = nativeQuotaTargetSchema.extend(nativeQuotaViewSchema.shape).extend({
  schema: z.literal('oxi/native-account-quota/1'),
}).strict().refine(report => report.rows.every(row => row.resetAt > report.observedAt)
  && new Set(report.rows.map(row => JSON.stringify([row.group,row.window]))).size === report.rows.length
  && new Set(report.rows.map(row => row.window)).size === 2);

/** Why there is no report from an account. Fixed words only: the client's own text never leaves the machine. */
export const nativeQuotaReasonSchema = z.enum([
  'unsupported-machine', 'launcher-missing', 'launcher-outdated', 'profile-missing', 'guard-denied', 'guard-unanswered',
  'admission-failed', 'client-failed', 'client-timeout', 'report-unreadable',
]);
export type NativeQuotaReason = z.infer<typeof nativeQuotaReasonSchema>;
export const nativeQuotaAnswerSchema = z.union([nativeQuotaReportSchema, z.object({failure: nativeQuotaReasonSchema}).strict()]);
export type NativeQuotaAnswer = z.infer<typeof nativeQuotaAnswerSchema>;

export type NativeQuotaTarget = z.infer<typeof nativeQuotaTargetSchema>;
export type NativeQuotaView = z.infer<typeof nativeQuotaViewSchema>;

export const nativeQuotaErrorSchema = z.enum(['collection-failed', 'invalid-report']);
export const nativeQuotaStatusSchema = z.object({
  observedAt: nativeQuotaViewSchema.shape.observedAt.nullable(),
  stale: z.boolean(),
  error: z.union([nativeQuotaErrorSchema, z.literal('storage-unavailable')]).nullable(),
  /** With `collection-failed`, when it is known. Unknown again after a restart until the next attempt. */
  reason: nativeQuotaReasonSchema.optional(),
}).strict();
export type NativeQuotaError = z.infer<typeof nativeQuotaErrorSchema>;

/** One quota window as the other providers report it: the share used, not the rest. */
export const nativeQuotaWindowSchema = z.object({
  /** Google measures several model groups. This is the one closest to closing the window. */
  utilization: z.number().min(0).max(1),
  resetAt: nativeQuotaRowSchema.shape.resetAt,
  observedAt: nativeQuotaViewSchema.shape.observedAt,
  /** The measurement is too old, or the window has been reset since. */
  stale: z.boolean(),
  /** Share that ordinary sessions may use now; null while the account has no cap. */
  limit: z.number().min(0).max(1).nullable(),
  /** The model group the numbers above belong to. */
  group: nativeQuotaRowSchema.shape.group.optional(),
  /** Every model group in this window. `closed`: this one holds new sessions back now. */
  groups: z.array(z.object({
    group: nativeQuotaRowSchema.shape.group,
    utilization: z.number().min(0).max(1),
    /** Null: nobody has used this group since its last reset, so its window has not begun. */
    resetAt: nativeQuotaRowSchema.shape.resetAt.nullable(),
    closed: z.boolean(),
    /** The share allowed to this group now. It differs from `limit` above when the groups reset at different times. */
    limit: z.number().min(0).max(1).nullable().optional(),
  }).strict()).max(128).optional(),
}).strict();
/** Null for a window that was never measured. */
export const nativeQuotaWindowsSchema = z.object({
  fiveHour: nativeQuotaWindowSchema.nullable(),
  weekly: nativeQuotaWindowSchema.nullable(),
}).strict();
export type NativeQuotaWindows = z.infer<typeof nativeQuotaWindowsSchema>;

/** May the account start an ordinary session now? One answer; clients show it and calculate nothing.
 * `reserve-only`: the cap is reached, only its priority threads start. Without a time the cap is zero: always so.
 * `exhausted`: no quota is left for anyone.
 * `schedule`: outside the hours the owner gave the account; nobody starts until `opensAt`.
 * `slots-full`: quota is there, but no slot is free.
 * `quota-unknown`: sessions start, although no other account with fresh quota was available. */
export const nativeAdmissionStateSchema = z.enum(['open', 'reserve-only', 'exhausted', 'schedule', 'quota-unknown', 'slots-full']);
const groupAdmissionSchema = z.object({
  group: nativeModelGroupSchema,
  state: nativeAdmissionStateSchema,
  opensAt: z.number().int().positive().nullable(),
}).strict();
export const nativeAccountAdmissionSchema = z.object({
  state: nativeAdmissionStateSchema,
  /** When ordinary sessions can start again by the clock; null if they can now or if no time is known. */
  opensAt: z.number().int().positive().nullable(),
  /** The model group and window that keep the account closed until then; null if none does. */
  closedBy: z.object({group: nativeQuotaRowSchema.shape.group, window: nativeQuotaRowSchema.shape.window}).strict().nullable().optional(),
  /** The group of models the chat uses: the answer above is about this one alone. Absent for the account as such. */
  group: nativeModelGroupSchema.optional(),
  /** The answer for each group of models; absent while a fresh reading does not tell them apart. */
  groups: z.array(groupAdmissionSchema).max(2).optional(),
}).strict();
export type NativeAdmissionState = z.infer<typeof nativeAdmissionStateSchema>;
export type NativeAccountAdmission = z.infer<typeof nativeAccountAdmissionSchema>;

const groupScaleSchema = nativeQuotaWindowSchema.shape.groups.unwrap().element.omit({group: true});
/** One group of models with both of its windows, and whether chats that use it can start. */
export const nativeGroupQuotaSchema = z.object({
  /** As the official client calls it. */
  name: nativeQuotaRowSchema.shape.group,
  group: nativeModelGroupSchema.optional(),
  state: nativeAdmissionStateSchema.optional(),
  opensAt: nativeAccountAdmissionSchema.shape.opensAt.optional(),
  /** `resetAt: null`: the window has not begun, all of it is free. */
  fiveHour: groupScaleSchema.nullable(),
  weekly: groupScaleSchema.nullable(),
}).strict();
export type NativeGroupQuota = z.infer<typeof nativeGroupQuotaSchema>;
/** The groups of an account in a fixed order. Empty while the windows do not tell them apart. */
export function nativeGroupQuotas(windows: NativeQuotaWindows | undefined, admission: NativeAccountAdmission | undefined): NativeGroupQuota[] {
  const place = (name: string) => { const known = reportedGroupOf(name); return known ? NATIVE_MODEL_GROUPS.indexOf(known) : NATIVE_MODEL_GROUPS.length; };
  const names = [...new Set([...windows?.fiveHour?.groups ?? [], ...windows?.weekly?.groups ?? []].map(entry => entry.group))].sort((a, b) => place(a) - place(b));
  return names.map(name => {
    const scale = (window: 'fiveHour' | 'weekly') => {
      const found = windows?.[window]?.groups?.find(entry => entry.group === name);
      if (!found) return null;
      const {group: _name, ...rest} = found;
      return rest;
    };
    const group = reportedGroupOf(name), judged = admission?.groups?.find(entry => entry.group === group);
    return {name, ...(group ? {group} : {}), ...(judged ? {state: judged.state, opensAt: judged.opensAt} : {}), fiveHour: scale('fiveHour'), weekly: scale('weekly')};
  });
}

/** The spending cap, the same record as for other providers. Null: no cap. */
export const nativeAccountCapSchema = accountCapSchema;

/** What an Antigravity account cannot have, with one short reason. The official client talks to Google itself. */
export const NATIVE_UNAVAILABLE_TEXT = {
  requests: 'Запросы идут из официального клиента Google мимо Pooler, их число неизвестно.',
  modelRules: 'Модель выбирает официальный клиент Google, Pooler не может её ограничить.',
  proxy: 'Прокси работает только для аккаунта на машине сервера Pooler.',
  browser: 'Вход держит официальный клиент Google, отдельного браузера у этого аккаунта нет.',
} as const;
