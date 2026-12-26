import {createHmac, randomBytes} from 'node:crypto';
import {budgetRefusal, OpError, type Available} from './errors.js';
import {keyValue, type KeyItem, type KeyReference} from './core.js';
import type {CachePolicy} from './contract.js';
import {createItemNames, matches, type ItemNames, type Selection} from './item-names.js';

export type CacheScope = {projectId: string; profile: string; hostId: string; vaultId: string; token: string};
export type CacheUsage = {hits: number; misses: number; refreshThrottled: boolean};
type Owner = {projectId: string; vaultId: string; itemKey: string};
type Entry = Owner & {field: string; value: Buffer; readAt: number; expiresAt: number};
type Flight = Owner & {fields: Set<string>; result: Promise<KeyItem>; controller: AbortController; waiters: number};
type Request = {
    scope: CacheScope;
    // Without a policy, or with one older than the last reset, every item is read directly.
    policy?: CachePolicy;
    keys: KeyReference[];
    refresh?: boolean;
    maxUpstreamCalls?: number;
    upstreamAvailable?: Available;
    fetch: (item: string, signal?: AbortSignal) => Promise<KeyItem>;
    signal: AbortSignal;
};

/**
 * Key values of unattended commands, in the memory of this process only. Nothing here is written,
 * logged or sent to the server. Values are held in buffers and overwritten when they are dropped;
 * the text that op prints and the child environment remain ordinary short-lived strings.
 * Field names for key lists are kept next to the values, for the same scopes and with the same resets.
 */
export function createKeyCache(onEmpty: () => void = () => {}) {
    const fingerprintKey = randomBytes(32);
    // In order of use: the first entry is the least recently used one.
    const entries = new Map<string, Entry>();
    const flights = new Map<string, Flight>();
    const epochs = new Map<string, number>();
    const counters = new Map<string, {hits: number; misses: number; evictions: number}>();
    let instance: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const released = () => {if (!entries.size && !names.size) onEmpty();};
    const names = createItemNames(released);
    const lists = new Map<string, Promise<void>>();

    const scopeOf = ({projectId, profile, hostId, vaultId, token}: CacheScope) =>
        [projectId, profile, hostId, vaultId, createHmac('sha256', fingerprintKey).update(token).digest('hex')];
    const countersOf = (projectId: string) => {
        const found = counters.get(projectId) ?? {hits: 0, misses: 0, evictions: 0};
        counters.set(projectId, found);
        return found;
    };
    const entryKey = (itemKey: string, field: string) => JSON.stringify([itemKey, field]);
    // A wall clock that moved back must not extend an entry.
    const fresh = (entry: Entry | undefined): entry is Entry => {
        const now = Date.now();
        return !!entry && entry.readAt <= now && now < entry.expiresAt;
    };
    function drop(key: string) {
        const entry = entries.get(key);
        if (!entry) return;
        entry.value.fill(0);
        entries.delete(key);
        if (entries.size) return;
        clearTimeout(timer);
        timer = undefined;
        released();
    }
    // Expired values are overwritten on time, without waiting for another command.
    function schedule() {
        if (timer || !entries.size) return;
        const next = Math.min(...[...entries.values()].map(entry => entry.expiresAt));
        timer = setTimeout(() => {
            timer = undefined;
            for (const [key, entry] of entries) if (!fresh(entry)) drop(key);
            schedule();
        }, Math.max(1, next - Date.now()));
        timer.unref?.();
    }
    function clear(selection: Selection = {}) {
        let cleared = 0;
        // A read that is still running serves its callers but may no longer be kept.
        for (const [key, flight] of flights) if (matches(flight, selection)) flights.delete(key);
        for (const [key, entry] of entries) if (matches(entry, selection)) {
            drop(key);
            cleared++;
        }
        names.clear(selection);
        return cleared;
    }
    /** Drop what the server has retired. False means that this call itself is the outdated one. */
    function adopt(policy: CachePolicy, vaultId: string) {
        if (policy.instance !== instance) {
            clear();
            epochs.clear();
            instance = policy.instance;
        }
        const known = epochs.get(vaultId) ?? policy.epoch;
        if (policy.epoch > known) clear({vaultId});
        epochs.set(vaultId, Math.max(policy.epoch, known));
        return policy.epoch >= known;
    }
    function keep(flight: Flight, item: KeyItem, policy: CachePolicy) {
        const readAt = Date.now();
        const related = [...entries.values()].filter(entry => entry.itemKey === flight.itemKey).map(entry => entry.field);
        // One read renews every known field of the item, so a rotated pair never mixes old and new.
        for (const field of new Set([...related, ...flight.fields])) {
            const key = entryKey(flight.itemKey, field);
            let text: string | undefined;
            try {text = keyValue(item, field);} catch {/* Its reader reports the reason. */}
            const {projectId, vaultId, itemKey} = flight;
            if (text === undefined) {
                drop(key);
                continue;
            }
            const value = Buffer.alloc(Buffer.byteLength(text));
            value.write(text);
            const previous = entries.get(key);
            // Added before the old value goes, so a renewal never looks like an emptied cache.
            entries.delete(key);
            entries.set(key, {projectId, vaultId, itemKey, field, value, readAt, expiresAt: readAt + policy.ttlSeconds * 1000});
            previous?.value.fill(0);
        }
        while (entries.size > policy.maxEntries) {
            const [key, entry] = entries.entries().next().value!;
            countersOf(entry.projectId).evictions++;
            drop(key);
        }
        schedule();
    }
    /** Wait for a shared read. A caller that leaves stops op only when nobody else waits for it. */
    function join(flight: Flight, signal: AbortSignal) {
        flight.waiters++;
        const shared = new Promise<KeyItem>((resolve, reject) => {
            const leave = () => {
                flight.waiters--;
                if (flight.waiters) return reject(new OpError('cancelled', undefined, 'cancelled'));
                if (flights.get(flight.itemKey) === flight) flights.delete(flight.itemKey);
                flight.controller.abort();
            };
            const settled = () => signal.removeEventListener('abort', leave);
            flight.result.then(item => {settled(); resolve(item);}, error => {settled(); reject(error);});
            if (signal.aborted) leave();
            else signal.addEventListener('abort', leave, {once: true});
        });
        // The command may stop at an earlier key and never look at this one.
        shared.catch(() => {});
        return shared;
    }

    /** Decide for all requested keys at once what is known and what must be read. */
    function open({scope, policy, keys, refresh = false, maxUpstreamCalls = Infinity, upstreamAvailable = {project: maxUpstreamCalls}, fetch, signal}: Request) {
        const live = policy && adopt(policy, scope.vaultId) && policy.ttlSeconds > 0 ? policy : undefined;
        const owner = scopeOf(scope);
        const totals = countersOf(scope.projectId);
        const usage: CacheUsage = {hits: 0, misses: 0, refreshThrottled: false};
        const requested = new Map<string, Set<string>>();
        for (const {item, field} of keys) requested.set(item, (requested.get(item) ?? new Set()).add(field));
        const values = new Map<string, string>();
        const reads = new Map<string, Promise<KeyItem>>();
        const hit = () => {usage.hits++; totals.hits++;};

        /** Serve an item without a new read if possible. */
        function known(item: string, fields: Set<string>) {
            if (!live) return false;
            const itemKey = JSON.stringify([...owner, item]);
            const found = [...fields].map(field => entries.get(entryKey(itemKey, field)));
            if (found.every(fresh)) {
                const throttled = refresh && Date.now() - found[0].readAt < live.refreshCooldownSeconds * 1000;
                if (!refresh || throttled) {
                    for (const entry of found) {
                        const key = entryKey(itemKey, entry.field);
                        values.set(JSON.stringify([item, entry.field]), entry.value.toString());
                        entries.delete(key);
                        entries.set(key, entry);
                    }
                    usage.refreshThrottled ||= throttled;
                    hit();
                    return true;
                }
            }
            const flight = flights.get(itemKey);
            if (!flight) return false;
            for (const field of fields) flight.fields.add(field);
            reads.set(item, join(flight, signal));
            hit();
            return true;
        }
        function start(item: string, fields: Set<string>) {
            usage.misses++;
            totals.misses++;
            if (!live) return fetch(item, signal);
            const itemKey = JSON.stringify([...owner, item]);
            const controller = new AbortController();
            const result = fetch(item, controller.signal);
            const flight: Flight = {projectId: scope.projectId, vaultId: scope.vaultId, itemKey, fields: new Set(fields), result, controller, waiters: 0};
            flight.result = result.then(found => {
                if (flights.get(itemKey) === flight) keep(flight, found, live);
                return found;
            }).finally(() => {
                if (flights.get(itemKey) === flight) flights.delete(itemKey);
            });
            flights.set(itemKey, flight);
            return join(flight, signal);
        }

        const missing = [...requested].filter(([item, fields]) => !known(item, fields));
        if (missing.length > maxUpstreamCalls) throw budgetRefusal(missing.length, upstreamAvailable);
        return {
            usage,
            async read({item, field}: KeyReference) {
                const fields = requested.get(item)!;
                const saved = () => values.get(JSON.stringify([item, field]));
                // Another command may have read the item since the plan was made.
                if (saved() === undefined && !reads.has(item) && !known(item, fields)) reads.set(item, start(item, fields));
                return saved() ?? keyValue(await reads.get(item)!, field);
            },
        };
    }
    /**
     * Run a key list with the names known for its scope, or without them if nothing may be reused.
     * Lists of one scope take turns, so parallel ones do not read the same items.
     */
    async function list<Result>({scope, policy, signal, read}: {scope: CacheScope; policy?: CachePolicy; signal: AbortSignal; read: (names?: ItemNames) => Promise<Result>}) {
        if (!policy?.ttlSeconds) return read();
        const key = JSON.stringify(scopeOf(scope));
        const previous = lists.get(key);
        let finish!: () => void;
        const own = new Promise<void>(resolve => {finish = resolve;});
        // A caller that leaves the queue must not let the next one overtake the list still running.
        const turn = Promise.all([previous, own]).then(() => {if (lists.get(key) === turn) lists.delete(key);});
        lists.set(key, turn);
        try {
            if (previous) await new Promise<void>((resolve, reject) => {
                const leave = () => reject(new OpError('cancelled', undefined, 'cancelled'));
                if (signal.aborted) return leave();
                signal.addEventListener('abort', leave, {once: true});
                void previous.then(() => {signal.removeEventListener('abort', leave); resolve();});
            });
            // The policy may have become outdated while this call was waiting.
            if (!adopt(policy, scope.vaultId)) return await read();
            const known = names.open(scope, key);
            try {return await read(known);} finally {known.close();}
        } finally {finish();}
    }
    return {
        open,
        list,
        clear,
        status(projectId: string) {
            const {hits = 0, misses = 0, evictions = 0} = counters.get(projectId) ?? {};
            return {hits, misses, evictions, entriesCount: [...entries.values()].filter(entry => entry.projectId === projectId && fresh(entry)).length};
        },
        get size() {return entries.size + names.size;},
    };
}
