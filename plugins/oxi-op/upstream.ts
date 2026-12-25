import {listedItems} from './core.js';
import {referencedItems} from './contract.js';

type InputRoute = {projectId: string; vaultId: string; authentication?: string; operations?: {name: string; references: Record<string, string>}[]};
type Input = {route?: InputRoute; projectId?: string; budget?: number; operation?: string; keys?: Record<string, {item: string}>; steps?: {kind: string; vaultId?: string; toVaultId?: string}[]};
/**
 * `most` op calls are set aside before the work starts; with fewer than `least` it is refused.
 * `unrefused` work starts in any case, so all its calls are set aside even above a limit.
 */
export type Cost = {projectId: string; most: number; least: number; unrefused?: true};
const exactly = (calls: number) => ({most: calls, least: calls});

/** What a host call can cost the shared 1Password quota. Desktop access has no such quota. */
export function upstreamCost(method: string, input: object): Cost | undefined {
    const {route, projectId, budget, operation, keys}: Input = input;
    // Setting up agent access works with new accounts before their routes exist.
    const setup = method === 'describeScope' || method === 'activation';
    const project = route && route.authentication !== 'desktop' ? route.projectId : setup ? projectId : undefined;
    if (project === undefined) return undefined;
    const calls = () => {
        switch (method) {
            // Both adapt to what is granted: an exec may need nothing, a list stops before its items.
            case 'exec': return {most: new Set(Object.values(keys ?? {}).map(key => key.item)).size, least: 0};
            case 'listKeys': return {most: 1 + listedItems, least: 1};
            case 'serviceHealth': return exactly(budget ?? 2);
            case 'run': return exactly(referencedItems(route?.operations?.find(x => x.name === operation)?.references ?? {}));
            case 'store': return exactly(4);
            case 'verify': return exactly(8);
            case 'probeScope': return exactly(10);
            // Not a call of its own: two scope checks, two write probes and one verification.
            case 'activation': return exactly(30);
            case 'check':
            case 'describeScope': return exactly(1);
            // Counted but never refused: the synthetic item must go, and a prepared task has already
            // used up its single permission.
            case 'deleteSelftest': return {most: 3, least: 0, unrefused: true as const};
            case 'runPrepared': return {most: 1, least: 0, unrefused: true as const};
            default: return undefined;
        }
    };
    const cost = calls();
    return cost && {projectId: project, ...cost};
}

/** Vaults whose content a host call may have changed, also when its outcome is unknown. */
export function changedVaults(method: string, input: object): string[] {
    const {route, steps}: Input = input;
    switch (method) {
        case 'store':
        case 'verify':
        case 'deleteSelftest':
        case 'importFiles':
        case 'importMigrationPayload': return route ? [route.vaultId] : [];
        case 'tidy': return (steps ?? []).filter(step => step.kind !== 'same').flatMap(step => [step.vaultId, step.toVaultId]).filter(id => id !== undefined);
        default: return [];
    }
}
