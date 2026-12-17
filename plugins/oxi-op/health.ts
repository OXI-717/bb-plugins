import {z} from 'zod';
import type {Runner} from './core.js';
import {opJson} from './errors.js';

const resetText = /^(?:unknown|(?:[1-9]\d{0,4}|a|an) (?:seconds?|minutes?|hours?|days?) from now)$/;
const count = z.number().int().nonnegative();
const limit = z
    .object({
        type: z.enum(['token', 'account']),
        action: z.enum(['read', 'write', 'read_write']),
        limit: count,
        used: count,
        remaining: count,
        reset: z.string().regex(resetText),
    })
    .strict();
export const healthReport = z
    .object({
        available: z.union([z.literal(true), z.literal('unknown')]),
        calls: z.number().int().min(0).max(2),
        limits: z.union([z.literal('unknown'), z.array(limit).length(3)]),
    })
    .strict();

// Accept only the known English CLI table. Relative, rounded reset text is not an exact timestamp.
function parseLimits(output: string): z.infer<typeof healthReport>['limits'] {
    const [header, ...lines] = output.trim().split(/\r?\n/);
    if (header.split(/\s+/).join(' ') !== 'TYPE ACTION LIMIT USED REMAINING RESET' || lines.length !== 3) return 'unknown';
    const expected = new Set(['token read', 'token write', 'account read_write']);
    const rows = [];
    for (const line of lines) {
        const [type, action, max, used, remaining, ...tail] = line.trim().split(/\s+/);
        if (
            !expected.delete(type + ' ' + action) ||
            ![max, used, remaining].every((x) => /^\d{1,10}$/.test(x)) ||
            Number(max) !== Number(used) + Number(remaining)
        )
            return 'unknown';
        const reset = tail.join(' ');
        const row = limit.safeParse({
            type,
            action,
            limit: Number(max),
            used: Number(used),
            remaining: Number(remaining),
            reset: resetText.test(reset) ? reset : 'unknown',
        });
        if (!row.success) return 'unknown';
        rows.push(row.data);
    }
    return rows;
}

export async function serviceHealth(
    run: Runner,
    env: NodeJS.ProcessEnv,
    vault: string,
    budget: number,
    signal?: AbortSignal,
) {
    const report: z.infer<typeof healthReport> = {available: 'unknown', calls: 0, limits: 'unknown'};
    if (![1, 2].includes(budget) || signal?.aborted) return report;
    const timeout = AbortSignal.timeout(15000);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const call = (args: string[]) => {
        report.calls++;
        return run('op', args, env, undefined, abort);
    };
    try {
        if (opJson(await call(['vault', 'get', vault, '--format=json', '--cache=false']))?.id === vault)
            report.available = true;
    } catch {
        /* An unavailable vault does not establish revoked access. */
    }
    if (budget === 2 && !abort.aborted) {
        try {
            report.limits = parseLimits(await call(['service-account', 'ratelimit', '--format=human-readable']));
        } catch {
            /* Unsupported commands and provider failures stay unknown. */
        }
    }
    return report;
}
