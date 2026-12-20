import {randomUUID} from 'node:crypto';
import {setImmediate} from 'node:timers/promises';
import {z} from 'zod';
import {CodedError, errorCode, opReason, type OpFailure} from './errors.js';

type Storage = {get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void>; delete(key:string): Promise<void>; list(prefix?: string): Promise<string[]>};
type Context = {projectId: string; threadId: string; signal?: AbortSignal; notifyCompletion?: boolean};
type Receipt = {interactionId:string; mountedAt:string; lastSeenAt:string; visibleEver:boolean};
type Kind = 'approval-test' | 'automate' | 'exec' | 'overview' | 'tidy' | 'migrate' | 'connect-many' | 'connect' | 'store' | 'run' | 'inventory' | 'check' | 'verify';
type State = 'preparing' | 'awaiting-approval' | 'running' | 'completed' | 'cancelled' | 'failed' | 'needs-review' | 'interrupted';
export type ActionRecord = {id: string; instance: string; kind: Kind; label: string; profile: string; state: State; startedAt: string; updatedAt: string; approvedAt?: string; cancelReason?: string; failureCode?: string; opFailure?:OpFailure; result?: unknown; submissionState?: 'started' | 'failed'; formState?: 'not-observed' | 'mounted' | 'visible'; notification?: {projectId:string;threadId:string;state:'pending'|'delivered'|'suppressed'}};
export type Progress = (state?: 'awaiting-approval' | 'running', approved?: boolean, formState?: ActionRecord['formState'], submissionState?: ActionRecord['submissionState']) => Promise<void>;

// Persist only these metadata shapes; never persist form input or raw errors.
const results = {
    'approval-test': z.object({submitted:z.literal(true),credentialCalls:z.literal(0)}).strict(),
    migrate: z.object({results: z.array(z.object({state: z.string(), code: z.string().optional()}))}),
    tidy: z.object({results: z.array(z.object({kind: z.string(), ok: z.boolean(), code: z.string().optional(), same: z.boolean().optional(), sameUsername: z.boolean().optional()}))}),
    // Only the summary is kept; the full map is returned to the caller and never stored.
    overview: z.object({vaultTotal: z.number().int(), complete: z.boolean()}),
    exec: z.object({exitCode: z.number().int(), truncated: z.boolean(), timedOut: z.boolean().optional(), escapedProcess: z.boolean().optional()}),
    automate: z.object({projects: z.array(z.object({projectId: z.string(), state: z.enum(['configured', 'needs-review']), vaultId: z.string().optional(), recoveredTokens: z.number().int().optional(), resumed: z.boolean().optional(), stage: z.enum(['resume-scope', 'issue', 'save-tokens', 'probe-reader', 'probe-intake', 'verify-intake', 'save-routes']).optional(), reason: z.string().regex(/^[a-z0-9_-]{1,40}$/).optional()}).strict())}).strict(),
    'connect-many': z.object({projects: z.array(z.object({projectId:z.string(),state:z.enum(['configured','already-configured','needs-review']),vaultId:z.string().optional()}).strict())}).strict(),
    connect: z.object({configured: z.literal(true), projectId: z.string(), vaultId: z.string()}).strict(),
    store: z.object({itemId: z.string(), verified: z.literal(true)}).strict(),
    run: z.object({completed: z.literal(true)}).strict(),
    inventory: z.object({vaults: z.array(z.object({id: z.string(), name: z.string()}).strict())}),
    check: z.object({authorized: z.literal(true)}).strict(),
    verify: z.object({verified: z.literal(true), cleaned: z.literal(true), at: z.string().optional()}).strict(),
};
const cancelReasonSchema = z.enum(['user','timeout','request-aborted','thread-stopped','thread-deleted','plugin-disposed','server-restarted','invalid-submission']);
export function cancelledOutcome(result: {outcome: string; reason?: string}) {
    const parsed = cancelReasonSchema.safeParse(result.outcome === 'cancelled' ? result.reason : 'invalid-submission');
    return 'Cancelled' + (parsed.success ? ': ' + parsed.data : '');
}
export class OperationFailure extends Error {
    constructor(readonly code: 'credential_host_offline' | 'execution_host_offline' | 'host_status_unavailable' | 'session_host_not_allowed') {
        super(code === 'session_host_not_allowed' ? 'This session runs on a machine that is not allowed for this access profile. No key was read.' : code === 'credential_host_offline' ? 'No owner machine for 1Password approval is online. No credential request was sent.' : code === 'execution_host_offline' ? 'The execution host is offline. No operation was started.' : 'Host availability could not be verified. No credential request was sent.');
    }
}
type CompletionResult = {exitCode?:number;timedOut?:boolean;escapedProcess?:boolean;verified?:boolean;cleaned?:boolean;authorized?:boolean;complete?:boolean;projects?:{state:string}[];results?:{state?:string;ok?:boolean}[]};
function needsReview(result?:CompletionResult) {
    return result?.escapedProcess || result?.complete === false || result?.projects?.some(project=>project.state==='needs-review') ||
        result?.results?.some(item=>item.ok===false || (item.state!==undefined && !['imported','already-imported','referenced','moved','empty'].includes(item.state)));
}
export function completionText(row: ActionRecord): string {
    let status: string = row.state;
    const result = row.result as CompletionResult | undefined;
    if (row.state === 'completed') {
        status = result?.timedOut || (result?.exitCode!==undefined&&result.exitCode!==0) ? 'failed' : needsReview(result) ? 'needs-review' : 'success';
    }
    const details = [row.submissionState && 'submission='+row.submissionState, row.cancelReason && 'reason='+row.cancelReason, row.failureCode && 'code='+row.failureCode,
        result?.exitCode!==undefined&&'exitCode='+result.exitCode, result?.verified!==undefined&&'verified='+result.verified,
        result?.cleaned!==undefined&&'cleaned='+result.cleaned, result?.authorized!==undefined&&'authorized='+result.authorized].filter(Boolean).join(', ');
    return 'Oxi Op: '+status+'. Операция: '+row.id+' ('+row.kind+'). '+(row.approvedAt?'Карточка подтверждена. ':row.formState==='not-observed'?'Показ формы не зарегистрирован; причина доставки неизвестна. ':row.formState==='mounted'?'Форма загружена, видимость не подтверждена. ':row.formState==='visible'?'Показ формы зарегистрирован; сервер не подтвердил отправку. ':'Отправка карточки не зарегистрирована. ')+(details?details+'. ':'')+'Подтверждение карточки само по себе не означает успех операции. Результат сохранён в oxi_op_history. Не повторяйте операцию автоматически. Это сообщение с результатом, а не новое поручение. Секретов и вывода команды здесь нет.';
}
const day = 86_400_000;
const maintenanceKey = 'journal:maintenance:v1';
const scope = (ctx:Context) => encodeURIComponent(ctx.projectId) + ':' + encodeURIComponent(ctx.threadId) + ':';
const latest = (keys:string[]) => keys.sort().slice(-30);
const expired = (row:ActionRecord, cutoff:number) =>
    ['completed','cancelled','failed'].includes(row.state) && Date.parse(row.updatedAt) <= cutoff &&
    !needsReview(row.result as CompletionResult | undefined) &&
    (!row.notification || ['delivered','suppressed'].includes(row.notification.state));

async function inBatches<T>(items:Iterable<T>, signal:AbortSignal | undefined, visit:(item:T)=>Promise<void>) {
    let count = 0, deadline = performance.now() + 4;
    for (const item of items) {
        if (signal?.aborted) return;
        await visit(item);
        if (++count >= 32 || performance.now() >= deadline) {
            await setImmediate();
            count = 0;
            deadline = performance.now() + 4;
        }
    }
}

export function createJournal(storage: Storage, deliver?: (row: ActionRecord, signal?: AbortSignal) => Promise<boolean>) {
    const instance = randomUUID();
    let writes = Promise.resolve();
    function serial<T>(work:()=>Promise<T>) {
        const result = writes.then(work);
        writes = result.then(()=>{}, ()=>{});
        return result;
    }
    const recent = async (prefix:string) => {
        const cached = await storage.get<string[]>('recent:' + prefix);
        if (cached) return cached.filter(key=>key.startsWith(prefix)).slice(-30);
        const keys = latest((await storage.list(prefix)).filter(key=>key.startsWith(prefix)));
        if (keys.length) await storage.set('recent:' + prefix, keys);
        return keys;
    };
    const recordDisplay = (session:string, next:Receipt) => serial(async () => {
        const key = 'recent:display:' + session;
        const rows = await storage.get<Receipt[]>(key) ?? [];
        const previous = rows.find(row=>row.interactionId === next.interactionId);
        if (previous) {
            if (previous.mountedAt > next.mountedAt) previous.mountedAt = next.mountedAt;
            if (previous.lastSeenAt < next.lastSeenAt) previous.lastSeenAt = next.lastSeenAt;
            previous.visibleEver ||= next.visibleEver;
        } else rows.push(next);
        await storage.set(key, rows.sort((left,right)=>right.mountedAt.localeCompare(left.mountedAt)).slice(0,20));
    });
    const maintain = async (signal?:AbortSignal) => {
        if (signal?.aborted) return;
        const last = await storage.get<number>(maintenanceKey);
        const now = Date.now();
        if (last !== undefined && now - last < day) return;
        const cutoff = now - 7 * day;
        const sessions = new Map<string,string[]>();
        const invalidated = new Set<string>();
        let incomplete = false;
        const scan = async (key:string) => {
            const prefix = /^action:[^:]+:[^:]+:/.exec(key)?.[0];
            if (!prefix) return;
            if (last !== undefined && Date.parse(key.slice(prefix.length, prefix.length + 24)) > cutoff) return;
            await serial(async () => {
                if (signal?.aborted) return;
                const row = await storage.get<ActionRecord>(key);
                if (!row || signal?.aborted) return;
                if (row.notification?.state === 'pending') {
                    await storage.set('pending:' + key, true);
                } else if (expired(row, cutoff)) {
                    const index = 'recent:' + prefix;
                    if ((await storage.get<string[]>(index))?.includes(key)) {
                        invalidated.add(prefix);
                        await storage.delete(index);
                    }
                    if (!signal?.aborted) await storage.delete(key);
                    return;
                }
                if (last === undefined) sessions.set(prefix, latest([...(sessions.get(prefix) ?? []), key]));
            });
        };
        await inBatches(await storage.list('action:'), signal, key=>scan(key).catch(()=>{incomplete = true;}));
        if (incomplete) throw new Error('Journal maintenance incomplete');
        await inBatches(sessions, signal, ([prefix, keys]) => serial(async () => {
            const index = 'recent:' + prefix;
            if (!invalidated.has(prefix) && !await storage.get(index)) await storage.set(index, keys);
        }));
        if (last === undefined && !signal?.aborted) {
            await inBatches(await storage.list('display:'), signal, async key => {
                const row = await storage.get<Receipt>(key);
                const session = /^display:([^:]+:[^:]+:)/.exec(key)?.[1];
                if (session && row && key === 'display:' + session + row.interactionId) await recordDisplay(session, row);
            });
        }
        if (!signal?.aborted) await storage.set(maintenanceKey, now);
    };
    const reserved = new Set<string>();
    const delivering = new Set<string>();
    const pendingSignals = new Map<string, {signal:AbortSignal; remove:()=>void}>();
    const settle = (key:string, sent:boolean) => serial(async () => {
        const row = await storage.get<ActionRecord>(key);
        const request = pendingSignals.get(key);
        if (row?.notification?.state === 'pending') {
            row.notification.state = sent && !request?.signal.aborted ? 'delivered' : 'suppressed';
            row.updatedAt = new Date().toISOString();
            await storage.set(key, row);
        }
        request?.remove();
        pendingSignals.delete(key);
        await storage.delete('pending:' + key);
    });
    const dispatch = async (key:string, stop?:AbortSignal) => {
        if (!deliver || reserved.has(key) || delivering.has(key)) return;
        delivering.add(key);
        try {
            const signal = pendingSignals.get(key)?.signal;
            const row = await storage.get<ActionRecord>(key);
            if (stop?.aborted) return;
            if (row?.notification?.state !== 'pending') {
                await storage.delete('pending:' + key);
                return;
            }
            if (!key.startsWith('action:' + scope(row.notification))) return;
            const request = stop && signal ? AbortSignal.any([signal, stop]) : stop ?? signal;
            const sent = !signal?.aborted && await deliver(row, request);
            if (!sent && stop?.aborted && !signal?.aborted) return;
            await settle(key, sent);
        } catch { /* Keep only the safe durable result; retry delivery, never the operation. */ }
        finally {delivering.delete(key);}
    };
    let flushing: Promise<void> | undefined;
    const flush = (signal?:AbortSignal) => {
        if (flushing) return flushing;
        flushing = (async () => {
            if (!deliver || signal?.aborted) return;
            await inBatches(await storage.list('pending:action:'), signal, marker => dispatch(marker.slice('pending:'.length), signal));
        })().finally(()=>{flushing=undefined;});
        return flushing;
    };
    return {
        flush, maintain,
        recordDisplay(ctx:Context, interactionId:string, visible:boolean) {
            const now = new Date().toISOString();
            return recordDisplay(scope(ctx), {interactionId, mountedAt:now, lastSeenAt:now, visibleEver:visible});
        },
        async displayStatus(ctx:Context) {return await storage.get<Receipt[]>('recent:display:' + scope(ctx)) ?? [];},
        async list(ctx: Context) {
            const prefix = 'action:' + scope(ctx);
            const keys = await serial(()=>recent(prefix));
            const rows = await Promise.all(keys.map(key => storage.get<ActionRecord>(key)));
            return rows.filter((row): row is ActionRecord => !!row).map(row => {
                const {instance: origin, notification, ...metadata} = row;
                return origin !== instance && ['preparing', 'awaiting-approval', 'running'].includes(row.state)
                    ? {...metadata, state: 'interrupted' as const} : metadata;
            }).sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
        },
        async run(kind: Kind, profile: string, ctx: Context, work: (progress: Progress) => Promise<string>, label: string = kind) {
            const now = new Date().toISOString();
            const row: ActionRecord = {id: randomUUID(), instance, kind, label, profile, state: 'preparing', startedAt: now, updatedAt: now};
            const prefix = 'action:' + scope(ctx);
            const key = prefix + now + ':' + row.id;
            const reserve = async () => {
                if (!deliver || reserved.has(key)) return;
                reserved.add(key);
                try {await storage.set('pending:' + key, true);}
                catch (error) {reserved.delete(key);throw error;}
            };
            const save = async () => {row.updatedAt = new Date().toISOString(); await storage.set(key, row);};
            let finished = false;
            const finish = async () => {
                finished = true;
                if (reserved.has(key)) row.notification = {projectId:ctx.projectId,threadId:ctx.threadId,state:ctx.signal?.aborted || ['thread-stopped','thread-deleted','request-aborted','plugin-disposed'].includes(row.cancelReason ?? '')?'suppressed':'pending'};
                try {await serial(save);}
                finally {reserved.delete(key);}
                if (!row.notification) return;
                if (row.notification.state === 'suppressed') {
                    await storage.delete('pending:' + key).catch(()=>{});
                    return;
                }
                const signal = ctx.signal;
                if (signal) {
                    const cancel = () => {void settle(key, false).catch(()=>{});};
                    pendingSignals.set(key,{signal,remove:()=>signal.removeEventListener('abort',cancel)});
                    signal.addEventListener('abort',cancel,{once:true});
                }
                await dispatch(key);
            };
            await serial(async () => {
                const keys = await recent(prefix);
                await storage.set('recent:' + prefix, latest([...keys, key]));
                try {await save();}
                catch (error) {await storage.delete('recent:' + prefix);throw error;}
            });
            let value: string;
            try {
                if (ctx.notifyCompletion) await reserve();
                value = await work((state, approved, formState, submissionState) => serial(async () => {
                    if (finished) return;
                    if (state === 'awaiting-approval') await reserve();
                    if (state) row.state = state;
                    if (formState) row.formState = formState;
                    // Keep evidence of any failed attempt even when telemetry arrives out of order.
                    if (submissionState && row.submissionState !== 'failed') row.submissionState = submissionState;
                    if (approved) row.approvedAt = new Date().toISOString();
                    await save();
                }));
                if (value.startsWith('Cancelled')) {
                    row.state = 'cancelled';
                    const reason = cancelReasonSchema.safeParse(value.slice('Cancelled: '.length));
                    if (reason.success) row.cancelReason = reason.data;
                }
                else {row.result = results[kind].parse(JSON.parse(value)); row.state = 'completed';}
            } catch (error) {
                const code = error instanceof OperationFailure ? error.code : errorCode(error);
                if (code) row.failureCode = code;
                const reason=opReason(error);
                if (reason) row.opFailure=reason;
                row.state = row.state === 'running' ? 'needs-review' : 'failed';
                await finish();
                if (error instanceof OperationFailure) throw error;
                if (code) throw new CodedError(code, '1Password operation did not complete (' + code + '). Inspect oxi-op history before retrying.',reason);
                throw new Error('1Password operation did not complete. Inspect oxi-op history before retrying; an interrupted write may need recovery.');
            }
            await finish();
            return value;
        },
    };
}
