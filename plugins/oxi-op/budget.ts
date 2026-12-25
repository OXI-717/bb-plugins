import {budgetRefusal, type Available} from './errors.js';
import type {Cost} from './upstream.js';

type Storage = {get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void>; delete(key: string): Promise<void>};
type Row = {calls: Map<number, number>; reserved: number};
export type Limits = {soft: number; hard: number};
/** For all projects together: the last `reserve` calls below `hard` are only for manual emergencies. */
export type TotalLimits = {hard: number; reserve: number};
export type State = 'ok' | 'warning' | 'reserve' | 'exceeded';

const minuteMs = 60_000;
const windowMinutes = 24 * 60;
const indexKey = 'upstream-calls';
const rowKey = (projectId: string) => indexKey + ':' + encodeURIComponent(projectId);
export const budgetState = (used: number, {soft, hard, reserve = 0}: Limits & Partial<TotalLimits>): State =>
    hard > 0 && used >= hard ? 'exceeded' : hard > 0 && used >= hard - reserve ? 'reserve' : soft > 0 && used >= soft ? 'warning' : 'ok';
/** What `calls` made or set aside leave of the shared limit. A reserve above the limit takes all of it. */
export const totalAvailable = (calls: number, {hard, reserve}: TotalLimits) => ({
    normal: hard ? Math.max(0, hard - reserve - calls) : Infinity,
    emergency: hard ? Math.max(0, hard - calls) : Infinity,
});

/**
 * How many times each project made op contact 1Password during the last 24 hours. Only a number per
 * minute is stored, so a restart does not reset it and nothing tells which key was read.
 */
export function createBudget(storage: Storage) {
    const rows = new Map<string, Row>();
    let loading: Promise<void> | undefined;
    let writes = Promise.resolve();
    const rowOf = (projectId: string) => {
        const row = rows.get(projectId) ?? {calls: new Map(), reserved: 0};
        rows.set(projectId, row);
        return row;
    };
    const now = () => Math.floor(Date.now() / minuteMs);
    function used(row: Row) {
        const current = now();
        let total = 0;
        for (const [minute, calls] of row.calls) {
            // A whole minute is kept until its last second has left the window.
            if (minute < current - windowMinutes) row.calls.delete(minute);
            else total += calls;
        }
        return total;
    }
    const load = () => loading ??= (async () => {
        const known = await storage.get<string[]>(indexKey) ?? [];
        const active: string[] = [];
        for (const projectId of known) {
            const saved = await storage.get<[number, number][]>(rowKey(projectId)) ?? [];
            const row = rowOf(projectId);
            // A minute from the future comes from a clock that was wrong; it must not stay forever.
            for (const [minute, calls] of saved) {
                const at = Math.min(minute, now());
                row.calls.set(at, (row.calls.get(at) ?? 0) + calls);
            }
            if (used(row)) active.push(projectId);
            else {
                rows.delete(projectId);
                await storage.delete(rowKey(projectId));
            }
        }
        if (active.length !== known.length) await storage.set(indexKey, active);
    })().catch(error => {
        rows.clear();
        loading = undefined;
        throw error;
    });
    function save(projectId: string, first: boolean) {
        const work = writes.then(async () => {
            if (first) await storage.set(indexKey, [...rows].filter(([, row]) => row.calls.size).map(([id]) => id));
            await storage.set(rowKey(projectId), [...rowOf(projectId).calls]);
        });
        writes = work.catch(() => {});
        return work;
    }
    const usage = (projectId: string) => ({
        project: used(rows.get(projectId) ?? {calls: new Map(), reserved: 0}),
        total: [...rows.values()].reduce((sum, row) => sum + used(row), 0),
        reserved: [...rows.values()].reduce((sum, row) => sum + row.reserved, 0),
    });
    return {
        async usage(projectId: string) {
            await load();
            return usage(projectId);
        },
        /**
         * Set calls aside before the work starts, so parallel commands cannot spend the same ones.
         * Fewer than `least` available calls refuse the work; between the two, the work itself must
         * keep to what was granted. Both the limit of the project and the shared one apply, and calls
         * set aside by work that still runs count in both. Only `emergency` work gets the reserve.
         */
        async reserve({projectId, most, least, unrefused}: Cost, {hard}: Limits, total: TotalLimits, emergency = false) {
            await load();
            const row = rowOf(projectId);
            const all = usage(projectId);
            const shared = totalAvailable(all.total + all.reserved, total);
            const available: Available = {
                ...(hard ? {project: Math.max(0, hard - all.project - row.reserved)} : {}),
                ...(total.hard ? {account: shared.emergency} : {}),
            };
            const granted = unrefused ? most : Math.min(most, available.project ?? Infinity, emergency ? shared.emergency : shared.normal);
            if (granted < least) throw budgetRefusal(least, available);
            row.reserved += granted;
            return {
                granted,
                available,
                async settle(calls: number) {
                    row.reserved -= granted;
                    if (!calls) return;
                    const first = !row.calls.size;
                    const minute = now();
                    row.calls.set(minute, (row.calls.get(minute) ?? 0) + calls);
                    await save(projectId, first);
                },
            };
        },
    };
}
