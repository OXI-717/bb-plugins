import {z} from 'zod';
import {cacheBounds} from './contract.js';
import {parseJson} from './validation.js';
import type {Limits, TotalLimits} from './budget.js';

const daily = z.number().int().min(0).max(100_000);
const overrides = z.record(z.string().min(1), z.object({soft: daily.optional(), hard: daily.optional()}).strict());
const overridesText = z.string().refine(raw => {
    try {return overrides.safeParse(JSON.parse(raw)).success;}
    catch {return false;}
}, 'Expected {"<project ID>": {"soft": 200, "hard": 300}}');
const number = (label: string, description: string, fallback: number, schema: z.ZodType<number, number>) =>
    ({type: 'number' as const, label, description, default: fallback, experimental_schema: schema});

/** Every setting has a safe default, so an installation without them keeps working. */
export const limitSettings = {
    cacheTtlSeconds: number('Reuse agent keys for (seconds)', 'How long unattended commands reuse a key kept in memory on the machine that read it. 0 reads 1Password every time.', 1800, z.number().int().min(0).max(cacheBounds.ttlSeconds)),
    cacheMaxEntries: number('Agent keys kept in memory', 'The least recently used key is dropped above this number, per machine.', 256, z.number().int().min(1).max(cacheBounds.maxEntries)),
    cacheRefreshCooldownSeconds: number('Forced refresh cooldown (seconds)', 'A command with --refresh uses the key in memory if the item was read more recently than this.', 60, z.number().int().min(0).max(cacheBounds.refreshCooldownSeconds)),
    projectDailyUpstreamSoftLimit: number('Daily op calls of one project: warning', 'Service-account calls in 24 hours that raise a warning. 0 disables it.', 200, daily),
    projectDailyUpstreamHardLimit: number('Daily op calls of one project: limit', 'Service-account calls in 24 hours after which only keys in memory work for this project. 0 disables it.', 300, daily),
    projectDailyUpstreamLimits: {type: 'string' as const, label: 'Daily limits of single projects (JSON)', description: 'Optional: {"<project ID>": {"soft": 400, "hard": 600}}. An omitted value keeps the common one.', default: '{}', experimental_multiline: true, experimental_schema: overridesText},
    totalDailyUpstreamWarningLimit: number('Daily op calls of all projects: warning', 'All projects share the daily quota of the 1Password account. 0 disables the warning.', 800, daily),
    totalDailyUpstreamHardLimit: number('Daily op calls of all projects: limit', 'Service-account calls of all projects in 24 hours after which only keys in memory work. Keep it below the daily quota of the 1Password account: one call can cost more than one request. 0 disables it.', 900, daily),
    totalDailyUpstreamEmergencyReserve: number('Daily op calls kept for manual emergencies', 'The last calls below the limit of all projects, open only to a manual command with --use-emergency-reserve. At or above that limit nothing is left for ordinary commands. 0 disables the reserve.', 100, daily),
};
type Values = {cacheTtlSeconds: number; cacheMaxEntries: number; cacheRefreshCooldownSeconds: number; projectDailyUpstreamSoftLimit: number; projectDailyUpstreamHardLimit: number; projectDailyUpstreamLimits: string; totalDailyUpstreamWarningLimit: number; totalDailyUpstreamHardLimit: number; totalDailyUpstreamEmergencyReserve: number};
export const cacheSettings = (values: Values) => ({ttlSeconds: values.cacheTtlSeconds, maxEntries: values.cacheMaxEntries, refreshCooldownSeconds: values.cacheRefreshCooldownSeconds});
export const totalLimits = (values: Values): TotalLimits => ({hard: values.totalDailyUpstreamHardLimit, reserve: values.totalDailyUpstreamEmergencyReserve});
export function projectLimits(values: Values, projectId: string): Limits {
    const all = parseJson(overrides, values.projectDailyUpstreamLimits, 'projectDailyUpstreamLimits setting', ['soft', 'hard']);
    const own = Object.hasOwn(all, projectId) ? all[projectId] : {};
    return {soft: own.soft ?? values.projectDailyUpstreamSoftLimit, hard: own.hard ?? values.projectDailyUpstreamHardLimit};
}
