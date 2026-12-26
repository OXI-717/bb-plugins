import {registryInventory} from './registry.js';
import {matchesItem,loginPlan} from './intake.js';
import {runTaskProcess} from './task-process.js';
import { experimental_defineHostEntry, type ExperimentalHostRpcContext, type ExperimentalHostWorkerLease } from '@get-bb/plugin-sdk/host';
import { randomUUID } from 'node:crypto';
import { contract, referencedItems, storeFailureCode, type Route } from './contract.js';
import { CodedError, errorCode, keyReadFailure, opJson, withUpstreamCalls } from './errors.js';
import { createKeyCache } from './cache.js';
import { runProcess, runOwnedProcess, brokerRunner, brokerServes, serviceHealth, storeFields, storeCredential, serviceEnvironment, readOperationBindings, executeOperationBindings, provisionProjectVault, issueServiceAccounts, probeServiceScope, listVaultKeys, execWithKeys, keyReader, readKeyItem, runCommand, overviewVaults, execResolved, runTidy, programAvailable, importFiles, replaceWithReferences, prepareMigrationVault, readMigrationFile, importMigrationPayload, hashMigrationTarget, applyMigrationReference } from './core.js';
const pending = new Set<string>();
// BB stops an idle worker after a few minutes, and the cache with it. The lease keeps the worker
// while there are keys or field names in memory and ends with the last of them.
let lease: ExperimentalHostWorkerLease | undefined;
const keyCache = createKeyCache(() => {
    void lease?.dispose().catch(() => {});
    lease = undefined;
});
function retain(ctx: ExperimentalHostRpcContext) {
    if (lease || !keyCache.size) return;
    try {lease = ctx.experimental_retainWorker();} catch {/* The call has ended; the next one tries again. */}
}
type Meter = {calls: number};
// Calls of recent execs, for a server that lost the answer.
const recentUsage = new Map<string, Meter>();
type Metered = {route?: Route; requestId?: string};
/** Report how many op calls a service account made, whether the work succeeds or fails. */
const metered = <Input extends object, Output extends object>(work: (input: Input, ctx: ExperimentalHostRpcContext, meter: Meter) => Promise<Output>) =>
    async (input: Input, ctx: ExperimentalHostRpcContext) => {
        const meter = {calls: 0};
        const {route, requestId}: Metered = input;
        if (route && route.authentication !== 'service-account') return work(input, ctx, meter);
        if (requestId) recentUsage.set(requestId, meter);
        while (recentUsage.size > 200) recentUsage.delete(recentUsage.keys().next().value!);
        try {return {...await work(input, ctx, meter), upstreamCalls: meter.calls};}
        catch (error) {throw withUpstreamCalls(error, meter.calls);}
    };
const counting = (meter: Meter, run: typeof runProcess): typeof runProcess => (binary, args, env, input, signal) => {
    if (!signal?.aborted) meter.calls++;
    return run(binary, args, env, input, signal);
};
// Owner-approved (desktop) op calls go through the OXI Op broker service when the route names
// one, so macOS and 1Password authorise one long-lived service instead of each call.
const runOp = (route: Route, meter: Meter = {calls: 0}): typeof runProcess =>
    counting(meter, (binary, args, env, input, signal) =>
        route.authentication === 'desktop' && route.opBroker && brokerServes(args) ? brokerRunner(route.opBroker)(binary, args, env, input, signal) : runProcess(binary, args, env, input, signal));
async function environment(route: Route, signal: AbortSignal, serviceAccountToken?: string) {
    if (signal.aborted)
        throw new Error('Operation cancelled');
    if (route.authentication === 'desktop') {
        const env: NodeJS.ProcessEnv = { ...process.env, OP_BIOMETRIC_UNLOCK_ENABLED: 'true' };
        for (const key of Object.keys(env))
            if (key === 'OP_SERVICE_ACCOUNT_TOKEN' || key.startsWith('OP_SESSION') || key.startsWith('OP_CONNECT') || key === 'OP_RUN_NO_MASKING')
                delete env[key];
        return env;
    }
    return serviceEnvironment(route.tokenSetting ? serviceAccountToken ?? '' : process.env[route.tokenEnvironment!] ?? '');
}
export default experimental_defineHostEntry({ contract, handlers: {
        resolve: async ({route, operation}, ctx) => {
            const runner: typeof runProcess = (_binary, args, env, input, signal) => runOp(route)(route.opBinary, ['--account', route.accountId!, ...args], env, input, signal);
            return {bindings: await readOperationBindings(runner, await environment(route, ctx.signal), route, operation, ctx.signal)};
        },
        execute: async ({route, operation, bindings}, ctx) => {
            if (route.authentication !== 'desktop' || !route.requireApproval || !route.credentialHostId) throw new Error('Remote execution requires approved desktop access');
            await executeOperationBindings(runOwnedProcess, process.env, route, operation, bindings, ctx.signal);
            return {completed: true as const};
        },
        provisionVault: async ({route, projectId, name, existingVaultId}, ctx) => {
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Project setup requires owner desktop approval');
            const runner: typeof runProcess = (_binary, args, env, input, signal) => runOp(route)(route.opBinary, ['--account', route.accountId!, ...args], env, input, signal);
            return provisionProjectVault(runner, await environment(route, ctx.signal), projectId, name, ctx.signal, existingVaultId);
        },
        issueServiceAccounts: async ({route, ...request}, ctx) => {
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Service account issuance requires owner desktop approval');
            const runner: typeof runProcess = (_binary, args, env, input, signal) => runOp(route)(route.opBinary, ['--account', route.accountId!, ...args], env, input, signal);
            return issueServiceAccounts(runner, await environment(route, ctx.signal), request, ctx.signal);
        },
        listKeys: metered(async ({route, serviceAccountToken, cache: policy, maxUpstreamCalls, upstreamAvailable}, ctx, meter) => {
            if (route.authentication !== 'service-account') throw new Error('Key listing requires a service account');
            const runner: typeof runProcess = (_binary, args, env, input, signal) => runOp(route, meter)(route.opBinary, args, env, input, signal);
            const env = await environment(route, ctx.signal, serviceAccountToken);
            const {projectId, profile, hostId, vaultId} = route;
            try {
                return await keyCache.list({
                    scope: {projectId, profile, hostId, vaultId, token: serviceAccountToken}, policy, signal: ctx.signal,
                    read: names => listVaultKeys(runner, env, vaultId, ctx.signal, maxUpstreamCalls, upstreamAvailable, names),
                });
            } finally {retain(ctx);}
        }),
        exec: metered(async ({route, serviceAccountToken, argv, keys, cwd, timeoutSeconds, cache: policy, refresh, maxUpstreamCalls, upstreamAvailable}, ctx, meter) => {
            if (route.authentication !== 'service-account' || route.requireApproval || !route.allowAgentCommands) throw new Error('Agent commands are not enabled for this access profile');
            const env = await environment(route, ctx.signal, serviceAccountToken);
            const {projectId, profile, hostId, vaultId} = route;
            // A value that will be reused must come from 1Password, not from the CLI's own cache.
            const options = policy?.ttlSeconds ? ['--cache=false'] : [];
            const reader = keyCache.open({
                scope: {projectId, profile, hostId, vaultId, token: serviceAccountToken}, policy, keys: Object.values(keys), refresh, maxUpstreamCalls, upstreamAvailable, signal: ctx.signal,
                fetch: (item, signal) => readKeyItem(runOp(route, meter), route.opBinary, env, vaultId, item, signal, options),
            });
            const command: typeof runCommand = (...args) => {
                retain(ctx);
                return runCommand(...args);
            };
            const result = await execWithKeys(runProcess, command, env, vaultId, argv, keys, cwd, timeoutSeconds * 1000, ctx.signal, reader.read);
            return {...result, ...(policy ? {cache: reader.usage} : {})};
        }),
        clearCache: async selection => ({cleared: keyCache.clear(selection)}),
        cacheStatus: async ({projectId}) => keyCache.status(projectId),
        upstreamUsage: async ({requestId}) => ({upstreamCalls: recentUsage.get(requestId)?.calls ?? null}),
        describeScope: metered(async ({opBinary, serviceAccountToken}, ctx, meter) => {
            if (ctx.signal.aborted) throw new Error('Operation cancelled');
            const vaults = opJson(await counting(meter, runProcess)(opBinary, ['vault', 'list', '--format=json'], serviceEnvironment(serviceAccountToken), undefined, ctx.signal));
            if (!Array.isArray(vaults) || vaults.length > 20) throw new CodedError('scope-differs', 'Service account scope differs from the automation vault');
            return {vaults: vaults.map((v: {id: unknown; name: unknown}) => ({id: String(v.id), name: String(v.name)}))};
        }),
        deleteSelftest: metered(async ({route, serviceAccountToken, title}, ctx, meter) => {
            if (route.authentication !== 'service-account') throw new Error('Self-test cleanup requires a service account');
            const env = await environment(route, ctx.signal, serviceAccountToken);
            const op = async (args: string[]) => runOp(route, meter)(route.opBinary, args, env, undefined, ctx.signal);
            const items = opJson(await op(['item', 'list', '--vault', route.vaultId, '--format=json'])).filter((x: {title: string}) => x.title === title);
            for (const item of items) await op(['item', 'delete', item.id, '--vault', route.vaultId]);
            if (opJson(await op(['item', 'list', '--vault', route.vaultId, '--format=json'])).some((x: {title: string}) => x.title === title)) throw new Error('Self-test cleanup could not be confirmed');
            return {deleted: items.length};
        }),
        serviceHealth: metered(async ({route,serviceAccountToken,budget},ctx,meter)=>{
            if (route.authentication!=='service-account') throw new CodedError('invalid-profile','Service account required');
            const runner:typeof runProcess=(_,args,env,input,signal)=>runOp(route,meter)(route.opBinary,args,env,input,signal);
            return serviceHealth(runner,await environment(route,ctx.signal,serviceAccountToken),route.vaultId,budget,ctx.signal);
        }),
        probeScope: metered(async ({route, serviceAccountToken}, ctx, meter) => {
            if (route.authentication !== 'service-account') throw new Error('Scope probes require a service account');
            const runner: typeof runProcess = (_binary, args, env, input, signal) => runOp(route, meter)(route.opBinary, args, env, input, signal);
            return probeServiceScope(runner, await environment(route, ctx.signal, serviceAccountToken), route.vaultId, ctx.signal);
        }),
        importFiles: async ({route, mode, entries, archiveDir}, ctx) => {
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Migration requires owner desktop approval');
            const runner: typeof runProcess = (binary, args, env, input, signal) => runOp(route)(route.opBinary, ['--account', route.accountId!, ...args], env, input, signal);
            const env = await environment(route, ctx.signal);
            // The card names the vault; it must really be that vault.
            const {items} = await prepareMigrationVault(runner, env, route.vaultId, route.vaultLabel ?? '', ctx.signal);
            if (mode === 'import') return importFiles(runner, env, route.vaultId, entries, ctx.signal, process.platform, items);
            const resolved = entries.map(e => ({...e, itemId: items.filter(x => x.title === e.title).length === 1 ? items.find(x => x.title === e.title)!.id : ''}));
            const missing = resolved.filter(e => !e.itemId).map(e => ({file: e.file, state: 'failed', code: 'item-not-found'}));
            const done = await replaceWithReferences(runner, env, route.vaultId, resolved.filter(e => e.itemId), ctx.signal, archiveDir);
            return {results: [...missing, ...done.results]};
        },
        prepareMigrationVault: async ({route}, ctx) => {
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Migration requires owner desktop approval');
            const runner: typeof runProcess = (binary, args, env, input, signal) => runOp(route)(route.opBinary, ['--account', route.accountId!, ...args], env, input, signal);
            return prepareMigrationVault(runner, await environment(route, ctx.signal), route.vaultId, route.vaultLabel ?? '', ctx.signal);
        },
        readMigrationFile: async ({route, file, kind, maxBytes}, ctx) => {
            if (ctx.signal.aborted) throw new CodedError('cancelled', 'Operation cancelled');
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Migration requires owner desktop approval');
            return readMigrationFile(file, kind, maxBytes);
        },
        importMigrationPayload: async ({route, entry, existingItemId, bytesBase64, sha256}, ctx) => {
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Migration requires owner desktop approval');
            const runner: typeof runProcess = (binary, args, env, input, signal) => runOp(route)(route.opBinary, ['--account', route.accountId!, ...args], env, input, signal);
            return importMigrationPayload(runner, await environment(route, ctx.signal), route.vaultId, entry, existingItemId, bytesBase64, sha256, ctx.signal);
        },
        hashMigrationTarget: async ({route, itemId, nonce}, ctx) => {
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Migration requires owner desktop approval');
            const runner: typeof runProcess = (binary, args, env, input, signal) => runOp(route)(route.opBinary, ['--account', route.accountId!, ...args], env, input, signal);
            return hashMigrationTarget(runner, await environment(route, ctx.signal), route.vaultId, itemId, nonce, ctx.signal);
        },
        applyMigrationReference: async ({route, file, kind, vaultId, itemId, nonce, target, archiveDir}, ctx) => {
            if (ctx.signal.aborted) throw new CodedError('cancelled', 'Operation cancelled');
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Migration requires owner desktop approval');
            return applyMigrationReference({file, kind}, vaultId, itemId, nonce, target, archiveDir);
        },
        programAvailable: async ({program, cwd}) => ({available: await programAvailable(program.startsWith('./') || (program.includes('/') && !program.startsWith('/')) ? (cwd ? cwd + '/' + program : program) : program)}),
        resolveKeys: async ({route, keys}, ctx) => {
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Critical keys require approved desktop access');
            const env = await environment(route, ctx.signal);
            const bindings: Record<string, string> = {};
            const op = runOp(route);
            const read = keyReader((binary, args, ...rest) => op(binary, ['--account', route.accountId!, ...args], ...rest), route.opBinary, env, route.vaultId, ctx.signal);
            for (const [variable, key] of Object.entries(keys)) {
                try {bindings[variable] = await read(key);}
                catch (error) {throw keyReadFailure(error, 'A requested key could not be read', 'key-unreadable');}
            }
            return {bindings};
        },
        execResolved: async ({argv, bindings, cwd, timeoutSeconds}, ctx) => execResolved(runCommand, argv, bindings, cwd, timeoutSeconds * 1000, ctx.signal),
        tidy: async ({route, steps}, ctx) => {
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Clean-up requires owner desktop approval');
            const runner: typeof runProcess = (_binary, args, env, input, signal) => runOp(route)(route.opBinary, ['--account', route.accountId!, ...args], env, input, signal);
            return runTidy(runner, await environment(route, ctx.signal), steps, ctx.signal);
        },
        overview: async ({route, serviceVaultIds, registryTitle}, ctx) => {
            if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Vault overview requires owner desktop approval');
            const env = await environment(route, ctx.signal);
            const runner: typeof runProcess = (_binary, args, values, input, signal) => runOp(route)(route.opBinary, ['--account', route.accountId!, ...args], values, input, signal);
            const ids = new Set(serviceVaultIds);
            // A missing or unreadable registry narrows the map; it is reported instead of failing it.
            let registryRead = !registryTitle;
            if (registryTitle) {
                try {
                    const inventory=await registryInventory(args=>runner('op',args,env,undefined,ctx.signal),route.vaultId,registryTitle);
                    for (const vault of inventory.vaults) ids.add(vault.id);
                    registryRead = true;
                } catch {}
            }
            return {...await overviewVaults(runner, env, ids, ctx.signal), registryRead};
        },
        inventory: async ({route, registryTitle}, ctx) => {
            if (route.authentication !== 'desktop') throw new Error('Registry inventory requires explicit owner desktop access');
            const env = await environment(route, ctx.signal);
            const args = ['--account', route.accountId!];
            return registryInventory(command=>runOp(route)(route.opBinary,[...args,...command],env,undefined,ctx.signal),route.vaultId,registryTitle);
        },
        verify: metered(async ({route, serviceAccountToken}, ctx, meter) => {
            const env = await environment(route, ctx.signal, serviceAccountToken);
            const title = 'OXI OP verification ' + randomUUID();
            const username = 'synthetic-verification';
            const password = randomUUID();
            const runner: typeof runProcess = (binary, args, values, input, signal) => runOp(route, meter)(route.opBinary, route.authentication === 'desktop' ? ['--account', route.accountId!, ...args] : args, values, input, signal);
            let itemId: string | undefined;
            let failure: unknown;
            try {
                const result = await storeCredential(runner, env, route.vaultId, title, username, password, ctx.signal);
                itemId = result.itemId;
            } catch (error) {
                failure = error;
                throw error;
            } finally {
                // Recover an uncertain create, but remove only our exact synthetic item.
                const items = opJson(await runner('op', ['item', 'list', '--vault', route.vaultId, '--format=json'], env));
                const matches = items.filter((item: {title: string}) => item.title === title);
                if (matches.length === 0 && !itemId) throw failure ?? new CodedError('verify-not-created', 'Verification did not create an item; no cleanup needed');
                if (matches.length !== 1) throw new CodedError('verify-cleanup-review', 'Verification cleanup needs owner review: ' + title);
                const candidate = matches[0].id;
                const stored = opJson(await runner('op', ['item', 'get', candidate, '--vault', route.vaultId, '--format=json', '--reveal'], env));
                if (!matchesItem(stored,route.vaultId,candidate,title,loginPlan,[username,password]) || (itemId && itemId!==candidate)) throw new CodedError('verify-differs', 'Verification item differs; cleanup declined: ' + title);
                await runner('op', ['item', 'delete', candidate, '--vault', route.vaultId], env);
                const remaining = opJson(await runner('op', ['item', 'list', '--vault', route.vaultId, '--format=json'], env));
                if (remaining.some((item: {id: string}) => item.id === candidate)) throw new CodedError('verify-cleanup-unconfirmed', 'Verification cleanup could not be confirmed');
            }
            return {verified: true as const, cleaned: true as const};
        }),
        check: metered(async ({ route, serviceAccountToken }, ctx, meter) => {
            const env = await environment(route, ctx.signal, serviceAccountToken);
            const result = await runOp(route, meter)(route.opBinary, [...(route.authentication === 'desktop' ? ['--account', route.accountId!] : []), 'vault', 'get', route.vaultId, '--format=json'], env, undefined, ctx.signal);
            try {
                if (opJson(result).id !== route.vaultId)
                    throw new Error();
            }
            catch {
                throw new Error('The configured vault could not be verified');
            }
            return { authorized: true as const };
        }),
        store: metered(async (request, ctx, meter) => {
            const {route,title,serviceAccountToken}=request;
            const key = route.vaultId + '\0' + title;
            if (pending.has(key))
                return {failed:true as const,code:'store-in-progress' as const};
            pending.add(key);
            const runner: typeof runProcess = (binary, args, env, input, signal) => runOp(route, meter)(route.opBinary, route.authentication === 'desktop' ? ['--account', route.accountId!, ...args] : args, env, input, signal);
            try {
                const env=await environment(route,ctx.signal,serviceAccountToken);
                return 'values' in request
                    ? await storeFields(runner,env,route.vaultId,title,request,request.values,ctx.signal)
                    : await storeCredential(runner,env,route.vaultId,title,request.username,request.password,ctx.signal);
            }
            catch(error) {
                const parsed=storeFailureCode.safeParse(errorCode(error));
                const reason=error instanceof CodedError ? error.reason : undefined;
                return {failed:true as const,...(reason ? {reason}:{}),code:ctx.signal.aborted?'store-cancelled' as const:parsed.success?parsed.data:'store-host-failed' as const};
            }
            finally {
                pending.delete(key);
            }
        }),
        runPrepared: async ({route,assignment,serviceAccountToken},ctx) => {
            if(route.authentication!=='service-account'||route.requireApproval||route.tokenSetting!=='projectServiceAccounts'||
               route.hostId!==assignment.binding.hostId||route.projectId!==assignment.binding.caller.projectId||route.profile!==assignment.profile)
                throw new Error('Prepared operation route changed');
            await runTaskProcess(route,assignment,serviceAccountToken,ctx.signal);
            return {completed:true as const};
        },
        run: metered(async ({ route, operation, serviceAccountToken }, ctx, meter) => {
            const matches = route.operations.filter(x => x.name === operation);
            if (matches.length !== 1)
                throw new Error('Operation is not configured');
            const op = matches[0];
            const env = await environment(route, ctx.signal, serviceAccountToken);
            for (const [key, ref] of Object.entries(op.references)) {
                if (key.startsWith('OP_') || !ref.startsWith('op://' + route.vaultId + '/'))
                    throw new Error('Reference is outside the configured vault');
                env[key] = ref;
            }
            // One `op run` reads every referenced item.
            meter.calls += referencedItems(op.references);
            await runOwnedProcess(route.opBinary, [...(route.authentication === 'desktop' ? ['--account', route.accountId!] : []), 'run', '--', ...op.argv], env, undefined, ctx.signal);
            return { completed: true as const };
        }),
    }, dispose: () => {keyCache.clear();} });
