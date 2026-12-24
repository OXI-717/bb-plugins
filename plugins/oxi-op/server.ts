import {formSubmission,planShape,privateValue,validPlan,type Plan} from './intake.js';
import { defineCli, cliCommand, defineRpcContract, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {taskContract,assignmentSchema} from './task-contract.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import { CodedError, errorCode, isBudgetRefusal, opReason, takeUpstreamCalls } from './errors.js';
import {budgetState, createBudget, totalAvailable, type State} from './budget.js';
import {cacheSettings, limitSettings, projectLimits, totalLimits} from './limits.js';
import {changedVaults, upstreamCost} from './upstream.js';
import {parseInput, parseJson} from './validation.js';
import { cardText, contract, routeSchema, resolveRoute, keyReferenceSchema, tidyStepSchema, storeFailureCode, migrationMaxBytes, type Route } from './contract.js';
import {FallbackRefusal, fallbackRoute} from './fallback.js';
import {createJournal, completionText, cancelledOutcome, OperationFailure, type Progress} from './journal.js';
type OperationContext = {threadId: string; projectId: string; signal?: AbortSignal; notifyCompletion?: boolean};
const routeFields = Object.keys(routeSchema.shape);
const tidyFields = ['kind','a','b','vaultId','item','toVaultId','text','expectedId','expectedVersion'];
const approvalTimeoutMs = 600_000;
// Intake needs time for copying a credential; no credential is used before submission.
const intakeTimeoutMs = 600_000;
// Setup cards change structure, never reveal or use a password: they wait ten minutes.
const setupTimeoutMs = 600_000;
// Caller values that become lines of an approval card. A line break or a direction override inside
// one could imitate another line, such as the machine that holds the files.
const inlineCardText = (value: string) => value.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ').trim();
const escapeCardArg = (value: string) => value.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, ch => '\\u' + ch.codePointAt(0)!.toString(16).padStart(4, '0'));
export const deliveryContract = defineRpcContract({formReceipt: {input: z.object({threadId:z.string().min(1).max(100),interactionId:z.string().min(1).max(100),visible:z.boolean(),phase:z.enum(['submit-started','submit-failed']).optional(),formRequestId:z.string().uuid().optional()}).strict(),output:z.union([z.object({recorded:z.literal(true)}).strict(),z.object({recorded:z.literal(false),status:z.literal('closed')}).strict()])}});
export default function plugin(bb: BbPluginApi) {
    const settings = bb.settings.define({ routes: { type: 'string', label: 'Project vault routes (JSON)', default: '[]', experimental_multiline: true }, serviceAccountToken: { type: 'string', label: 'Legacy scoped service account token', secret: true, default: '' }, projectServiceAccounts: {type: 'string', label: 'Project and profile service accounts (encrypted JSON)', secret: true, default: '{}'}, ...limitSettings });
    const rawHost = bb.hosts.experimental_client({ contract });
    // Owner approval on a Mac can take minutes (fingerprint prompts, many op calls); the SDK
    // default of 30 seconds cut working calls off. Calls may run up to 15 minutes.
    // Every host call passes here, so no service account work escapes the daily budget and no write
    // leaves an older key in memory. Only the client for manual emergencies may use the reserve.
    const budgetedHost = (emergency: boolean): typeof rawHost => ({...rawHost, call: async (method, input, options) => {
        const cost = upstreamCost(method, input);
        const send = (extra = {}) => rawHost.call(method, {...input, ...extra} as typeof input, {timeoutMs: 15 * 60_000, ...options});
        try {
            if (!cost) return await send();
            const values = await settings.get();
            const reserved = await budget.reserve(cost, projectLimits(values, cost.projectId), totalLimits(values), emergency);
            const requestId = method === 'exec' ? randomUUID() : undefined;
            const bounded = method === 'exec' || method === 'listKeys';
            // An answer that was lost counts as if everything possible had been spent.
            const worst = bounded ? reserved.granted : cost.most;
            let calls: number | undefined;
            try {
                const {upstreamCalls, ...result} = await send({
                    ...(requestId ? {requestId} : {}),
                    ...(bounded ? {maxUpstreamCalls: reserved.granted, upstreamAvailable: reserved.available} : {}),
                }) as {upstreamCalls?: number};
                calls = upstreamCalls;
                return (method === 'exec' ? {...result, upstreamCalls: calls ?? worst} : result) as Awaited<ReturnType<typeof send>>;
            } catch (error) {
                calls = takeUpstreamCalls(error);
                if (calls === undefined && requestId)
                    calls = (await rawHost.call('upstreamUsage', {requestId}, {hostId: options.hostId, timeoutMs: 5000}).catch(() => undefined))?.upstreamCalls ?? undefined;
                throw error;
            } finally {
                const spent = calls ?? worst;
                await reserved.settle(spent).catch(() => bb.log.warn('The daily count of 1Password calls could not be saved'));
                if (spent) await warnAboutBudget(cost.projectId).catch(() => {});
            }
        } finally {
            for (const vaultId of new Set(changedVaults(method, input))) retireKeys(vaultId);
        }
    }});
    const host = budgetedHost(false), emergencyHost = budgetedHost(true);
    const budget = createBudget(bb.storage.kv);
    const reported = new Map<string, State>();
    /** Warn when a level is reached, once until it changes. */
    async function warnAboutBudget(projectId: string) {
        const {budget24h: now} = await budgetReport(projectId);
        const level = (key: string, state: State, text: string) => {
            if (state !== 'ok' && reported.get(key) !== state) bb.log.warn(text);
            reported.set(key, state);
        };
        level('project:' + projectId, now.state, 'Project ' + projectId + ' made ' + now.projectUpstreamCalls24h + ' service-account calls to 1Password in 24 hours; ' +
            (now.state === 'exceeded' ? 'its hard limit is ' + now.hardLimit + ', only keys in memory work until older calls leave the window' : 'its soft limit is ' + now.softLimit));
        level('total', now.totalState, 'All projects made ' + now.totalUpstreamCalls24h + ' service-account calls to 1Password in 24 hours; ' +
            (now.totalState === 'exceeded' ? 'the hard limit is ' + now.totalHardLimit + ', only keys in memory work until older calls leave the window'
                : now.totalState === 'reserve' ? 'the last ' + now.totalEmergencyReserve + ' calls below the hard limit of ' + now.totalHardLimit + ' are kept for manual emergencies'
                    : 'the warning limit is ' + now.totalWarningLimit));
    }
    async function budgetReport(projectId: string) {
        const values = await settings.get();
        const {soft, hard} = projectLimits(values, projectId);
        const {project, total, reserved} = await budget.usage(projectId);
        const limits = totalLimits(values);
        const available = totalAvailable(total + reserved, limits);
        const orNull = (calls: number) => Number.isFinite(calls) ? calls : null;
        return {budget24h: {
            projectUpstreamCalls24h: project, totalUpstreamCalls24h: total, softLimit: soft, hardLimit: hard, state: budgetState(project, {soft, hard}),
            totalWarningLimit: values.totalDailyUpstreamWarningLimit, totalState: budgetState(total, {soft: values.totalDailyUpstreamWarningLimit, ...limits}),
            // Null means that the shared limit is off. The project limit applies on top of these.
            totalHardLimit: limits.hard, totalEmergencyReserve: limits.reserve, totalReservedInFlight: reserved,
            totalAvailableForNormal: orNull(available.normal), totalAvailableForEmergency: orNull(available.emergency),
        }};
    }
    /** Refuse before a form opens or a setup starts if the work behind it, taken together, would be refused anyway. */
    async function requireBudget(method: string, ...inputs: object[]) {
        const values = await settings.get();
        const held: Awaited<ReturnType<typeof budget.reserve>>[] = [];
        try {
            for (const cost of inputs.map(input => upstreamCost(method, input)))
                if (cost) held.push(await budget.reserve(cost, projectLimits(values, cost.projectId), totalLimits(values)));
        } finally {for (const reserved of held) await reserved.settle(0);}
    }
    // Keys in memory stay on the machines that read them. The server only decides which are still
    // valid: a new epoch retires them even on a machine that misses the reset.
    const cacheInstance = randomUUID();
    const vaultEpochs = new Map<string, number>();
    let commonEpoch = 0;
    const cacheMachines = new Set<string>();
    const cachePolicy = async (vaultId: string) => {
        const values = cacheSettings(await settings.get());
        return {...values, instance: cacheInstance, epoch: commonEpoch + (vaultEpochs.get(vaultId) ?? 0)};
    };
    const clearMachines = (selection: {projectId?: string; vaultId?: string}, timeoutMs = 5000) => Promise.all([...cacheMachines].map(async hostId => {
        const cleared = await rawHost.call('clearCache', selection, {hostId, timeoutMs}).then(x => x.cleared, () => undefined);
        return {hostId, cleared};
    }));
    const nextEpoch = (vaultId: string) => vaultEpochs.set(vaultId, (vaultEpochs.get(vaultId) ?? 0) + 1);
    function retireKeys(vaultId: string) {
        nextEpoch(vaultId);
        void clearMachines({vaultId});
    }
    settings.onChange(() => {
        commonEpoch++;
        void clearMachines({});
    });
    bb.onDispose(async () => {await clearMachines({}, 2000);});
    const reusesKeys = (route: Route) => route.authentication === 'service-account' && !route.requireApproval && route.allowAgentCommands;
    async function cacheReport(projectId: string, route: Route) {
        const values = cacheSettings(await settings.get());
        const reports = await Promise.all([...cacheMachines].map(hostId => rawHost.call('cacheStatus', {projectId}, {hostId, timeoutMs: 3000}).catch(() => undefined)));
        const sum = (name: 'hits' | 'misses' | 'evictions' | 'entriesCount') => reports.reduce((total, report) => total + (report?.[name] ?? 0), 0);
        return {cache: {
            enabled: values.ttlSeconds > 0 && reusesKeys(route), ...values,
            hits: sum('hits'), misses: sum('misses'), evictions: sum('evictions'), entriesCount: sum('entriesCount'), unavailableMachines: reports.filter(report => !report).length,
        }};
    }
    /** For a person who has just changed an item in 1Password: the next command reads it again. */
    async function clearProjectCache(projectId: string) {
        const own = configuredRoutes((await settings.get()).routes).filter(route => route.projectId === projectId);
        if (!own.length) resolveRoute([], projectId);
        for (const vaultId of new Set(own.filter(reusesKeys).map(route => route.vaultId))) nextEpoch(vaultId);
        const machines = await Promise.all((await clearMachines({projectId})).map(async ({hostId, cleared}) => ({
            name: (await inspectHost(hostId, hostId)).name, status: cleared === undefined ? 'unavailable' : 'cleared', entriesCleared: cleared ?? 0,
        })));
        return {cleared: true, entriesCleared: machines.reduce((total, machine) => total + machine.entriesCleared, 0), machines};
    }
    const credentialHost = (route: Route) => route.credentialHostId ?? route.hostId;
    const journal = createJournal(bb.storage.kv, async (row, requestSignal) => {
        const notice = row.notification!;
        const signal = requestSignal ? AbortSignal.any([requestSignal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
        const thread = await bb.sdk.threads.get({threadId:notice.threadId,signal});
        if (requestSignal?.aborted || thread.id!==notice.threadId || thread.projectId!==notice.projectId || thread.archivedAt!=null || thread.deletedAt!=null || thread.status==='stopping') return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([bb.sdk.threads.send({threadId:notice.threadId,mode:'steer-if-active',input:[{type:'text',text:completionText(row),mentions:[]}]}), new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Completion delivery timed out')),10_000);})]);
        } finally {clearTimeout(timer);}
        return true;
    });
    const repeat = async (signal:AbortSignal, interval:number, work:(signal:AbortSignal)=>Promise<void>) => {
        while (!signal.aborted) {
            const wait = await work(signal).then(()=>interval, ()=>Math.min(interval, 60_000));
            if (!signal.aborted) await delay(wait, undefined, {signal}).catch(()=>{});
        }
    };
    bb.background.service('completion-delivery', {start:signal=>repeat(signal, 15_000, journal.flush)});
    bb.background.service('journal-maintenance', {start:signal=>repeat(signal, 3_600_000, journal.maintain)});
    const activeForms=new Map<string,{threadId:string;projectId:string;progress:Progress;visible:boolean}>();
    bb.rpc.register(deliveryContract,{async formReceipt({threadId,interactionId,visible,phase,formRequestId}) {
        // Receipts are diagnostics and often arrive just after the owner answers. A closed form of this
        // plugin is a normal outcome that records nothing; BB itself refuses a second submission.
        const closed = {recorded:false as const,status:'closed' as const};
        const interaction = await bb.sdk.threads.interactions.get({threadId,interactionId});
        if (interaction.origin?.kind!=='plugin' || interaction.origin.pluginId!==bb.pluginId) throw new Error('This form does not belong to this plugin');
        if(formRequestId) {
            const binding=z.object({formRequestId:z.string().uuid()}).safeParse(interaction.payload?.kind==='plugin'?interaction.payload.data:undefined);
            if(!binding.success || binding.data.formRequestId!==formRequestId) throw new Error('Form request does not match this interaction');
        }
        if (interaction.status==='resolved' || interaction.status==='interrupted') return closed;
        const thread=await bb.sdk.threads.get({threadId});
        const tracked=formRequestId?activeForms.get(formRequestId):undefined;
        // The request ID matched this plugin's own form, so an untracked one has already settled here.
        if(formRequestId && !tracked) return closed;
        if(tracked && (tracked.threadId!==threadId || tracked.projectId!==thread.projectId)) throw new Error('Unknown form request');
        await journal.recordDisplay({projectId:thread.projectId,threadId},interactionId,visible);
        if(tracked && activeForms.get(formRequestId!)===tracked) {tracked.visible ||= visible;await tracked.progress(undefined,false,tracked.visible?'visible':'mounted',phase==='submit-started'?'started':phase==='submit-failed'?'failed':undefined);}
        return {recorded:true as const};
    }});
    // A one-minute card is easy to miss when the owner looks at another session. Every approval
    // card is announced on the owner's notification channels with a link to its session. The card
    // opens first; the notice runs alongside it, bounded to 10 seconds, and its failure never
    // blocks or repeats the request. The notice carries no item, vault or project names, since it
    // can reach lock screens and external push providers. A card the owner is already looking at
    // still gets a notice: a duplicate is cheaper than a missed approval.
    const requestApproval = async (request: Parameters<typeof bb.ui.requestInput>[0], options: Parameters<typeof bb.ui.requestInput>[1], progress: Progress) => {
        if(!request.payload || typeof request.payload!=='object' || Array.isArray(request.payload) || typeof request.payload.projectId!=='string') throw new Error('Approval context is missing');
        const formRequestId=randomUUID();
        await progress(undefined,false,'not-observed');
        activeForms.set(formRequestId,{threadId:request.threadId,projectId:request.payload.projectId,progress,visible:false});
        let card;
        try {card = bb.ui.requestInput({...request,payload:{...request.payload,formRequestId}}, options);}
        catch(error) {activeForms.delete(formRequestId);throw error;}
        setImmediate(() => {
            const seconds = Math.round((request.timeoutMs ?? approvalTimeoutMs) / 1000);
            void Promise.resolve().then(() => bb.sdk.plugins.callRpc({pluginId: 'push-notifications', method: 'notifications.send', input: {title: 'Oxi Op: нужно подтверждение', body: 'Откройте сессию: карточка подтверждения действует ' + seconds + ' секунд.', threadId: request.threadId}, outputSchema: z.object({ok: z.literal(true), channels: z.array(z.string())}).passthrough(), signal: AbortSignal.timeout(10_000)})).catch(() => {});
        });
        try {return await card;} finally {activeForms.delete(formRequestId);}
    };
    const budgetAdvice = ' No key was read. Keys already in memory still work without refresh. Do not retry in a loop: calls become available as older ones leave the 24-hour window, or the owner can ';
    const budgetMessages: Record<string, string> = {
        'project-budget-exceeded': 'This project has used up its daily 1Password calls.' + budgetAdvice + 'raise the limit in Oxi Op settings.',
        'account-budget-exceeded': 'All projects together do not have enough daily 1Password calls left for this, not even in the emergency reserve.' + budgetAdvice + 'ask for emergency desktop access.',
        'account-reserve-protected': 'All projects together have used up the daily 1Password calls of ordinary commands; the rest is a reserve for manual emergencies.' + budgetAdvice + 'explicitly ask for an urgent command with useEmergencyReserve, which needs approval on a card. Never set it on your own.',
    };
    // BB resumes an idle agent for a fulfilled tool result, including a reported failure.
    const toolOutcome = async (work: () => Promise<string>) => {
        try {return await work();}
        catch (error) {if(error instanceof OperationFailure)return JSON.stringify({completed:false,code:error.code,message:error.message});if(error instanceof FallbackRefusal)return JSON.stringify({completed:false,code:error.code,message:error.message});const coded=errorCode(error);if(coded&&Object.hasOwn(budgetMessages,coded))return JSON.stringify({completed:false,code:coded,message:budgetMessages[coded]});if(coded&&coded!=='project-not-connected')return JSON.stringify({completed:false,code:coded,opFailure:opReason(error),message:'Operation failed ('+coded+'). Inspect oxi_op_history before retrying; no secret values are included.'});if(coded==='project-not-connected')return JSON.stringify({completed:false,code:'project_not_connected',message:'This BB project or access profile is not connected to 1Password in Oxi Op, so no form was opened and nothing was requested. Ask the owner to connect it in Oxi Op. Never ask for passwords in chat.'});return JSON.stringify({completed: false, message: 'Operation failed. Inspect oxi_op_history before retrying; no secret values are included.'});}
    };
    const configuredRoutes = (raw: string) => parseJson(z.array(routeSchema), raw, 'routes setting', routeFields);
    const accessFor = async (projectId: string, profile: string) => {
        const values = await settings.get();
        const route = resolveRoute(configuredRoutes(values.routes), projectId, profile);
        if (route.tokenSetting === 'projectServiceAccounts') {
            let tokens: Record<string, Record<string, string>>;
            try {tokens = z.record(z.string(), z.record(z.string(), z.string().min(1))).parse(JSON.parse(values.projectServiceAccounts));}
            catch {throw new Error('Project service-account settings are invalid');}
            const serviceAccountToken = Object.hasOwn(tokens, projectId) && Object.hasOwn(tokens[projectId], profile) ? tokens[projectId][profile] : undefined;
            if (!serviceAccountToken) throw new Error('A service account is not configured for this project and profile; no shared or desktop fallback is allowed');
            return {route, serviceAccountToken};
        }
        return {route, ...(route.tokenSetting ? {serviceAccountToken: values.serviceAccountToken} : {})};
    };
    bb.rpc.register(taskContract,{async runPreparedTask({requestId},ctx){
        if(ctx.experimental_signal.aborted)throw new Error('Prepared task cancelled');
        if(ctx.experimental_caller.kind!=='plugin'||ctx.experimental_caller.pluginId!=='account-pool-balanced')
            throw new Error('Only Account Pooler may start a prepared native task');
        const assignment=await bb.sdk.plugins.callRpc({pluginId:'account-pool-balanced',method:'claimNativeUnlock',
            input:{requestId},outputSchema:assignmentSchema,signal:ctx.experimental_signal});
        if(assignment.deadline<=Date.now()||ctx.experimental_signal.aborted)throw new Error('Prepared task expired or cancelled');
        const access=await accessFor(assignment.binding.caller.projectId,assignment.profile);
        const {route}=access;
        if(route.hostId!==assignment.binding.hostId||route.authentication!=='service-account'||route.requireApproval||
           route.tokenSetting!=='projectServiceAccounts'||!access.serviceAccountToken||route.credentialHostId)
            throw new Error('Prepared task requires its explicit unattended project route');
        const configured=route.operations.filter(op=>op.name===assignment.operation);
        if(configured.length!==1||Object.keys(configured[0].references).length!==0)
            throw new Error('Prepared task requires one fixed operation without caller references');
        return host.call('runPrepared',{...access,serviceAccountToken:access.serviceAccountToken,assignment},
            {hostId:assignment.binding.hostId,signal:ctx.experimental_signal});
    }});
    async function requireHost(hostId: string, kind: 'credential' | 'execution', ctx: OperationContext) {
        let machine;
        try {machine = await bb.sdk.hosts.get({hostId, signal: ctx.signal});}
        catch {throw new OperationFailure('host_status_unavailable');}
        if (machine.id !== hostId) throw new OperationFailure('host_status_unavailable');
        if (machine.status !== 'connected') throw new OperationFailure(kind === 'credential' ? 'credential_host_offline' : 'execution_host_offline');
        return inlineCardText(machine.name) || hostId;
    }
    // New project routes inherit the setup route's owner machines, so approval keeps its
    // fallback order instead of being pinned to whichever Mac approved the setup.
    const ownerHosts = (configured: Route, resolved: Route) => configured.desktopHosts ? {desktopHosts: configured.desktopHosts} : {credentialHostId: credentialHost(resolved), opBinary: resolved.opBinary};
    const requireCredentialHost = (route: Route, ctx: OperationContext) => requireHost(credentialHost(route), 'credential', ctx);
    // Owner approval goes to the first listed owner machine that is online.
    async function credentialTarget(route: Route, ctx: OperationContext): Promise<Route> {
        if (route.authentication !== 'desktop' || !route.desktopHosts) return route;
        const {desktopHosts, ...rest} = route;
        for (const candidate of desktopHosts) {
            try {
                const machine = await bb.sdk.hosts.get({hostId: candidate.hostId, signal: ctx.signal});
                if (machine.id === candidate.hostId && machine.status === 'connected') return {...rest, credentialHostId: candidate.hostId, opBinary: candidate.opBinary, ...(candidate.opBroker ? {opBroker: candidate.opBroker} : {})};
            } catch {}
        }
        throw new OperationFailure('credential_host_offline');
    }
    // Scoped service-account work runs where the requesting session runs, if that machine is allowed.
    async function sessionTarget(route: Route, ctx: OperationContext): Promise<{route: Route; cwd?: string}> {
        if (route.authentication !== 'service-account' || !route.sessionHosts) return {route};
        let environment;
        try {
            const thread = await bb.sdk.threads.get({threadId: ctx.threadId, signal: ctx.signal});
            if (thread.id !== ctx.threadId || thread.projectId !== ctx.projectId || !thread.environmentId) throw new Error();
            environment = await bb.sdk.environments.get({environmentId: thread.environmentId, signal: ctx.signal});
            if (environment.id !== thread.environmentId) throw new Error();
        } catch {throw new OperationFailure('session_host_not_allowed');}
        const opBinary = Object.hasOwn(route.sessionHosts, environment.hostId) ? route.sessionHosts[environment.hostId] : undefined;
        if (!opBinary) throw new OperationFailure('session_host_not_allowed');
        return {route: {...route, hostId: environment.hostId, opBinary}, cwd: environment.path ?? undefined};
    }
    const target = async (route: Route, ctx: OperationContext) => route.authentication === 'desktop' ? credentialTarget(route, ctx) : (await sessionTarget(route, ctx)).route;
    async function displayContext(route: Route, ctx: {projectId: string; threadId: string; signal?: AbortSignal}) {
        const [project, thread, machine] = await Promise.allSettled([
            bb.sdk.projects.get({projectId: ctx.projectId, signal: ctx.signal}),
            bb.sdk.threads.get({threadId: ctx.threadId, signal: ctx.signal}),
            bb.sdk.hosts.get({hostId: route.hostId, signal: ctx.signal}),
        ]);
        return {
            projectName: project.status === 'fulfilled' && project.value.id === ctx.projectId ? inlineCardText(project.value.name) || 'Название проекта недоступно' : 'Название проекта недоступно',
            threadName: thread.status === 'fulfilled' && thread.value.id === ctx.threadId && thread.value.projectId === ctx.projectId ? inlineCardText(thread.value.title || '') || 'Сессия без названия' : 'Название сессии недоступно',
            hostLabel: machine.status === 'fulfilled' && machine.value.id === route.hostId ? inlineCardText(machine.value.name) || inlineCardText(route.hostLabel ?? '') || 'Название машины недоступно' : inlineCardText(route.hostLabel ?? '') || 'Название машины недоступно',
        };
    }
    async function store(title: string, username: string, profile: string, ctx: OperationContext, plan?:Plan) {
        const configured = await accessFor(ctx.projectId, profile);
        return journal.run('store', profile, ctx, async progress => {
        await requireBudget('store', configured);
        const route = await target(configured.route, ctx);
        const access = {...configured, route};
        await requireCredentialHost(route,ctx);
        const display = await displayContext({...route, hostId: credentialHost(route)}, ctx);
        await progress('awaiting-approval');
        const result = await requestApproval({ threadId: ctx.threadId, rendererId: 'credential', timeoutMs: intakeTimeoutMs, title: (plan?'Сохранить запись: ':'Сохранить пароль: ') + title, payload: { mode: 'store', title, ...(plan ? structuredClone(plan) : {username}), profile, projectId: ctx.projectId, threadId: ctx.threadId, label: route.label ?? 'Доступ проекта', hostId: credentialHost(route), ...display, vaultId: route.vaultId, vaultLabel: route.vaultLabel ?? 'Название сейфа не настроено', purpose: plan?'Создать запись и проверить все поля':'Создать запись и проверить сохранённый пароль', secrets: plan?[]:[{field: 'password', item: title}] }, describeSubmission: () => ({ title: 'Credential submitted (value omitted)' }) }, { signal: ctx.signal }, progress);
        if (result.outcome !== 'submitted')
            return cancelledOutcome(result);
        await progress('awaiting-approval',true);
        const invalid = new CodedError('store-invalid-submission','Submitted credential form is invalid');
        const submission = () => {
            if (plan) {
                const parsed=formSubmission.safeParse(result.value);
                if (!parsed.success || parsed.data.values.length!==plan.fields.length || parsed.data.category!==plan.category ||
                    JSON.stringify(parsed.data.fields)!==JSON.stringify(plan.fields)) throw invalid;
                return {...plan,values:parsed.data.values};
            }
            const parsed=z.object({password:privateValue}).strict().safeParse(result.value);
            if (!parsed.success) throw invalid;
            return {username,password:parsed.data.password};
        };
        const value=submission();
        await requireCredentialHost(route,ctx);
        await progress('running', true);
        let stored;
        try {
            const current=await accessFor(ctx.projectId,profile);
            if (JSON.stringify(current)!==JSON.stringify(configured)) throw new Error();
            stored=await host.call('store',{...access,title,...value},{hostId:credentialHost(route),signal:ctx.signal});
        }
        catch(error) {if(isBudgetRefusal(error))throw error;const parsed=storeFailureCode.safeParse(errorCode(error));throw new CodedError(parsed.success?parsed.data:'store-host-failed','Credential storage did not complete; inspect history before retrying');}
        if ('failed' in stored) {
            const code=storeFailureCode.safeParse(stored.code);
            throw new CodedError(code.success?code.data:'store-host-failed','Credential storage did not complete',stored.reason);
        }
        const values='values' in value ? value.values : [value.password];
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(stored.itemId) || values.includes(stored.itemId) || stored.verified!==true)
            throw new CodedError('store-invalid-response','Invalid receipt');
        return JSON.stringify({itemId:stored.itemId,verified:true});
        }, title);
    }
    let connecting = false;
    async function connectProject(projectId: string, profile: string, ctx: OperationContext) {
        if (connecting) throw new Error('Project setup is already pending');
        connecting = true;
        try {
            const {route: configured} = await accessFor(ctx.projectId, profile);
            if (configured.authentication !== 'desktop' || !configured.requireApproval) throw new Error('Project setup requires approved desktop access');
            const route = await credentialTarget(configured, ctx);
            const project = await bb.sdk.projects.get({projectId, signal: ctx.signal});
            if (project.id !== projectId || !project.name?.trim()) throw new Error('Target project could not be verified');
            const routes = configuredRoutes((await settings.get()).routes);
            if (routes.some(r => r.projectId === projectId && r.profile === 'default')) throw new Error('Project already has a default route; no changes made');
            const display = await displayContext({...route, hostId: credentialHost(route)}, ctx);
            return await journal.run('connect', profile, ctx, async progress => {
                await progress('awaiting-approval');
                const decision = await requestApproval({threadId:ctx.threadId,rendererId:'credential',timeoutMs:setupTimeoutMs,title:'Подключить хранилище: '+project.name,payload:{mode:'approve',title:'Подключить проект '+project.name,profile,projectId:ctx.projectId,threadId:ctx.threadId,label:project.name+' — защищённое хранилище',hostId:credentialHost(route),...display,vaultId:'new-project-vault',vaultLabel:project.name,purpose:'Создать отдельный сейф «'+project.name+'» и сохранить привязку проекта в Oxi Op. Существующий одноимённый сейф используется только при точном совпадении метки этого BB-проекта. Пароли не читаются, автоматический доступ не выдаётся.',secrets:[]},describeSubmission:()=>({title:'Project vault setup approved (no credential values)'})},{signal:ctx.signal}, progress);
                if (decision.outcome !== 'submitted' || !z.object({approved:z.literal(true)}).strict().safeParse(decision.value).success) return cancelledOutcome(decision);
                await progress('running', true);
                const vault = await host.call('provisionVault',{route,projectId,name:project.name},{hostId:credentialHost(route),signal:ctx.signal});
                const latest = configuredRoutes((await settings.get()).routes);
                if (latest.some(r=>r.projectId===projectId && r.profile==='default')) throw new CodedError('routes-changed', 'Routing changed during setup; vault preserved for recovery');
                const target = routeSchema.parse({projectId,profile:'default',label:project.name,hostId:route.hostId,...ownerHosts(configured,route),vaultId:vault.vaultId,vaultLabel:vault.name,authentication:'desktop',accountId:route.accountId,requireApproval:true,operations:[]});
                await settings.experimental_set({routes:JSON.stringify([...latest,target])});
                const saved=resolveRoute(configuredRoutes((await settings.get()).routes),projectId);
                if (saved.vaultId!==vault.vaultId) throw new Error('Saved route differs');
                return JSON.stringify({configured:true,projectId,vaultId:vault.vaultId});
            }, 'Подключить проект '+project.name);
        } finally {connecting=false;}
    }
    const targetsSchema = z.array(z.object({projectId:z.string().min(1).regex(cardText),existingVaultId:z.string().min(1).regex(cardText).optional(),vaultName:z.string().min(1).max(160).regex(cardText).optional()}).strict()).min(1).max(50).refine(xs=>new Set(xs.map(x=>x.projectId)).size===xs.length,'duplicate target projects');
    async function connectMany(raw: string, profile: string, ctx: OperationContext) {
        if (connecting) throw new Error('Project setup is already pending');
        connecting=true;
        try {
            const targets=parseJson(targetsSchema, raw, '--projects', ['projectId','existingVaultId','vaultName']);
            const {route:configured}=await accessFor(ctx.projectId,profile);
            if(configured.authentication!=='desktop'||!configured.requireApproval)throw new Error('Project setup requires approved desktop access');
            const route=await credentialTarget(configured,ctx);
            const projects=await Promise.all(targets.map(async target=>{
                const project=await bb.sdk.projects.get({projectId:target.projectId,signal:ctx.signal});
                if(project.id!==target.projectId||!project.name?.trim())throw new Error('Target identity differs');
                return {...target,name:project.name,vault:target.vaultName??project.name};
            }));
            const routes=configuredRoutes((await settings.get()).routes);
            const pending=projects.filter(p=>!routes.some(r=>r.projectId===p.projectId&&r.profile==='default'));
            const rows:{projectId:string;state:'configured'|'already-configured'|'needs-review';vaultId?:string}[]=projects.filter(p=>!pending.includes(p)).map(p=>({projectId:p.projectId,state:'already-configured'}));
            if(!pending.length)return JSON.stringify({projects:rows});
            const display=await displayContext({...route,hostId:credentialHost(route)},ctx);
            return await journal.run('connect-many',profile,ctx,async progress=>{
                await progress('awaiting-approval');
                const decision=await requestApproval({threadId:ctx.threadId,rendererId:'credential',timeoutMs:setupTimeoutMs,title:'Подключить хранилища проектов',payload:{mode:'approve',title:'Подключить '+pending.length+' проектов',profile,projectId:ctx.projectId,threadId:ctx.threadId,label:pending.map(p=>p.name).join(', '),hostId:credentialHost(route),...display,vaultId:'project-vaults',vaultLabel:'Отдельный сейф каждого проекта',purpose:pending.map(p=>p.name+': '+(p.existingVaultId?'подключить существующий сейф по точному ID':'сейф «'+p.vault+'»'+(pending.filter(x=>x.vault===p.vault).length>1?' (общий)':'')+', создать или восстановить с меткой проекта')).join('\n')+'\nСохранить привязки по умолчанию. Пароли не читаются; автоматический доступ не выдаётся. Уже настроенные проекты пропускаются.',secrets:[]},describeSubmission:()=>({title:'Project vault connections approved (no credential values)'})},{signal:ctx.signal}, progress);
                if(decision.outcome!=='submitted'||!z.object({approved:z.literal(true)}).strict().safeParse(decision.value).success)return cancelledOutcome(decision);
                await progress('running',true);
                // Projects listed with the same vault name in one batch share one vault, created for
                // the first of them; later runs join it only through its exact existingVaultId.
                const shared=new Map<string,{vaultId:string;name:string}>();
                for(const project of pending){
                    if(ctx.signal?.aborted)throw new Error('Project setup interrupted');
                    try{
                        const existing=project.existingVaultId??shared.get(project.vault)?.vaultId;
                        const vault=await host.call('provisionVault',{route,projectId:project.projectId,name:project.vault,...(existing?{existingVaultId:existing}:{})},{hostId:credentialHost(route),signal:ctx.signal});
                        if(!shared.has(project.vault))shared.set(project.vault,vault);
                        const latest=configuredRoutes((await settings.get()).routes);
                        if(latest.some(r=>r.projectId===project.projectId&&r.profile==='default'))throw new CodedError('routes-changed', 'Routing changed during setup');
                        if(ctx.signal?.aborted)throw new Error('Project setup interrupted');
                        const target=routeSchema.parse({projectId:project.projectId,profile:'default',label:project.name,hostId:route.hostId,...ownerHosts(configured,route),vaultId:vault.vaultId,vaultLabel:vault.name,authentication:'desktop',accountId:route.accountId,requireApproval:true,operations:[]});
                        await settings.experimental_set({routes:JSON.stringify([...latest,target])});
                        if(resolveRoute(configuredRoutes((await settings.get()).routes),project.projectId).vaultId!==vault.vaultId)throw new Error('Saved route differs');
                        rows.push({projectId:project.projectId,state:'configured',vaultId:vault.vaultId});
                    }catch{rows.push({projectId:project.projectId,state:'needs-review'});}
                }
                return JSON.stringify({projects:rows});
            },'Подключение хранилищ проектов');
        }finally{connecting=false;}
    }
    const storedTokens = (raw: string) => parseJson(z.record(z.string(), z.record(z.string(), z.string().min(1))), raw, 'projectServiceAccounts setting');
    // One owner approval issues, for each listed project, a read-only agent account and a
    // write-capable intake account for a dedicated automation vault. A project's routes become
    // active only after both scopes are proven from the default execution machine; tokens live
    // only in encrypted settings and in the project's owner-approved backup item.
    // Only fixed codes are recorded: raw errors can quote provider output, including tokens.
    type AutomationStage = 'resume-scope' | 'issue' | 'save-tokens' | 'probe-reader' | 'probe-intake' | 'verify-intake' | 'save-routes';
    class ProbeFailure extends Error {constructor(readonly code: string) {super('probe');}}
    const failureReason = (error: unknown) => {
        if (error instanceof ProbeFailure && /^[a-z0-9-]{1,40}$/.test(error.code)) return error.code;
        if (error instanceof OperationFailure) return error.code;
        return errorCode(error) ?? 'unclassified';
    };
    const sessionHostsSchema = z.record(z.string().min(1).regex(cardText), z.string().regex(/^\/[^\0]*$/).regex(cardText)).refine(x => Object.keys(x).length > 0 && Object.keys(x).length <= 6, 'list one to six machines');
    async function automate(projectIds: string[], profile: string, executionHostId: string, sessionHosts: Record<string, string>, ctx: OperationContext, resumeOnly = false, options: {reissue?: boolean; expiresIn?: string} = {}) {
        const {reissue = false, expiresIn} = options;
        if (connecting) throw new Error('Project setup is already pending');
        connecting = true;
        try {
            if (!projectIds.length || projectIds.length > 20 || new Set(projectIds).size !== projectIds.length) throw new Error('List distinct target projects');
            if (!Object.hasOwn(sessionHosts, executionHostId)) throw new Error('The default execution machine must be one of the session machines');
            const {route: configured} = await accessFor(ctx.projectId, profile);
            if (configured.authentication !== 'desktop' || !configured.requireApproval) throw new Error('Automatic access setup requires approved owner desktop access');
            const routes = configuredRoutes((await settings.get()).routes);
            const projects = await Promise.all(projectIds.map(async projectId => {
                const project = await bb.sdk.projects.get({projectId, signal: ctx.signal});
                if (project.id !== projectId || !project.name?.trim()) throw new Error('Target project could not be verified');
                const backup = resolveRoute(routes, projectId);
                if (backup.authentication !== 'desktop' || !backup.requireApproval) throw new Error('Target project needs an owner-approved desktop vault for token backups');
                if (!reissue && routes.some(r => r.projectId === projectId && (r.profile === 'routine' || r.profile === 'intake'))) throw new Error('Automatic access is already configured for ' + project.name + '; use --reissue to replace it');
                return {projectId, name: project.name, backup, accounts: [
                    {profile: 'routine', name: project.name + ' agent reader', permissions: ['read_items'] as ['read_items']},
                    {profile: 'intake', name: project.name + ' key intake', permissions: ['read_items', 'write_items'] as ['read_items', 'write_items']},
                ]};
            }));
            await requireHost(executionHostId, 'execution', ctx);
            // Approved accounts that cannot be proven would stay half configured.
            await requireBudget('activation', ...projects.map(({projectId}) => ({projectId})));
            const execution = await displayContext({...configured, hostId: executionHostId}, ctx);
            const machineNames = await Promise.all(Object.entries(sessionHosts).map(async ([hostId, opPath]) => (await displayContext({...configured, hostId}, ctx)).hostLabel + ' (' + opPath + ')'));
            type Project = (typeof projects)[number];
            // Shared by fresh issuance and by resuming tokens an earlier approval already produced.
            // Prove the new accounts from the execution machine, then save tokens and routes in one
            // settings write. Fresh setup and resume refuse to overwrite configured routes; a reissue
            // replaces them, so a failed proof always leaves the previous access untouched.
            const activate = async (project: Project, tokens: Map<string, string>, vault: {vaultId: string; vaultName: string}, setStage: (stage: AutomationStage) => void) => {
                const targets = project.accounts.map(a => routeSchema.parse({projectId: project.projectId, profile: a.profile, label: project.name + (a.profile === 'routine' ? ' — ключи агентов' : ' — приём ключей'), hostId: executionHostId, vaultId: vault.vaultId, vaultLabel: vault.vaultName, opBinary: sessionHosts[executionHostId], authentication: 'service-account', tokenSetting: 'projectServiceAccounts', requireApproval: a.profile !== 'routine', allowAgentCommands: a.profile === 'routine', sessionHosts, operations: []}));
                const [reader, intake] = targets;
                // First setup keeps tokens right away (inert without routes) so a fixed later step can
                // resume without another approval; a reissue must not touch working tokens yet.
                const saveTokens = async () => {
                    const stored = storedTokens((await settings.get()).projectServiceAccounts);
                    return {...stored, [project.projectId]: {...(stored[project.projectId] ?? {}), ...Object.fromEntries(tokens)}};
                };
                if (!reissue) {
                    setStage('save-tokens');
                    await settings.experimental_set({projectServiceAccounts: JSON.stringify(await saveTokens())});
                }
                setStage('probe-reader');
                const readerScope = await host.call('probeScope', {route: reader, serviceAccountToken: tokens.get('routine')!}, {hostId: executionHostId, signal: ctx.signal});
                if (readerScope.vaultIds.length!==1 || readerScope.vaultIds[0]!==reader.vaultId ||
                    (!readerScope.writable && readerScope.writeFailure!=='permission-denied'))
                    throw new ProbeFailure('probe-inconclusive');
                if (readerScope.writable) throw new CodedError('reader-can-write','Reader can write');
                setStage('probe-intake');
                const intakeScope = await host.call('probeScope', {route: intake, serviceAccountToken: tokens.get('intake')!}, {hostId: executionHostId, signal: ctx.signal});
                if (intakeScope.vaultIds.length!==1 || intakeScope.vaultIds[0]!==intake.vaultId) throw new ProbeFailure('probe-inconclusive');
                if (!intakeScope.writable) throw new ProbeFailure(intakeScope.writeFailure==='permission-denied'?'intake-permission-denied':'probe-inconclusive');
                setStage('verify-intake');
                await host.call('verify', {route: intake, serviceAccountToken: tokens.get('intake')!}, {hostId: executionHostId, signal: ctx.signal});
                setStage('save-routes');
                const values = await settings.get();
                const latest = configuredRoutes(values.routes);
                const own = (r: Route) => r.projectId === project.projectId && (r.profile === 'routine' || r.profile === 'intake');
                if (!reissue && latest.some(own)) throw new CodedError('routes-changed', 'Routing changed during setup');
                await settings.experimental_set({routes: JSON.stringify([...latest.filter(r => !own(r)), ...targets]), projectServiceAccounts: JSON.stringify(await saveTokens())});
                const after = await settings.get();
                const saved = storedTokens(after.projectServiceAccounts)[project.projectId] ?? {};
                if (project.accounts.some(a => saved[a.profile] !== tokens.get(a.profile))) throw new CodedError('tokens-not-saved', 'Saved service tokens differ');
                const current = configuredRoutes(after.routes);
                if (targets.some(t => resolveRoute(current, project.projectId, t.profile).vaultId !== vault.vaultId)) throw new CodedError('routes-not-saved', 'Saved routes differ');
            };
            // An earlier approval may already have produced and saved tokens before a later step failed.
            // Continue from them on the execution machine without a new card or desktop authorization.
            // Resuming may use only the machines and op paths the owner saw and approved on the card.
            const planKey = (projectId: string) => 'automation-plan:' + encodeURIComponent(projectId);
            const plan = JSON.stringify({executionHostId, sessionHosts: Object.fromEntries(Object.entries(sessionHosts).sort(([a], [b]) => a.localeCompare(b)))});
            const saved = storedTokens((await settings.get()).projectServiceAccounts);
            // Saved tokens without a matching approved plan go through the card again; issuance
            // then recovers the backed-up tokens instead of creating new accounts.
            const plans = new Map(await Promise.all(projects.map(async p => [p.projectId, (await bb.storage.kv.get<{plan: string}>(planKey(p.projectId)))?.plan] as const)));
            const resumable = reissue ? [] : projects.filter(p => p.accounts.every(a => !!saved[p.projectId]?.[a.profile]) && plans.get(p.projectId) === plan);
            const fresh = projects.filter(p => !resumable.includes(p));
            const resumedRows: {projectId: string; state: 'configured' | 'needs-review'; vaultId?: string; resumed?: boolean; stage?: AutomationStage; reason?: string}[] = [];
            if (resumable.length) {
                const resumed = await journal.run('automate', profile, ctx, async progress => {
                    await progress('running');
                    for (const project of resumable) {
                        let stage: AutomationStage = 'resume-scope';
                        try {
                            const tokens = new Map(project.accounts.map(a => [a.profile, saved[project.projectId][a.profile]]));
                            const scopes = await Promise.all(project.accounts.map(a => host.call('describeScope', {opBinary: sessionHosts[executionHostId], serviceAccountToken: tokens.get(a.profile)!, projectId: project.projectId}, {hostId: executionHostId, signal: ctx.signal})));
                            const vault = scopes[0].vaults[0];
                            if (!vault || scopes.some(x => x.vaults.length !== 1 || x.vaults[0].id !== vault.id) || vault.name !== project.name + ' — Automation') throw new CodedError('scope-differs', 'Service account scope differs from the automation vault');
                            await activate(project, tokens, {vaultId: vault.id, vaultName: vault.name}, next => {stage = next;});
                            resumedRows.push({projectId: project.projectId, state: 'configured', vaultId: vault.id, resumed: true});
                        } catch (error) {resumedRows.push({projectId: project.projectId, state: 'needs-review', resumed: true, stage, reason: failureReason(error)});}
                    }
                    return JSON.stringify({projects: resumedRows});
                }, 'Продолжение автоматического доступа: ' + resumable.map(p => p.name).join(', '));
                if (!fresh.length) return resumed;
            }
            if (resumeOnly) return JSON.stringify({projects: [...resumedRows, ...fresh.map(p => ({projectId: p.projectId, state: 'not-issued' as const}))]});
            const title = fresh.length === 1 ? fresh[0].name : fresh.length + ' проектов';
            return await journal.run('automate', profile, ctx, async progress => {
                const route = await credentialTarget(configured, ctx);
                await requireCredentialHost(route, ctx);
                const display = await displayContext({...route, hostId: credentialHost(route)}, ctx);
                await progress('awaiting-approval');
                const decision = await requestApproval({threadId: ctx.threadId, rendererId: 'credential', timeoutMs: setupTimeoutMs, title: (reissue ? 'Перевыпуск доступа агентов: ' : 'Автоматический доступ агентов: ') + title, payload: {mode: 'approve', title: (reissue ? 'Перевыпустить доступ агентов: ' : 'Выпустить автоматический доступ агентов: ') + title, profile, projectId: ctx.projectId, threadId: ctx.threadId, label: fresh.map(x => x.name).join(', '), hostId: credentialHost(route), ...display, vaultId: 'automation-vaults', vaultLabel: 'Отдельный сейф «<Проект> — Automation» у каждого проекта', purpose: [(reissue ? 'Перевыпустить для каждого проекта два доступа к сейфу ключей агентов, ' : 'Для каждого проекта: сейф только для ключей агентов и два доступа к нему, ') + (expiresIn ? 'срок ' + expiresIn + '.' : 'без срока действия.'), 'Чтение (read_items) — агенты используют ключи без подтверждений на машинах: ' + machineNames.join(', ') + '.', 'Чтение и запись (read_items, write_items) — приём новых ключей через закрытую форму.', 'Без других сейфов, share_items и создания сейфов. Критические пароли в основном сейфе проекта по-прежнему требуют вашего подтверждения.', 'Токены — только в зашифрованных настройках Oxi Op и резервной записи в основном сейфе проекта.', 'Права проверяются с ' + execution.hostLabel + ' до включения.', ...(reissue ? ['Прежние доступы работают до замены и после неё остаются в 1Password: удалите их там вручную.'] : [])].join('\n'), secrets: []}, describeSubmission: () => ({title: 'Automatic agent access approved (no credential values)'})}, {signal: ctx.signal}, progress);
                if (decision.outcome !== 'submitted' || !z.object({approved: z.literal(true)}).strict().safeParse(decision.value).success) return cancelledOutcome(decision);
                await progress('awaiting-approval', true);
                const approvedAt = new Date().toISOString();
                for (const project of fresh) await bb.storage.kv.set(planKey(project.projectId), {plan, approvedAt});
                await requireCredentialHost(route, ctx);
                await requireHost(executionHostId, 'execution', ctx);
                await progress('running', true);
                const rows: {projectId: string; state: 'configured' | 'needs-review'; vaultId?: string; recoveredTokens?: number; stage?: AutomationStage; reason?: string}[] = [];
                for (const project of fresh) {
                    if (ctx.signal?.aborted) throw new Error('Automatic access setup interrupted');
                    let stage: AutomationStage = 'issue';
                    try {
                        const vaultName = project.name + ' — Automation';
                        const issued = await host.call('issueServiceAccounts', {route, projectId: project.projectId, vaultName, backupVaultId: project.backup.vaultId, ...(expiresIn ? {expiresIn} : {}), ...(reissue ? {replaceExisting: true} : {}), accounts: project.accounts}, {hostId: credentialHost(route), signal: ctx.signal});
                        const tokens = new Map(issued.accounts.map(a => [a.profile, a.token]));
                        if (project.accounts.some(a => !tokens.get(a.profile)) || tokens.size !== project.accounts.length) throw new CodedError('accounts-differ', 'Issued accounts differ from the request');
                        await activate(project, tokens, {vaultId: issued.vaultId, vaultName: issued.vaultName}, next => {stage = next;});
                        rows.push({projectId: project.projectId, state: 'configured', vaultId: issued.vaultId, recoveredTokens: issued.accounts.filter(a => a.recovered).length});
                    } catch (error) {rows.push({projectId: project.projectId, state: 'needs-review', stage, reason: failureReason(error)});}
                }
                return JSON.stringify({projects: [...resumedRows, ...rows]});
            }, 'Автоматический доступ агентов: ' + title);
        } finally {connecting = false;}
    }
    // One owner approval returns a metadata-only map of service vaults: which routes use each vault,
    // item titles and dates (never values), empty and unused vaults, and titles found in several
    // vaults. Other vaults the owner account can see are reported by name only.
    async function overview(profile: string, registryTitle: string | undefined, ctx: OperationContext) {
        const {route: configured} = await accessFor(ctx.projectId, profile);
        if (configured.authentication !== 'desktop' || !configured.requireApproval) throw new Error('Vault overview requires approved owner desktop access');
        const revision=(await settings.get()).routes;
        const routes=configuredRoutes(revision);
        const sameAccount=(r:Route)=>r.authentication==='desktop' && r.accountId===configured.accountId;
        const current=async()=>revision===(await settings.get()).routes &&
            JSON.stringify(resolveRoute(routes,ctx.projectId,profile))===JSON.stringify(configured);
        const names = new Map<string, string>();
        for (const projectId of new Set(routes.map(r => r.projectId))) {
            try {names.set(projectId, (await bb.sdk.projects.get({projectId, signal: ctx.signal})).name);} catch {names.set(projectId, projectId);}
        }
        return journal.run('overview', profile, ctx, async progress => {
            const route = await credentialTarget(configured, ctx);
            await requireCredentialHost(route, ctx);
            const display = await displayContext({...route, hostId: credentialHost(route)}, ctx);
            await progress('awaiting-approval');
            const decision = await requestApproval({threadId: ctx.threadId, rendererId: 'credential', timeoutMs: setupTimeoutMs, title: 'Обзор сейфов 1Password', payload: {mode: 'approve', title: 'Обзор служебных сейфов', purpose: 'Составить карту сейфов: какие маршруты их используют, названия и даты записей, пустые сейфы и повторы. Значения не читаются. Записи читаются только в служебных сейфах (из маршрутов, служебного реестра и с меткой Oxi Op); остальные сейфы — только название.', profile: route.profile, projectId: ctx.projectId, threadId: ctx.threadId, label: 'Обзор сейфов', hostId: credentialHost(route), ...display, vaultId: route.vaultId, vaultLabel: route.vaultLabel ?? 'Служебный сейф', secrets: registryTitle ? [{item: registryTitle, field: 'Служебная заметка'}] : []}, describeSubmission: () => ({title: 'Vault overview approved (no credential values)'})}, {signal: ctx.signal}, progress);
            if (decision.outcome !== 'submitted' || !z.object({approved: z.literal(true)}).strict().safeParse(decision.value).success) return cancelledOutcome(decision);
            await progress('awaiting-approval', true);
            await requireCredentialHost(route, ctx);
            await progress('running', true);
            const usedBy = new Map<string, string[]>();
            // Count all configured references when deciding whether a vault is unused.
            // Only account-bound desktop routes may authorize additional metadata reads.
            const scopedIds=new Set(routes.filter(sameAccount).map(r=>r.vaultId));
            for (const r of routes) usedBy.set(r.vaultId, [...(usedBy.get(r.vaultId) ?? []), (names.get(r.projectId) ?? r.projectId) + ' / ' + r.profile]);
            const unknown={vaults:[],vaultTotal:0,vaultsTruncated:true,registryRead:false};
            const map = !await current() ? unknown :
                await host.call('overview', {route, serviceVaultIds: [...scopedIds].slice(0,200), ...(registryTitle ? {registryTitle} : {})}, {hostId: credentialHost(route), signal: ctx.signal})
                    .catch(error=>{if(ctx.signal?.aborted) throw error;return unknown;});
            const titles = new Map<string, string[]>();
            for (const vault of map.vaults) for (const item of vault.items ?? []) titles.set(item.title, [...(titles.get(item.title) ?? []), vault.name]);
            const vaults = map.vaults.map(v => ({...v, markerProject: v.marker ? names.get(v.marker) ?? v.marker : undefined, usedBy: usedBy.get(v.id) ?? [], itemCount: v.itemTotal}));
            // Repeats are found among listed items only; a truncated vault says so explicitly.
            // A desktop list only proves visibility. It cannot certify deletion.
            const fresh=await current();
            const valid=fresh && !map.vaultsTruncated && map.vaultTotal===vaults.length && vaults.length<=200 &&
                scopedIds.size<=200 && new Set(vaults.map(v=>v.id)).size===vaults.length &&
                vaults.every(v=>v.id.trim() && v.name.trim());
            const verified=routes.filter(r=>valid && sameAccount(r) && vaults.some(v=>v.id===r.vaultId && v.service && !v.error));
            const findings=doctorFindings(verified, valid?vaults:[], names);
            for (const r of routes) if (!verified.includes(r)) findings.push({code:'route-unverified',route:(names.get(r.projectId)??r.projectId)+' / '+r.profile});
            const report = {findings, complete: valid && verified.length===routes.length && map.registryRead && !vaults.some(v => v.itemsTruncated || v.error), registryRead: map.registryRead, vaultTotal: map.vaultTotal, vaultsTruncated: map.vaultsTruncated, unreadableVaults: vaults.filter(v => v.error).map(v => ({name: v.name, error: v.error})), vaults, repeatedTitles: [...titles].filter(([, where]) => where.length > 1).map(([title, where]) => ({title, vaults: where})), emptyServiceVaults: vaults.filter(v => v.service && v.itemCount === 0).map(v => v.name), unusedServiceVaults: vaults.filter(v => valid && v.service && v.usedBy.length === 0).map(v => v.name)};
            return JSON.stringify({at: new Date().toISOString(), ...report});
        }, 'Обзор сейфов');
    }
    // Owner-approved structural clean-up in one card: compare two entries by value without showing
    // them, move an entry, archive it (recoverable), or delete an empty vault no route still uses.
    async function tidy(profile: string, rawPlan: string, ctx: OperationContext) {
        const steps = parseJson(z.array(tidyStepSchema).min(1).max(20), rawPlan, '--plan', tidyFields);
        if (connecting) throw new Error('Project setup is already pending');
        connecting = true;
        try {
        const {route: configured} = await accessFor(ctx.projectId, profile);
        if (configured.authentication !== 'desktop' || !configured.requireApproval) throw new Error('Clean-up requires approved owner desktop access');
        const routes = configuredRoutes((await settings.get()).routes);
        for (const step of steps) if (step.kind === 'delete-vault' && routes.some(r => r.vaultId === step.vaultId)) throw new CodedError('vault-in-use', 'A route still uses this vault; move its routes first');
        const label = (vaultId: string) => '«' + (routes.find(r => r.vaultId === vaultId)?.vaultLabel ?? vaultId) + '»';
        const quoteNote = (text: string) => text.replace(/\r\n?/g, '\n').split('\n').map(line => '  | ' + line).join('\n');
        const describe = (step: z.infer<typeof tidyStepSchema>) => step.kind === 'same' ? 'Сравнить ' + label(step.a.vaultId) + ' / ' + step.a.item + ' и ' + label(step.b.vaultId) + ' / ' + step.b.item + ' по значению (без показа); при различии — остановиться'
            : step.kind === 'move' ? 'Перенести ' + step.item + ' из ' + label(step.vaultId) + ' в ' + label(step.toVaultId)
            : step.kind === 'archive' ? 'Убрать в архив ' + step.item + ' в ' + label(step.vaultId) + ' (можно восстановить)'
            : step.kind === 'note' ? 'Записать служебную заметку «' + step.item + '» в ' + label(step.vaultId) + ' (прежняя уходит в архив):\n' + quoteNote(step.text)
            : 'Удалить пустой сейф ' + label(step.vaultId) + ' (только если пуст, включая архив)';
        return journal.run('tidy', profile, ctx, async progress => {
            const route = await credentialTarget(configured, ctx);
            await requireCredentialHost(route, ctx);
            const display = await displayContext({...route, hostId: credentialHost(route)}, ctx);
            await progress('awaiting-approval');
            const decision = await requestApproval({threadId: ctx.threadId, rendererId: 'credential', timeoutMs: setupTimeoutMs, title: 'Порядок в сейфах: ' + steps.length + ' шагов', payload: {mode: 'approve', title: 'Навести порядок в сейфах', purpose: steps.map((step, i) => (i + 1) + '. ' + describe(step)).join('\n') + '\nШаги идут по порядку и останавливаются на первой ошибке.', profile: route.profile, projectId: ctx.projectId, threadId: ctx.threadId, label: 'Порядок в сейфах', hostId: credentialHost(route), ...display, vaultId: route.vaultId, vaultLabel: route.vaultLabel ?? 'Служебный сейф', secrets: []}, describeSubmission: () => ({title: 'Vault clean-up approved (no credential values)'})}, {signal: ctx.signal}, progress);
            if (decision.outcome !== 'submitted' || !z.object({approved: z.literal(true)}).strict().safeParse(decision.value).success) return cancelledOutcome(decision);
            await progress('awaiting-approval', true);
            // Routes may have changed while the card waited; check again right before acting.
            const current = configuredRoutes((await settings.get()).routes);
            if (steps.some(step=>step.kind==='note') && JSON.stringify(routes)!==JSON.stringify(current))
                throw new CodedError('registry-unverified','Routes changed during approval');
            for (const step of steps) if (step.kind === 'delete-vault' && current.some(r => r.vaultId === step.vaultId)) throw new CodedError('vault-in-use', 'A route now uses this vault; nothing was changed');
            await requireCredentialHost(route, ctx);
            await progress('running', true);
            return JSON.stringify(await host.call('tidy', {route, steps}, {hostId: credentialHost(route), signal: ctx.signal}));
        }, 'Порядок в сейфах');
        } finally {connecting = false;}
    }
    // Structure rules the overview checks: one '<Project>' vault for critical entries and at most one
    // '<Project> — Automation' vault per project, plus the service registry vault.
    function doctorFindings(routes: Route[], vaults: {id: string; name: string; service: boolean; itemCount?: number; usedBy: string[]; markerProject?: string}[], names: Map<string, string>) {
        const findings: {code: string; vault?: string; route?: string}[] = [];
        const routeName = (r: Route) => (names.get(r.projectId) ?? r.projectId) + ' / ' + r.profile;
        for (const r of routes) {
            if (r.authentication === 'desktop' && r.credentialHostId && !r.desktopHosts) findings.push({code: 'route-single-owner-machine', route: routeName(r)});
            const owner = routes.find(o => o.vaultId === r.vaultId && o.profile === 'default');
            if (owner && owner.projectId !== r.projectId) findings.push({code: 'route-uses-other-project-vault', route: routeName(r), vault: r.vaultLabel ?? r.vaultId});
        }
        for (const v of vaults.filter(v => v.service)) {
            const projects = new Set(routes.filter(r => r.vaultId === v.id).map(r => names.get(r.projectId) ?? r.projectId));
            const project = v.markerProject ?? [...projects][0];
            const allowed = project ? [project, project + ' — Automation'] : [];
            if (v.name !== 'OXI.Control' && project && !allowed.includes(v.name)) findings.push({code: 'vault-name-outside-scheme', vault: v.name});
            if (!v.usedBy.length) findings.push({code: 'vault-not-routed', vault: v.name});
            if (v.name.endsWith(' — Automation') && v.itemCount === 0) findings.push({code: 'automation-vault-empty', vault: v.name});
        }
        const perProject = new Map<string, string[]>();
        for (const v of vaults.filter(v => v.service && v.name !== 'OXI.Control' && !v.name.endsWith(' — Automation'))) {
            const project = v.markerProject ?? names.get(routes.find(r => r.vaultId === v.id)?.projectId ?? '') ?? v.name;
            perProject.set(project, [...(perProject.get(project) ?? []), v.name]);
        }
        for (const [, list] of perProject) if (list.length > 1) findings.push({code: 'project-has-several-vaults', vault: list.join(', ')});
        return findings;
    }
    // Migration of local secret files: one card per run lists every file. Import writes each file
    // as one item and compares every value; the reference run then replaces imported values in
    // the files with op:// references and moves imported documents to the approved archive.
    async function migrate(profile: string, mode: 'import' | 'reference', sourceMode: 'session' | 'credential', rawPlan: string, ctx: OperationContext, rawArchiveDir?: string) {
        const archiveDir = rawArchiveDir === undefined ? undefined : parseInput(z.string().regex(/^\/[^\0]*[^/]$/).regex(cardText), rawArchiveDir, '--archive-dir');
        if (archiveDir && mode !== 'reference') throw new Error('An archive folder applies to reference mode only');
        const entries = parseJson(z.array(z.object({file: z.string().regex(/^\/[^\0]*$/).regex(cardText), title: z.string().min(1).max(160), kind: z.enum(['env', 'document']), vaultId: z.string().regex(/^[a-z0-9]{26}$/), vaultLabel: z.string().min(1).max(160).regex(cardText)}).strict()).min(1).max(200), rawPlan, '--plan', ['file','title','kind','vaultId','vaultLabel']);
        const vaults = [...new Map(entries.map(e => [e.vaultId, e.vaultLabel]))];
        for (const [vaultId] of vaults) {
            const part = entries.filter(e => e.vaultId === vaultId);
            if (part.length > 100) throw new Error('At most 100 files per vault in one run');
            if (new Set(part.map(e => e.title)).size !== part.length) throw new Error('Titles must be unique within a vault');
            if (new Set(part.map(e => e.vaultLabel)).size !== 1) throw new Error('One label per vault');
        }
        const {route: configured} = await accessFor(ctx.projectId, profile);
        if (configured.authentication !== 'desktop' || !configured.requireApproval) throw new Error('Migration requires approved owner desktop access');
        // Files are on the session machine or, on request, on the owner machine that authorises
        // 1Password; no other machine can be named. That machine needs no session workspace, but
        // the session must still belong to the project whose route is used.
        const session = sourceMode === 'session' ? await sessionMachine(ctx) : undefined;
        if (!session) await sessionThread(ctx).catch(() => {throw new CodedError('session-not-verified', 'The requesting session could not be verified for this project; nothing was started');});
        const home = (path: string) => path.replace(/^\/(Users|home)\/[^/]+/, '~');
        const vaultFailure = (error: unknown) => {
            const raw = errorCode(error);
            const status = /\(process exit (\d{1,3})\)/.exec(error instanceof Error ? error.message : '')?.[1];
            return {code: !raw ? 'vault-failed' : raw.startsWith('vault-') ? raw : 'vault-' + raw, ...(status ? {exitStatus: Number(status)} : {})};
        };
        return journal.run('migrate', profile, ctx, async progress => {
            // The card takes machine names from the availability checks: a lookup that fails later
            // cannot put the label of another machine next to the file list.
            const sessionName = session && await requireHost(session.hostId, 'execution', ctx);
            const route = await credentialTarget(configured, ctx);
            const credentialName = await requireCredentialHost(route, ctx);
            const credHostId = credentialHost(route);
            const sourceHostId = session?.hostId ?? credHostId;
            const sourceName = sessionName ?? credentialName;
            const sameHost = sourceHostId === credHostId;
            const display = {...await displayContext({...route, hostId: credHostId}, ctx), hostLabel: credentialName};
            const machines = 'Файлы на машине: ' + sourceName + '\nАвторизация 1Password: ' + credentialName + '\n';
            const list = vaults.map(([id, label]) => 'Сейф «' + label + '»:\n' + entries.filter(e => e.vaultId === id).map(e => '  ' + home(e.file) + (e.kind === 'document' ? ' (файл целиком)' : '')).join('\n')).join('\n');
            const purpose = machines + (mode === 'import'
                ? 'Перенести ' + entries.length + ' файлов в 1Password. Каждое значение после записи сверяется; файлы на диске не меняются.\n' + list
                : 'Только для уже перенесённых и совпадающих значений: заменить их в файлах ссылками op:// и ' + (archiveDir ? 'переместить файлы-ключи в папку ' + home(archiveDir) + ' (с прежними путями, доступ только владельцу). ' : 'не трогать файлы-ключи: папка для них не указана. ') + 'Ничего не удаляется; файл не трогается, если что-то не совпало.\n' + list);
            await progress('awaiting-approval');
            const decision = await requestApproval({threadId: ctx.threadId, rendererId: 'credential', timeoutMs: setupTimeoutMs, title: (mode === 'import' ? 'Перенос в 1Password: ' : 'Очистка после переноса: ') + entries.length + ' файлов', payload: {mode: 'approve', title: mode === 'import' ? 'Перенести ключи в 1Password' : 'Заменить ключи ссылками', purpose, profile: route.profile, projectId: ctx.projectId, threadId: ctx.threadId, label: 'Перенос ключей', hostId: credHostId, ...display, vaultId: vaults[0][0], vaultLabel: vaults.map(v => v[1]).join(', '), secrets: []}, describeSubmission: () => ({title: 'Secret migration approved (no values)'})}, {signal: ctx.signal}, progress);
            if (decision.outcome !== 'submitted' || !z.object({approved: z.literal(true)}).strict().safeParse(decision.value).success) return cancelledOutcome(decision);
            await progress('awaiting-approval', true);
            if (session) await requireHost(session.hostId, 'execution', ctx);
            await requireCredentialHost(route, ctx);
            await progress('running', true);
            // Each vault runs on its own; a failure there is reported for its files and the
            // results of the other vaults are kept.
            const results: {file: string; title?: string; kind?: string; state: string; itemId?: string; keys?: string[] | number; code?: string; exitStatus?: number; movedTo?: string}[] = [];
            for (const [vaultId, vaultLabel] of vaults) {
                if (ctx.signal?.aborted) throw new CodedError('cancelled', 'Operation cancelled');
                const part = entries.filter(e => e.vaultId === vaultId).map(({file, title, kind}) => ({file, title, kind}));
                const vaultRoute: Route = {...route, vaultId, vaultLabel};
                if (sameHost) {
                    try {results.push(...(await host.call('importFiles', {route: vaultRoute, mode, entries: part, ...(archiveDir ? {archiveDir} : {})}, {hostId: credHostId, signal: ctx.signal})).results);}
                    catch (error) {results.push(...part.map(e => ({file: e.file, state: 'failed', ...vaultFailure(error)})));}
                    continue;
                }
                let items: {id: string; title: string}[];
                try {items = [...(await host.call('prepareMigrationVault', {route: vaultRoute}, {hostId: credHostId, signal: ctx.signal})).items];}
                catch (error) {results.push(...part.map(e => ({file: e.file, state: 'failed', ...vaultFailure(error)}))); continue;}
                for (const entry of part) {
                    if (ctx.signal?.aborted) throw new CodedError('cancelled', 'Operation cancelled');
                    const matches = items.filter(x => x.title === entry.title);
                    if (mode === 'import') {
                        if (matches.length > 1) {results.push({file: entry.file, title: entry.title, kind: entry.kind, state: 'failed', code: 'duplicate-titles'}); continue;}
                        let payload: {bytesBase64: string; sha256: string} | undefined;
                        try {
                            payload = await host.call('readMigrationFile', {route: vaultRoute, file: entry.file, kind: entry.kind, maxBytes: migrationMaxBytes(entry.kind)}, {hostId: sourceHostId, signal: ctx.signal});
                            const result = await host.call('importMigrationPayload', {route: vaultRoute, entry, ...(matches[0] ? {existingItemId: matches[0].id} : {}), bytesBase64: payload.bytesBase64, sha256: payload.sha256}, {hostId: credHostId, signal: ctx.signal});
                            if (result.itemId && !matches[0]) items.push({id: result.itemId, title: entry.title});
                            results.push(result);
                        } catch (error) {
                            results.push({file: entry.file, title: entry.title, kind: entry.kind, state: 'failed', code: errorCode(error) ?? 'failed'});
                        } finally {
                            if (payload) payload.bytesBase64 = '';
                        }
                    } else {
                        const itemId = matches.length === 1 ? matches[0].id : '';
                        if (!itemId) {results.push({file: entry.file, state: 'failed', code: 'item-not-found'}); continue;}
                        const nonce = randomBytes(32).toString('hex');
                        try {
                            const target = await host.call('hashMigrationTarget', {route: vaultRoute, itemId, nonce}, {hostId: credHostId, signal: ctx.signal});
                            const result = await host.call('applyMigrationReference', {route: vaultRoute, file: entry.file, kind: entry.kind, vaultId, itemId, nonce, target, ...(archiveDir ? {archiveDir} : {})}, {hostId: sourceHostId, signal: ctx.signal});
                            results.push(result);
                        } catch (error) {
                            results.push({file: entry.file, state: 'failed', code: errorCode(error) ?? 'failed'});
                        }
                    }
                }
            }
            return JSON.stringify({sourceMode, sourceHost: sourceName, credentialHost: credentialName, results});
        }, mode === 'import' ? 'Перенос ключей в 1Password' : 'Очистка после переноса');
    }
    const profileParameter = z.string().min(1).max(80).default('default');
    bb.agents.registerTool({
        name:'oxi_op_store',
        description:'Save through a private BB form. Never supply values in tool arguments. Use public title and field IDs only. For LOGIN use password and optional username, API_CREDENTIAL credential, PASSWORD password, SECURE_NOTE notesPlain. Additional fields need a section ID. Omit category and fields for legacy Login with optional public username.',
        parameters:z.object({title:z.string().min(1).max(160), username:z.string().max(200).optional(), profile:profileParameter,
            category:z.union([planShape.category,z.literal('Login').transform(()=>'LOGIN' as const)]).optional(), fields:planShape.fields.optional()}).strict()
            .refine(x=>x.category && x.fields ? x.username===undefined && validPlan({category:x.category,fields:x.fields}) : !x.category && !x.fields,
                {path:['fields'],message:'pass category and fields together, with the primary field of that category and unique IDs; username is only for the legacy Login form'}),
        execute:({title,username,profile,category,fields},ctx)=>toolOutcome(()=>store(title,username??'',profile,ctx,category&&fields?{category,fields}:undefined)),
    });
    async function runConfigured(operation: string, profile: string, ctx: OperationContext) {
            const configuredAccess = await accessFor(ctx.projectId, profile);
            const route = await target(configuredAccess.route, ctx);
            const access = {...configuredAccess, route};
            const matches = route.operations.filter(x => x.name === operation);
            if (matches.length !== 1)
                throw new Error('Operation is not configured');
            const configured = matches[0];
            const authorization = route.credentialHostId ? await displayContext({...route, hostId: route.credentialHostId}, ctx) : undefined;
            const purpose = (configured.purpose ?? configured.name) + (authorization ? '\nАвторизация 1Password: ' + authorization.hostLabel + '. Значение передаётся только настроенной команде на указанной машине.' : '');
            return journal.run('run', profile, ctx, async progress => {
            await requireBudget('run', {route, operation});
            await requireCredentialHost(route,ctx);
            await requireHost(route.hostId,'execution',ctx);
            if (route.requireApproval) {
                const display = await displayContext(route, ctx);
                await progress('awaiting-approval');
                const result = await requestApproval({ threadId: ctx.threadId, rendererId: 'credential', timeoutMs: approvalTimeoutMs, title: 'Использовать секрет: ' + (configured.label ?? configured.purpose ?? operation), payload: { mode: 'approve', title: configured.label ?? configured.purpose ?? operation, profile, projectId: ctx.projectId, threadId: ctx.threadId, label: route.label ?? 'Доступ проекта', hostId: route.hostId, ...display, vaultId: route.vaultId, vaultLabel: route.vaultLabel ?? 'Название сейфа не настроено', purpose, secrets: Object.entries(configured.references).map(([variable, reference]) => ({variable, reference, item: configured.referenceLabels?.[variable]?.item ?? 'Название записи не настроено', field: configured.referenceLabels?.[variable]?.field ?? reference.split('/').at(-1) ?? 'Поле не указано'})) }, describeSubmission: () => ({ title: 'Credential use approved' }) }, { signal: ctx.signal }, progress);
                if (result.outcome !== 'submitted' || z.object({ approved: z.literal(true) }).strict().safeParse(result.value).success === false)
                    return cancelledOutcome(result);
            }
            if(route.requireApproval)await progress('awaiting-approval',true);
            await requireCredentialHost(route,ctx);
            await requireHost(route.hostId,'execution',ctx);
            await progress('running', route.requireApproval);
            if (route.credentialHostId) {
                const {bindings} = await host.call('resolve', {route, operation}, {hostId: route.credentialHostId, signal: ctx.signal});
                try {return JSON.stringify(await host.call('execute', {route, operation, bindings}, {hostId: route.hostId, signal: ctx.signal}));}
                finally {for (const key of Object.keys(bindings)) delete bindings[key];}
            }
            return JSON.stringify(await host.call('run', { ...access, operation }, { hostId: route.hostId, signal: ctx.signal }));
            }, configured.label ?? configured.name);
    }
    async function agentAccess(profile: string, ctx: OperationContext) {
        const access = await accessFor(ctx.projectId, profile);
        if (access.route.authentication !== 'service-account' || access.route.requireApproval || !access.route.allowAgentCommands || !access.serviceAccountToken) throw new Error('This access profile does not give agents keys automatically. Critical passwords need oxi_op_run with owner approval.');
        const {route, cwd} = await sessionTarget(access.route, ctx);
        await requireHost(route.hostId, 'execution', ctx);
        return {route, cwd, serviceAccountToken: access.serviceAccountToken};
    }
    async function listAgentKeys(profile: string, ctx: OperationContext) {
        const {route, serviceAccountToken} = await agentAccess(profile, ctx);
        return JSON.stringify(await host.call('listKeys', {route, serviceAccountToken}, {hostId: route.hostId, signal: ctx.signal}));
    }
    const keysSchema = z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/).refine(x => !x.startsWith('OP_'), 'OP_ variables are reserved'), keyReferenceSchema).refine(x => Object.keys(x).length >= 1 && Object.keys(x).length <= 20, 'request one to twenty keys');
    async function sessionThread(ctx: OperationContext) {
        const thread = await bb.sdk.threads.get({threadId: ctx.threadId, signal: ctx.signal});
        if (thread.id !== ctx.threadId || thread.projectId !== ctx.projectId) throw new Error();
        return thread;
    }
    // The machine and folder of the requesting session, whatever access profile is used.
    async function sessionMachine(ctx: OperationContext) {
        try {
            const {environmentId, originPluginId} = await sessionThread(ctx);
            if (!environmentId) throw new Error();
            const environment = await bb.sdk.environments.get({environmentId, signal: ctx.signal});
            return {hostId: environment.hostId, cwd: environment.path ?? undefined, originPluginId};
        } catch {throw new OperationFailure('session_host_not_allowed');}
    }
    // The owner must see exactly what receives the keys: the full command or nothing.
    function cardCommand(argv: string[]) {
        const line = argv.map(a => /[\s"'\\]/.test(a) || !cardText.test(a) ? escapeCardArg(JSON.stringify(a)) : a).join(' ');
        if (line.length > 1500) throw new CodedError('command-too-long', 'A command that needs an approval must fit on its card (1500 characters); put longer logic in a reviewed script file');
        return line;
    }
    // A critical password in a one-off command: one card names the command, the machine and every
    // requested entry; the owner approves it and 1Password confirms on the owner's Mac. Values are
    // read there, handed only to this command on the session machine and concealed in its output.
    // With fallbackDesktop the same card opens the automation vault of an agent profile instead.
    async function execCriticalCommand(argv: string[], keys: Record<string, {item: string; field: string}>, profile: string, timeoutSeconds: number, ctx: OperationContext, fallbackDesktop = false) {
        const load = () => fallbackDesktop ? emergencyAccess(ctx.projectId, profile) : accessFor(ctx.projectId, profile);
        const access = await load();
        const {route: configured} = access;
        if (configured.authentication !== 'desktop' || !configured.requireApproval) throw new Error('Critical access needs an owner-approved desktop profile');
        const session = await sessionMachine(ctx);
        // BB records which plugin started a session; an automation must not fill the owner's screen with cards.
        if (fallbackDesktop && session.originPluginId === 'automations') throw new FallbackRefusal('fallback-not-in-automation', 'A session started by an automation cannot ask for emergency desktop access; nothing was requested');
        const sessionName = await requireHost(session.hostId, 'execution', ctx);
        // Refuse before the card: approving a command that cannot start would read the password for nothing.
        if (!(await host.call('programAvailable', {program: argv[0], ...(session.cwd ? {cwd: session.cwd} : {})}, {hostId: session.hostId, signal: ctx.signal})).available) throw new CodedError('command-not-found', 'The program in argv[0] was not found on the session machine; no card was shown and no password was read');
        const commandLine = cardCommand(argv);
        const label = (fallbackDesktop ? 'Аварийная команда через Touch ID: ' : 'Команда с паролем: ') + (argv[0].split('/').at(-1) ?? 'command').slice(0, 60) + ' (' + Object.keys(keys).join(', ') + ')';
        return journal.run('exec', profile, ctx, async progress => {
            const route = await credentialTarget(configured, ctx);
            // As in migrate, the card takes machine names from the availability checks.
            const credentialName = await requireCredentialHost(route, ctx);
            const display = {...await displayContext({...route, hostId: credentialHost(route)}, ctx), hostLabel: credentialName};
            const items = [...new Set(Object.values(keys).map(k => k.item))].join(', ').slice(0, 120);
            const vaultLabel = inlineCardText(route.vaultLabel ?? '') || 'Название сейфа не настроено';
            const card = fallbackDesktop ? {
                title: 'Аварийный доступ: ' + items, heading: 'Аварийный ручной доступ к ключам автоматизации',
                before: 'Аварийный ручной доступ через 1Password Desktop / Touch ID к сейфу автоматизации «' + vaultLabel + '» (профиль ' + inlineCardText(profile) + ').\n',
                machine: '\nАвторизация 1Password: ' + credentialName, value: 'Ключи получит', concealed: 'они не вернутся',
            } : {title: 'Использовать пароль: ' + items, heading: 'Разовая команда с паролем', before: '', machine: '', value: 'Пароль получит', concealed: 'он не вернётся'};
            await progress('awaiting-approval');
            const decision = await requestApproval({threadId: ctx.threadId, rendererId: 'credential', timeoutMs: approvalTimeoutMs, title: card.title, payload: {mode: 'approve', title: card.heading, profile: inlineCardText(profile), projectId: ctx.projectId, threadId: ctx.threadId, label: inlineCardText(route.label ?? '') || 'Доступ проекта', hostId: credentialHost(route), ...display, vaultId: route.vaultId, vaultLabel, purpose: card.before + 'Команда целиком: ' + commandLine + '\nВыполнится на: ' + sessionName + card.machine + '\n' + card.value + ' только эта команда; в ответ агенту ' + card.concealed + '.', secrets: Object.entries(keys).map(([variable, key]) => ({variable, item: key.item, field: key.field}))}, describeSubmission: () => ({title: 'Critical command approved'})}, {signal: ctx.signal}, progress);
            if (decision.outcome !== 'submitted' || !z.object({approved: z.literal(true)}).strict().safeParse(decision.value).success) return cancelledOutcome(decision);
            // A caller that is gone, for example a CLI ended by an outer time limit, may have started
            // its work another way: from here on nothing may begin, whatever the owner answered.
            const abandoned = () => ctx.signal?.aborted ? cancelledOutcome({outcome: 'cancelled', reason: 'request-aborted'}) : undefined;
            if (abandoned()) return abandoned()!;
            await progress('awaiting-approval', true);
            await requireCredentialHost(route, ctx);
            await requireHost(session.hostId, 'execution', ctx);
            // The owner approved these settings; others would need another card.
            if (JSON.stringify(await load().catch(() => undefined)) !== JSON.stringify(access)) throw new CodedError('routes-changed', 'Access settings changed while the card waited; no key was read');
            await progress('running', true);
            if (abandoned()) return abandoned()!;
            const {bindings} = await host.call('resolveKeys', {route, keys}, {hostId: credentialHost(route), signal: ctx.signal})
                .catch(error => {if (abandoned()) return {bindings: {} as Record<string, string>}; throw error;});
            try {
                if (abandoned()) return abandoned()!;
                return JSON.stringify({completed: true, ...await host.call('execResolved', {argv, bindings, ...(session.cwd ? {cwd: session.cwd} : {}), timeoutSeconds}, {hostId: session.hostId, signal: ctx.signal})});
            }
            finally {for (const key of Object.keys(bindings)) delete bindings[key];}
        }, label, fallbackDesktop ? {fallbackDesktop} : {});
    }
    // Only an explicit request comes here: neither a rate limit nor a used-up budget opens a card.
    async function emergencyAccess(projectId: string, profile: string) {
        const routes = configuredRoutes((await settings.get()).routes);
        const agent = resolveRoute(routes, projectId, profile);
        return {route: fallbackRoute(routes, projectId, agent), agent, owner: resolveRoute(routes, projectId)};
    }
    async function execAgentCommand(argv: string[], keys: Record<string, {item: string; field: string}>, profile: string, timeoutSeconds: number, {refresh, fallbackDesktop, useEmergencyReserve}: {refresh: boolean; fallbackDesktop: boolean; useEmergencyReserve: boolean}, ctx: OperationContext) {
        if (useEmergencyReserve && fallbackDesktop) throw new FallbackRefusal('invalid-input', '--use-emergency-reserve cannot be combined with --fallback-desktop (useEmergencyReserve with fallbackDesktop): desktop access does not use the service account or its daily calls');
        if (fallbackDesktop && refresh) throw new FallbackRefusal('invalid-input', '--fallback-desktop cannot be combined with --refresh or --no-cache (fallbackDesktop with refresh): it does not use the keys kept in memory, so there is nothing to refresh');
        if (fallbackDesktop) return execCriticalCommand(argv, keys, profile, timeoutSeconds, ctx, true);
        // Checked on the server, so an automation cannot write the option into its own command.
        if (useEmergencyReserve && (await sessionMachine(ctx)).originPluginId === 'automations') throw new FallbackRefusal('reserve-not-in-automation', 'A session started by an automation cannot use the emergency reserve of daily 1Password calls; nothing was read');
        const access = await accessFor(ctx.projectId, profile);
        const configuredRoute = access.route;
        if (useEmergencyReserve && configuredRoute.authentication === 'desktop') throw new FallbackRefusal('invalid-input', '--use-emergency-reserve (useEmergencyReserve) works only with a service account profile such as routine: a desktop profile does not use its daily calls');
        if (configuredRoute.authentication === 'desktop') return execCriticalCommand(argv, keys, profile, timeoutSeconds, ctx);
        const {route, cwd, serviceAccountToken} = await agentAccess(profile, ctx);
        const reserveCommand = useEmergencyReserve ? cardCommand(argv) : undefined;
        const label = 'Команда агента: ' + (argv[0].split('/').at(-1) ?? 'command').slice(0, 60) + ' (' + Object.keys(keys).join(', ') + ')';
        return journal.run('exec', profile, ctx, async progress => {
            await progress('running');
            const start = async (client: typeof host) => {
                const cache = await cachePolicy(route.vaultId);
                if (cache.ttlSeconds) cacheMachines.add(route.hostId);
                return client.call('exec', {route, serviceAccountToken, argv, keys, ...(cwd ? {cwd} : {}), timeoutSeconds, cache, refresh}, {hostId: route.hostId, signal: ctx.signal});
            };
            let result = await start(host).catch(error => {
                // This refusal comes before any read and before the command, so it is safe to start again.
                if (reserveCommand !== undefined && errorCode(error) === 'account-reserve-protected') return undefined;
                throw error;
            });
            if (!result) {
                // An agent can write the option, but only the owner can open the reserve: one card, one start.
                const hostLabel = await requireHost(route.hostId, 'execution', ctx);
                const display = {...await displayContext(route, ctx), hostLabel};
                const items = new Set(Object.values(keys).map(key => key.item));
                const left = (await budgetReport(ctx.projectId)).budget24h.totalAvailableForEmergency;
                await progress('awaiting-approval');
                const decision = await requestApproval({threadId: ctx.threadId, rendererId: 'credential', timeoutMs: approvalTimeoutMs, title: 'Аварийный резерв 1Password: ' + [...items].join(', ').slice(0, 120), payload: {mode: 'approve', title: 'Расход аварийного резерва обращений к 1Password', profile: inlineCardText(profile), projectId: ctx.projectId, threadId: ctx.threadId, label: inlineCardText(route.label ?? '') || 'Доступ проекта', hostId: route.hostId, ...display, vaultId: route.vaultId, vaultLabel: inlineCardText(route.vaultLabel ?? '') || 'Название сейфа не настроено', purpose: 'Обычные суточные обращения всех проектов к 1Password исчерпаны. Команде нужно обращений из аварийного резерва: до ' + items.size + (left === null ? '' : ', осталось ' + left) + '.\nКоманда целиком: ' + reserveCommand + '\nВыполнится на: ' + hostLabel + '\nРазрешение действует на один запуск. Ключи получит только эта команда; в ответ агенту они не вернутся.', secrets: Object.entries(keys).map(([variable, key]) => ({variable, item: key.item, field: key.field}))}, describeSubmission: () => ({title: 'Emergency reserve approved for one command'})}, {signal: ctx.signal}, progress);
                if (decision.outcome !== 'submitted' || !z.object({approved: z.literal(true)}).strict().safeParse(decision.value).success) return cancelledOutcome(decision);
                if (ctx.signal?.aborted) return cancelledOutcome({outcome: 'cancelled', reason: 'request-aborted'});
                await progress('awaiting-approval', true);
                await requireHost(route.hostId, 'execution', ctx);
                if (JSON.stringify(await accessFor(ctx.projectId, profile).catch(() => undefined)) !== JSON.stringify(access)) throw new CodedError('routes-changed', 'Access settings changed while the card waited; no key was read');
                await progress('running', true);
                if (ctx.signal?.aborted) return cancelledOutcome({outcome: 'cancelled', reason: 'request-aborted'});
                result = await start(emergencyHost);
            }
            return JSON.stringify({completed: true, ...result});
        }, label, useEmergencyReserve ? {useEmergencyReserve} : {});
    }
    bb.agents.registerTool({name: 'oxi_op_keys', description: 'List the agent keys of the current project (item titles and field names only, never values). Works on the machine of this session without owner approval when the project has automatic agent access.', parameters: z.object({profile: z.string().min(1).max(80).default('routine')}).strict(), execute: ({profile}, ctx) => toolOutcome(() => listAgentKeys(profile, ctx))});
    bb.agents.registerTool({name: 'oxi_op_exec', description: 'Run a command on this session machine with project keys in environment variables. With the default agent profile (routine) it needs no approval. With a critical profile such as default, the owner approves one card naming the command and entries, then 1Password on the owner Mac; use it for one-off work like SSH with a root password (for example sshpass -e with SSHPASS). Map each variable to an item title and field (oxi_op_keys lists agent keys; for critical entries use the exact title the owner gave). Agent keys are reused from memory for a limited time; pass refresh:true only after the target service rejected a key that was replaced in 1Password, never on every run. Pass fallbackDesktop:true only when the owner explicitly asks for emergency manual access while the service account is blocked (op-rate-limited, project-budget-exceeded, account-budget-exceeded): the owner approves a card and 1Password on the owner Mac reads the same agent vault. Never set it on your own after a failure, in a loop or in an automation; it cannot be combined with refresh. Pass useEmergencyReserve:true only when the owner explicitly asks for an urgent command after account-reserve-protected: if ordinary daily calls are used up, the owner approves a card that opens the last calls, kept for manual emergencies, for this one command. It is refused in sessions started by an automation. Key values are removed from the returned output; never print, save or commit them.', parameters: z.object({argv: z.array(z.string()).min(1).max(200), keys: keysSchema, timeoutSeconds: z.number().int().min(1).max(600).default(120), profile: z.string().min(1).max(80).default('routine'), refresh: z.boolean().default(false), fallbackDesktop: z.boolean().default(false), useEmergencyReserve: z.boolean().default(false)}).strict(), execute: ({argv, keys, timeoutSeconds, profile, refresh, fallbackDesktop, useEmergencyReserve}, ctx) => toolOutcome(() => execAgentCommand(argv, keys, profile, timeoutSeconds, {refresh, fallbackDesktop, useEmergencyReserve}, ctx))});
    bb.agents.registerTool({ name: 'oxi_op_run', description: 'Run an owner-configured operation using current project secrets. Only a completion result is returned; command output and secret values are suppressed. Missing routing requires project setup; never fall back to Keychain, chat or shell password commands.', parameters: z.object({ operation: z.string().min(1), profile: profileParameter }).strict(), execute: ({operation, profile}, ctx) => toolOutcome(() => runConfigured(operation, profile, ctx)) });
    async function inspectVault(kind: 'inventory' | 'check' | 'verify', profile: string, registryTitle: string | undefined, ctx: OperationContext) {
        const configuredAccess = await accessFor(ctx.projectId, profile);
        const route = await target(configuredAccess.route, ctx);
        const access = {...configuredAccess, route};
        if (kind === 'inventory' && route.authentication !== 'desktop') throw new Error('Registry inventory requires owner desktop access');
        const title = kind === 'inventory' ? 'Сверка служебных сейфов' : kind === 'verify' ? 'Проверка записи и чтения в сейфе' : 'Проверка доступа к сейфу';
        const purpose = kind === 'inventory'
            ? 'Прочитать только служебный реестр и сопоставить названия и ID указанных в нём сейфов. Содержимое проектных и личных записей не читается; права не меняются.'
            : kind === 'verify' ? 'Создать одну случайную тестовую запись, независимо сравнить её поля и удалить только эту запись.' : 'Проверить доступ к настроенному сейфу без чтения его записей.';
        return journal.run(kind, profile, ctx, async progress => {
            await requireBudget(kind, {route});
            await requireCredentialHost(route,ctx);
            const approval = route.requireApproval || route.authentication === 'desktop';
            if (approval) {
                const display = await displayContext({...route, hostId: credentialHost(route)}, ctx);
                await progress('awaiting-approval');
                const decision = await requestApproval({threadId: ctx.threadId, rendererId: 'credential', timeoutMs: kind === 'check' ? approvalTimeoutMs : setupTimeoutMs, title: 'Настройка 1Password: ' + title.toLowerCase(), payload: {mode: 'approve', title, purpose, profile: route.profile, projectId: ctx.projectId, threadId: ctx.threadId, label: route.label ?? 'Доступ проекта', hostId: credentialHost(route), ...display, vaultId: route.vaultId, vaultLabel: route.vaultLabel ?? 'Название сейфа не настроено', secrets: registryTitle ? [{item: registryTitle, field: 'Служебная заметка'}] : []}, describeSubmission: () => ({title: 'Vault operation approved (no credential values)'})}, {signal: ctx.signal}, progress);
                if (decision.outcome !== 'submitted' || !z.object({approved: z.literal(true)}).strict().safeParse(decision.value).success) return cancelledOutcome(decision);
            }
            if(approval)await progress('awaiting-approval',true);
            await requireCredentialHost(route,ctx);
            await progress('running', approval);
            if (kind === 'inventory') return JSON.stringify(await host.call('inventory', {route, registryTitle: registryTitle!}, {hostId: credentialHost(route), signal: ctx.signal}));
            if (kind === 'check') return JSON.stringify(await host.call('check', access, {hostId: credentialHost(route), signal: ctx.signal}));
            const result = await host.call('verify', access, {hostId: credentialHost(route), signal: ctx.signal});
            const verification = {...result, at: new Date().toISOString()};
            await bb.storage.kv.set('verification:' + ctx.projectId + ':' + profile, verification);
            return JSON.stringify(verification);
        }, title);
    }
    bb.agents.registerTool({name: 'oxi_op_inventory', description: 'Ask the owner to approve reading the configured service registry before desktop CLI authorization. Returns only vault metadata. Completion resumes this session through the native BB tool lifecycle.', parameters: z.object({profile: profileParameter, title: z.string().min(1).max(160)}).strict(), execute: ({profile, title}, ctx) => toolOutcome(() => inspectVault('inventory', profile, title, ctx))});
    async function inspectHost(hostId: string, fallbackName: string, signal?: AbortSignal): Promise<{name: string; status: string}> {
        if (signal?.aborted) throw new CodedError('cancelled', 'Operation cancelled');
        try {
            const machine = await bb.sdk.hosts.get({hostId, signal});
            if (machine.id === hostId) return {name: machine.name, status: machine.status};
        } catch (error) {
            if (signal?.aborted) throw error;
        }
        return {name: fallbackName, status: 'unavailable'};
    }
    async function diagnose(projectId:string,profile:string,signal?:AbortSignal) {
        const values=await settings.get();
        const route=resolveRoute(configuredRoutes(values.routes),projectId,profile);
        const candidates=route.desktopHosts?.map(x=>x.hostId)??[credentialHost(route)];
        const sources=await Promise.all(candidates.map(hostId=>inspectHost(hostId,hostId,signal)));
        const source=sources.find(x=>x.status==='connected')??sources[0];
        const target=await inspectHost(route.hostId,route.hostLabel??route.hostId,signal);
        let tokenConfigured:boolean|null=null;
        if(route.tokenSetting==='serviceAccountToken')tokenConfigured=!!values.serviceAccountToken;
        if(route.tokenSetting==='projectServiceAccounts'){
            try {const tokens=z.record(z.string(),z.record(z.string(),z.string().min(1))).parse(JSON.parse(values.projectServiceAccounts));tokenConfigured=Object.hasOwn(tokens,projectId)&&Object.hasOwn(tokens[projectId],profile);}
            catch {tokenConfigured=false;}
        }
        return {authentication:route.authentication,credentialHost:{name:source.name,status:source.status},ownerMachines:route.authentication==='desktop'?sources.map(x=>({name:x.name,status:x.status})):[],agentCommands:route.allowAgentCommands,sessionMachines:Object.keys(route.sessionHosts??{}).length,executionHost:{name:target.name,status:target.status},requiresApproval:route.requireApproval,operationCount:route.operations.length,serviceTokenConfigured:route.authentication==='service-account'?tokenConfigured:false,credentialCalls:0,...await cacheReport(projectId,route),...await budgetReport(projectId)};
    }
    bb.agents.registerTool({name: 'oxi_op_history', description: 'Recover up to 30 recent operations for this project and session. Settled records expire after seven days. Contains no credential values. Missing, running or needs-review does not prove that a write was undone; inspect before retrying.', parameters: z.object({}).strict(), execute: async (_, ctx) => JSON.stringify(await journal.list(ctx))});
    async function approvalTest(profile:string, ctx:OperationContext) {
        const {route}=await accessFor(ctx.projectId,profile);
        const display=await displayContext(route,ctx);
        const cards:{submitted:boolean}[]=[];
        for(let index=1;index<=2;index++) {
            const result=await journal.run('approval-test',profile,ctx,async progress=>{
                await progress('awaiting-approval');
                const decision=await requestApproval({threadId:ctx.threadId,rendererId:'credential',timeoutMs:approvalTimeoutMs,title:'Проверка подтверждения '+index+' из 2 — без секретов',payload:{mode:'approve',title:'Проверка подтверждения '+index+' из 2',projectId:ctx.projectId,threadId:ctx.threadId,profile,label:'Диагностика подтверждения',hostId:route.hostId,...display,vaultId:route.vaultId,vaultLabel:'Не используется',purpose:'Только проверка доставки и отправки карточки. 1Password не вызывается, команды не выполняются, секреты не читаются. После первого подтверждения появится вторая карточка.',secrets:[]},describeSubmission:()=>({title:'Diagnostic approval submitted; no credentials accessed'})},{signal:ctx.signal},progress);
                if(decision.outcome!=='submitted'||!z.object({approved:z.literal(true)}).strict().safeParse(decision.value).success)return cancelledOutcome(decision);
                await progress('running',true);
                return JSON.stringify({submitted:true,credentialCalls:0});
            });
            const submitted=!result.startsWith('Cancelled');
            cards.push({submitted});if(!submitted)break;
        }
        return JSON.stringify({cards,credentialCalls:0});
    }
    bb.agents.registerTool({name:'oxi_op_approval_test',description:'Diagnose two sequential native BB approval cards without contacting 1Password, reading secrets or executing commands. Each card waits ten minutes. Run only for owner-requested approval delivery diagnosis; do not retry cancelled tests automatically.',parameters:z.object({profile:z.string().min(1).max(80).default('default')}).strict(),execute:({profile},ctx)=>toolOutcome(()=>approvalTest(profile,ctx))});
    const notifyOption = {type: 'boolean' as const, description: 'Return a completion notice to this same BB session, including after it becomes idle', default: false};
    async function interactiveCli(ctx: OperationContext, notify: boolean, work: () => Promise<string>) {
        ctx.notifyCompletion = notify;
        let result: {exitCode: number; stdout: string; stderr?: string};
        try {result = {exitCode: 0, stdout: await work()};}
        catch (error) {
            // Rejected input starts nothing, so history has no record to point to.
            if (!notify || errorCode(error) === 'invalid-input') throw error;
            result = {exitCode: 1, stdout: JSON.stringify({completed: false, message: 'Operation failed; inspect oxi-op history before retrying.'})};
        }
        return result;
    }
    bb.cli.register(defineCli({ name: 'oxi-op', summary: 'Project-scoped 1Password operations', commands: {
            'approval-test':cliCommand({summary:'Diagnose two sequential approval cards without credentials or commands',options:{profile:{type:'string',description:'Configured same-project profile for labels only',default:'default'}},async run(input,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');return {exitCode:0,stdout:await approvalTest(input.options.profile,{projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal})};}}),
            'service-health':cliCommand({
                summary:'Check one service profile with a fixed CLI call budget',
                options:{profile:{type:'string',description:'Service profile',default:'routine'},
                    budget:{type:'string',description:'1 for vault access, 2 to include rate limits',required:true}},
                async run(input,ctx){
                    if (!ctx.projectId || !ctx.threadId) throw new Error('Run from a BB thread');
                    const budget=parseInput(z.enum(['1','2']), input.options.budget, '--budget')==='1'?1:2;
                    const context={projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal};
                    const configured=await accessFor(ctx.projectId,input.options.profile);
                    if (configured.route.authentication!=='service-account') throw new Error('Service account required');
                    const route=await target(configured.route,context);
                    await requireBudget('serviceHealth',{route,budget});
                    await requireCredentialHost(route,context);
                    if (route.requireApproval) {
                        const decision=await bb.ui.requestInput({threadId:ctx.threadId,rendererId:'credential',timeoutMs:approvalTimeoutMs,
                            title:'Проверить служебный аккаунт',payload:{mode:'approve',title:'Проверка доступа',projectId:ctx.projectId,threadId:ctx.threadId,
                            ...await displayContext(route,context),hostId:route.hostId,profile:route.profile,label:route.label??route.profile,
                            vaultId:route.vaultId,vaultLabel:route.vaultLabel??route.vaultId,secrets:[],
                            purpose:budget===1?'Проверить доступ к сейфу одним вызовом CLI':'Проверить доступ и лимиты двумя вызовами CLI'},
                            describeSubmission:()=>({title:'Service check approved'})},{signal:ctx.signal});
                        if (decision.outcome!=='submitted' || !z.object({approved:z.literal(true)}).strict().safeParse(decision.value).success)
                            return {exitCode:1,stdout:cancelledOutcome(decision)};
                    }
                    if (JSON.stringify(await accessFor(ctx.projectId,input.options.profile))!==JSON.stringify(configured))
                        throw new CodedError('routes-changed','Service profile changed');
                    const report=await host.call('serviceHealth',{...configured,route,budget},{hostId:route.hostId,signal:ctx.signal})
                        .catch(error=>{throw isBudgetRefusal(error)?error:new CodedError('health-unverified','Service check unavailable');});
                    return {exitCode:0,stdout:JSON.stringify({at:new Date().toISOString(),budget,...report})};
                },
            }),
            diagnose:cliCommand({summary:'Inspect routing and machine availability without contacting 1Password',options:{profile:{type:'string',description:'Configured access profile',default:'default'}},async run(input,ctx){if(!ctx.projectId)throw new Error('Run in a BB project');return {exitCode:0,stdout:JSON.stringify(await diagnose(ctx.projectId,input.options.profile,ctx.signal))};}}),
            automate:cliCommand({summary:'Approve issuing agent-reader and key-intake service accounts for project automation vaults',options:{notify:notifyOption,projects:{type:'string',description:'Comma-separated exact target BB project IDs',required:true},profile:{type:'string',description:'Existing owner desktop setup profile in this session project',required:true},host:{type:'string',description:'Default execution machine ID used for scope proofs',required:true},'session-hosts':{type:'string',description:'JSON object of allowed machine IDs to absolute op paths',required:true},'resume-only':{type:'boolean',description:'Only continue from tokens an earlier approval saved; never open a new approval',default:false},reissue:{type:'boolean',description:'Replace configured agent access with new accounts after one approval',default:false},'expires-in':{type:'string',description:'Optional account lifetime such as 90d; accounts never expire by default'}},async run(input,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');const hosts=parseJson(sessionHostsSchema, input.options['session-hosts'], '--session-hosts');const context={projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal};return interactiveCli(context,input.options.notify,()=>automate(input.options.projects.split(',').map(x=>x.trim()).filter(Boolean),input.options.profile,input.options.host,hosts,context,input.options['resume-only'],{reissue:input.options.reissue,expiresIn:input.options['expires-in']===undefined?undefined:parseInput(z.string().regex(/^[1-9][0-9]{0,3}[dhw]$/), input.options['expires-in'], '--expires-in')}));}}),
            keys:cliCommand({summary:'List agent key titles and field names for this project; never values',options:{profile:{type:'string',description:'Agent access profile',default:'routine'}},async run(input,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');return {exitCode:0,stdout:await listAgentKeys(input.options.profile,{projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal})};}}),
            exec:cliCommand({summary:'Run a command on this session machine with project agent keys; values are concealed in output',options:{argv:{type:'string',description:'JSON array: program and arguments',required:true},keys:{type:'string',description:'JSON object: VARIABLE to {item, field}',required:true},timeout:{type:'string',description:'Seconds, 1-600',default:'120'},profile:{type:'string',description:'Agent access profile',default:'routine'},refresh:{type:'boolean',description:'Read the keys from 1Password again unless they were read within the cooldown',default:false},'no-cache':{type:'boolean',description:'Same as --refresh',default:false},'fallback-desktop':{type:'boolean',description:'Emergency manual access to the keys of an agent profile: the owner approves a card and 1Password on the owner Mac (Touch ID), without the service account. Not with --refresh or --no-cache',default:false},'use-emergency-reserve':{type:'boolean',description:'Manual emergencies only: when ordinary daily service-account calls are used up, the owner approves a card that opens the reserve for this one command. Refused in sessions started by an automation',default:false}},async run(input,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');const argv=parseJson(z.array(z.string()).min(1).max(200), input.options.argv, '--argv');const keys=parseJson(keysSchema, input.options.keys, '--keys', ['item','field']);const seconds=parseInput(z.coerce.number().int().min(1).max(600), input.options.timeout, '--timeout');const text=await execAgentCommand(argv,keys,input.options.profile,seconds,{refresh:input.options.refresh||input.options['no-cache'],fallbackDesktop:input.options['fallback-desktop'],useEmergencyReserve:input.options['use-emergency-reserve']},{projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal});if(text.startsWith('Cancelled'))return {exitCode:1,stdout:text};const result=JSON.parse(text);return {exitCode:result.exitCode===0?0:1,stdout:JSON.stringify(result)};}}),
            'cache-clear':cliCommand({summary:'Forget the agent keys of this project kept in memory, so the next command reads 1Password again',async run(_,ctx){if(!ctx.projectId)throw new Error('Run in a BB project');return {exitCode:0,stdout:JSON.stringify(await clearProjectCache(ctx.projectId))};}}),
            selftest:cliCommand({summary:'Prove agent keys of this session project end to end on listed machines with one synthetic key; never opens a form',options:{hosts:{type:'string',description:'Comma-separated machine IDs from the agent route',required:true}},async run(input,ctx){
                if(!ctx.projectId)throw new Error('Run in a BB project');
                const projectId=ctx.projectId;
                const values=await settings.get();const routes=configuredRoutes(values.routes);
                const reader=resolveRoute(routes,projectId,'routine');const intake=resolveRoute(routes,projectId,'intake');
                const tokens=storedTokens(values.projectServiceAccounts)[projectId]??{};
                if(!tokens.routine||!tokens.intake||!reader.allowAgentCommands||!reader.sessionHosts)throw new Error('Agent access is not configured for this project');
                const hosts=input.options.hosts.split(',').map(x=>x.trim()).filter(Boolean);
                if(!hosts.length||hosts.some(h=>!Object.hasOwn(reader.sessionHosts!,h)))throw new Error('List machines from the agent route');
                await requireBudget('store',{route:intake});
                const title='OXI OP selftest '+randomUUID();const value=randomUUID()+randomUUID();
                const expected=createHash('sha256').update(value).digest('hex');
                const rows:Record<string,unknown>[]=[];
                try{
                    const stored=await host.call('store',{route:intake,serviceAccountToken:tokens.intake,title,username:'synthetic-selftest',password:value},{hostId:intake.hostId,signal:ctx.signal});
                    if('failed' in stored)throw new CodedError(stored.code,'Synthetic intake failed');
                    for(const hostId of hosts){
                        const route={...reader,hostId,opBinary:reader.sessionHosts![hostId]};
                        try{
                            const listed=await host.call('listKeys',{route,serviceAccountToken:tokens.routine},{hostId,signal:ctx.signal});
                            const result=await host.call('exec',{route,serviceAccountToken:tokens.routine,argv:['/bin/sh','-c','test -z "${OP_SERVICE_ACCOUNT_TOKEN:-}" || exit 7; if command -v sha256sum >/dev/null; then printf %s "$K" | sha256sum; else printf %s "$K" | shasum -a 256; fi; printf "%s\\n" "$K"'],keys:{K:{item:title,field:'password'}},timeoutSeconds:60},{hostId,signal:ctx.signal});
                            rows.push({hostId,keyListed:listed.items.some(x=>x.item===title&&x.fields.includes('password')),exitCode:result.exitCode,valueMatched:result.output.includes(expected),valueConcealed:!result.output.includes(value)&&result.output.includes('<concealed>')});
                        }catch(error){rows.push({hostId,failed:failureReason(error)});}
                    }
                }finally{
                    const cleanup=await host.call('deleteSelftest',{route:intake,serviceAccountToken:tokens.intake,title},{hostId:intake.hostId,signal:AbortSignal.timeout(120_000)}); // cleanup must outlive a cancelled run
                    rows.push({cleanedUp:cleanup.deleted});
                }
                const ok=rows.filter(r=>'hostId' in r).every(r=>r.keyListed===true&&r.exitCode===0&&r.valueMatched===true&&r.valueConcealed===true);
                return {exitCode:ok?0:1,stdout:JSON.stringify({passed:ok,machines:rows})};
            }}),
            overview:cliCommand({summary:'Approve a metadata-only map of service vaults; prints it after approval',options:{notify:notifyOption,profile:{type:'string',description:'Owner desktop setup profile',required:true},registry:{type:'string',description:'Service registry item title in the setup vault'}},async run(input,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');const context={projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal};return interactiveCli(context,input.options.notify,()=>overview(input.options.profile,input.options.registry,context));}}),
            doctor:cliCommand({summary:'Check vault structure against the Oxi Op scheme after one approval; prints findings first',options:{profile:{type:'string',description:'Owner desktop setup profile',required:true},registry:{type:'string',description:'Service registry item title in the setup vault'}},async run(input,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');const result=await interactiveCli({projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal},false,()=>overview(input.options.profile,input.options.registry,{projectId:ctx.projectId!,threadId:ctx.threadId!,signal:ctx.signal}));if(result.stdout.startsWith('{')){const report=JSON.parse(result.stdout);result.stdout=JSON.stringify({ok:report.findings.length===0&&report.complete,findings:report.findings,complete:report.complete});}return result;}}),
            tidy:cliCommand({summary:'Approve an ordered clean-up plan: compare by value, move, archive, delete empty unused vaults',options:{notify:notifyOption,profile:{type:'string',description:'Owner desktop setup profile',required:true},plan:{type:'string',description:'JSON array of steps (same, move, archive, delete-vault)',required:true}},async run(input,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');const context={projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal};return interactiveCli(context,input.options.notify,()=>tidy(input.options.profile,input.options.plan,context));}}),
            migrate:cliCommand({summary:'Approve importing local secret files into vaults, or replacing imported values with op:// references',options:{notify:notifyOption,profile:{type:'string',description:'Owner desktop setup profile',required:true},mode:{type:'string',description:'import or reference',required:true},plan:{type:'string',description:'JSON array of {file, title, kind: env|document, vaultId, vaultLabel}',required:true},'source-host':{type:'string',description:'Machine that holds the files: session (the machine of this session) or credential (the owner machine that authorises 1Password)',default:'session'},'archive-dir':{type:'string',description:'Reference mode: absolute folder that receives imported key files (never deleted); without it they stay in place'}},async run(input,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');const mode=parseInput(z.enum(['import','reference']), input.options.mode, '--mode');const sourceMode=parseInput(z.enum(['session','credential']), input.options['source-host'], '--source-host');const context={projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal};return interactiveCli(context,input.options.notify,()=>migrate(input.options.profile,mode,sourceMode,input.options.plan,context,input.options['archive-dir']));}}),
            'connect-many':cliCommand({summary:'Approve a bounded explicit list of project vault connections',options:{notify:notifyOption,projects:{type:'string',description:'JSON array of projectId and optional exact existingVaultId',required:true},profile:{type:'string',description:'Existing owner desktop setup profile',required:true}},async run(input,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');const context={projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal};return interactiveCli(context,input.options.notify,()=>connectMany(input.options.projects,input.options.profile,context));}}),
            connect: cliCommand({summary:'Approve creating a dedicated vault and default project route',options:{notify:notifyOption,project:{type:'string',description:'Exact target BB project ID',required:true},profile:{type:'string',description:'Existing owner desktop setup profile in this session project',required:true}},async run(input,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');const context={projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal};return interactiveCli(context,input.options.notify,()=>connectProject(input.options.project,input.options.profile,context));}}),
            'display-status':cliCommand({summary:'Read form rendering receipts for this session; never contacts 1Password',async run(_,ctx){if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');return {exitCode:0,stdout:JSON.stringify(await journal.displayStatus({projectId:ctx.projectId,threadId:ctx.threadId}))};}}),
            'display-test':cliCommand({summary:'Show a diagnostic form without reading or using any credentials',options:{profile:{type:'string',description:'Configured profile used for display names only',default:'default'}},async run(input,ctx){
                if(!ctx.projectId||!ctx.threadId)throw new Error('Run from a BB thread');
                const {route}=await accessFor(ctx.projectId,input.options.profile);
                const display=await displayContext({...route,hostId:credentialHost(route)},{projectId:ctx.projectId,threadId:ctx.threadId,signal:ctx.signal});
                const decision=await bb.ui.requestInput({threadId:ctx.threadId,rendererId:'credential',timeoutMs:approvalTimeoutMs,title:'Проверка отображения формы — без доступа к секретам',payload:{mode:'approve',title:'Проверка отображения формы',purpose:'Только проверка интерфейса BB. 1Password не вызывается, пароли не читаются. Нажимать разрешение не требуется.',profile:route.profile,projectId:ctx.projectId,threadId:ctx.threadId,label:'Диагностика интерфейса',hostId:credentialHost(route),...display,vaultId:route.vaultId,vaultLabel:route.vaultLabel??'Не используется',secrets:[]},describeSubmission:()=>({title:'Display test submitted; no credentials accessed'})},{signal:ctx.signal});
                return {exitCode:0,stdout:JSON.stringify({submitted:decision.outcome==='submitted',credentialCalls:0})};
            }}),
            history: cliCommand({summary: 'Recover operation states and safe results for this project and session without contacting op', async run(_, ctx) {if (!ctx.threadId || !ctx.projectId) throw new Error('Run from a BB thread'); return {exitCode: 0, stdout: JSON.stringify(await journal.list({threadId: ctx.threadId, projectId: ctx.projectId}))};}}),
            inventory: cliCommand({summary: 'Approve reading a service vault registry before invoking desktop op', options: {notify: notifyOption, profile: {type: 'string', description: 'Owner-configured registry profile', default: 'default'}, title: {type: 'string', description: 'Registry item title', required: true}}, async run(input, ctx) {
                if (!ctx.threadId || !ctx.projectId) throw new Error('Run from a BB thread');
                const context = {projectId: ctx.projectId, threadId: ctx.threadId, signal: ctx.signal};
                return interactiveCli(context, input.options.notify, () => inspectVault('inventory', input.options.profile, input.options.title, context));
            }}),
            run: cliCommand({summary: 'Use a configured secret operation with the same BB approval as the agent tool', positionals: [{name: 'operation', description: 'Configured operation name', required: true}], options: {notify: notifyOption, profile: {type: 'string', description: 'Configured access profile', default: 'default'}}, async run(input, ctx) {if (!ctx.threadId || !ctx.projectId) throw new Error('Run from a BB thread'); const context = {threadId: ctx.threadId, projectId: ctx.projectId, signal: ctx.signal}; return interactiveCli(context, input.options.notify, () => runConfigured(input.positionals.operation, input.options.profile, context));}}),
            verify: cliCommand({summary: 'Approve creating, comparing and removing one synthetic test item', options: {notify: notifyOption, profile: {type: 'string', description: 'Configured access profile', default: 'default'}}, async run(input, ctx) {if (!ctx.projectId || !ctx.threadId) throw new Error('Run from a BB thread'); const context = {projectId: ctx.projectId, threadId: ctx.threadId, signal: ctx.signal}; return interactiveCli(context, input.options.notify, () => inspectVault('verify', input.options.profile, undefined, context));}}),
            check: cliCommand({summary: 'Approve checking the configured vault without reading records', options: {notify: notifyOption, profile: {type: 'string', description: 'Configured access profile', default: 'default'}}, async run(input, ctx) {if (!ctx.projectId || !ctx.threadId) throw new Error('Run from a BB thread'); const context = {projectId: ctx.projectId, threadId: ctx.threadId, signal: ctx.signal}; return interactiveCli(context, input.options.notify, () => inspectVault('check', input.options.profile, undefined, context));}}),
            status: cliCommand({ summary: 'Check the current project route without reading credentials', options: { profile: { type: 'string', description: 'Configured access profile', default: 'default' } }, async run(input, ctx) { if (!ctx.projectId)
                    throw new Error('Run in a BB project'); const { route } = await accessFor(ctx.projectId, input.options.profile); return { exitCode: 0, stdout: JSON.stringify({ configured: true, ...(ctx.threadId ? await displayContext(route, {projectId: ctx.projectId, threadId: ctx.threadId, signal: ctx.signal}) : {}), profile: route.profile, hostId: route.hostId, vaultId: route.vaultId, authentication: route.authentication, requireApproval: route.requireApproval, operations: route.operations.map(x => x.name), lastVerification: await bb.storage.kv.get('verification:'+ctx.projectId+':'+input.options.profile) ?? null, ...await cacheReport(ctx.projectId, route), ...await budgetReport(ctx.projectId) }) }; } }),
            store: cliCommand({ summary: 'Open a private credential form', positionals: [{ name: 'title', description: 'Item title', required: true }], options: { notify: notifyOption, username: { type: 'string', description: 'Account name', default: '' }, profile: { type: 'string', description: 'Configured access profile', default: 'default' } }, async run(input, ctx) { if (!ctx.threadId || !ctx.projectId)
                    throw new Error('Run from a BB thread'); const context = {threadId: ctx.threadId, projectId: ctx.projectId, signal: ctx.signal}; return interactiveCli(context, input.options.notify, () => store(input.positionals.title, input.options.username, input.options.profile, context)); } })
        } }));
}
