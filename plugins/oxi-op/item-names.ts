/** What `op item list` says about an item, as far as it tells whether the item has changed. */
export type ItemRevision = {id: string; version: number; updated_at: string};
/** Field names of the items of one vault as one service account saw them. */
export type ItemNames = {
    recall(revision: ItemRevision): string[] | undefined;
    keep(revision: ItemRevision, fields: string[]): void;
    /** Forget the items that are no longer in the vault. */
    retainOnly(ids: Set<string>): void;
};
export type Selection = {projectId?: string; vaultId?: string};
export type Owner = {projectId: string; vaultId: string};
type Known = Owner & ItemRevision & {scope: string; fields: string[]; expiresAt: number};

// Ten full lists. The time starts again with every use: a list is requested a few times a day, and
// each one asks 1Password for the versions, so age alone does not make a name wrong.
export const itemNameLimits = {items: 2000, keptMs: 24 * 60 * 60_000};

export const matches = (owner: Owner, {projectId, vaultId}: Selection) =>
    (projectId === undefined || owner.projectId === projectId) && (vaultId === undefined || owner.vaultId === vaultId);

/** Item IDs, versions, dates and field names, in the memory of this process only. Never a value. */
export function createItemNames(onEmpty: () => void) {
    // In order of use, so the first entry is both the least recently used and the first to expire.
    const known = new Map<string, Known>();
    const readers = new Set<Owner>();
    let timer: ReturnType<typeof setTimeout> | undefined;

    function forget(keys: string[]) {
        const before = known.size;
        for (const key of keys) known.delete(key);
        if (!before || known.size) return;
        clearTimeout(timer);
        timer = undefined;
        onEmpty();
    }
    function schedule() {
        const first = known.values().next().value;
        if (timer || !first) return;
        timer = setTimeout(() => {
            timer = undefined;
            forget([...known].filter(([, item]) => item.expiresAt <= Date.now()).map(([key]) => key));
            schedule();
        }, Math.max(1, first.expiresAt - Date.now()));
        timer.unref?.();
    }
    function put(key: string, item: Omit<Known, 'expiresAt'>) {
        known.delete(key);
        known.set(key, {...item, expiresAt: Date.now() + itemNameLimits.keptMs});
        if (known.size > itemNameLimits.items) known.delete(known.keys().next().value!);
        schedule();
    }
    return {
        /** The names of one scope. The caller closes them when its list is complete. */
        open({projectId, vaultId}: Owner, scope: string): ItemNames & {close(): void} {
            const reader = {projectId, vaultId};
            const keyOf = (id: string) => JSON.stringify([scope, id]);
            readers.add(reader);
            return {
                recall({id, version, updated_at}) {
                    const item = known.get(keyOf(id));
                    if (item?.version !== version || item.updated_at !== updated_at) return undefined;
                    put(keyOf(id), item);
                    return item.fields;
                },
                keep({id, version, updated_at}, fields) {
                    // What was read before a reset serves its caller but may no longer be kept.
                    if (readers.has(reader)) put(keyOf(id), {projectId, vaultId, scope, id, version, updated_at, fields});
                },
                retainOnly(ids) {
                    forget([...known].filter(([, item]) => item.scope === scope && !ids.has(item.id)).map(([key]) => key));
                },
                close() {readers.delete(reader);},
            };
        },
        clear(selection: Selection = {}) {
            for (const reader of readers) if (matches(reader, selection)) readers.delete(reader);
            forget([...known].filter(([, item]) => matches(item, selection)).map(([key]) => key));
        },
        get size() {return known.size;},
    };
}
