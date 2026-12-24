import {z} from 'zod';
/**
 * How long controller calls must keep failing before Guard journals
 * `automation_failed`. Live MacMax controller blips recover in 6–12 s while the
 * 5 s retry continues; the status view still shows every current error.
 */
export const AUTOMATION_FAILURE_CONFIRM_MS=30_000;
/** Pause before a retry while an outage may still be a blip, and whenever protection needs a hold. */
export const AUTOMATION_RETRY_MS=5_000;
const AUTOMATION_RETRY_MAX_MS=60_000;
/** The quick pace covers the confirmation window; a longer outage slows down to one attempt a minute. */
export function automationRetryDelay(failures:number):number {
 const slower=Math.max(0,failures-AUTOMATION_FAILURE_CONFIRM_MS/AUTOMATION_RETRY_MS);
 return Math.min(AUTOMATION_RETRY_MAX_MS,AUTOMATION_RETRY_MS*2**slower);
}
/** The longest rest after a routine check, so a pause made outside Guard is still noticed soon. */
export const AUTOMATION_IDLE_MAX_MS=60_000;
/** A routine `status` is followed by a rest twice as long as the check itself. */
export function automationIdleDelay(durationMs:number):number {
 if(Number.isNaN(durationMs))return 0;
 return Math.min(AUTOMATION_IDLE_MAX_MS,Math.max(0,Math.round(durationMs*2)));
}
export const automationStatusSchema=z.object({
 schema:z.literal('oxi-auto/protection-status/1'),blocked:z.boolean(),
 holds:z.array(z.object({owner:z.string().max(128),reason:z.string().max(256)})).max(64),
 restoreRevision:z.string().regex(/^[a-f0-9]{64}$/).nullable().default(null),
 recoveryPending:z.boolean(),pausedCount:z.number().int().nonnegative(),
 activeRuns:z.array(z.string().max(1024)).max(100),errors:z.array(z.string().max(1024)).max(100),legacyBlocked:z.boolean(),
 pendingRestore:z.array(z.object({id:z.string(),projectId:z.string(),name:z.string(),phase:z.enum(['pending','paused','failed','conflict'])})).max(128).default([]),
}).strict();
export const automationInputSchema=z.object({
 action:z.enum(['status','hold','release','pause','resume']),
 instanceId:z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
 executable:z.string().min(1).max(1024),restoreRevision:z.string().regex(/^[a-f0-9]{64}$/).nullable().default(null),reviewed:z.boolean().default(false),schedulesOnly:z.boolean().default(false),
}).strict();
export type AutomationStatus=z.infer<typeof automationStatusSchema>;
export type AutomationAction=z.infer<typeof automationInputSchema>['action'];
/** Why the controller refused an action. Its own text may name schedules or paths, so only a code leaves its machine. */
export const automationRefusalSchema=z.object({
 schema:z.literal('bb-vpn-guard/automation-refusal/1'),
 code:z.enum(['snapshot_changed','hold_active','recovery_incomplete','identity_unconfirmed','busy','preflight_blocked','journal_invalid','other']),
}).strict();
export type AutomationRefusal=z.infer<typeof automationRefusalSchema>;
export const automationReplySchema=z.union([automationStatusSchema,automationRefusalSchema]);
/**
 * How long one controller command may run. The controller bounds its own work
 * (20 s for a hold, 60 s for a resume), then still finishes its last BB calls,
 * saves its progress or rolls back; stopping it earlier loses that progress.
 */
export const AUTOMATION_COMMAND_LIMIT_MS:Record<AutomationAction,number>={status:90_000,hold:75_000,pause:75_000,release:30_000,resume:150_000};
/** The call outlives its command, so the host always reports how the command ended. */
export const automationCallLimitMs=(action:AutomationAction)=>AUTOMATION_COMMAND_LIMIT_MS[action]+5_000;
/** A hold or an explicit pause is protection itself: once started it runs to its end. */
export const automationYields=(action:AutomationAction)=>action!=='hold'&&action!=='pause';
