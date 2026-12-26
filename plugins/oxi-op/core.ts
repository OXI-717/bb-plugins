import {publishNote} from './registry.js';
import type {ItemNames, ItemRevision} from './item-names.js';
export {serviceHealth} from './health.js';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { budgetRefusal, CodedError, errorCode, isRateLimited, keyReadFailure, OpError, opJson, type Available } from './errors.js';
export { CodedError, errorCode } from './errors.js';
import { randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readlink, mkdtemp, mkdir, writeFile, rm, chmod, readFile, lstat, rename, link, unlink, copyFile, open } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { existsSync, constants as fsConstants } from 'node:fs';
import {fillTemplate, loginPlan, matchesItem, type Plan} from './intake.js';
import { join, dirname, relative, isAbsolute, resolve, basename } from 'node:path';
import { migrationMaxBytes, type MigrationTarget, type Route } from './contract.js';
export type Runner = (binary: string, args: string[], env: NodeJS.ProcessEnv, input?: string, signal?: AbortSignal) => Promise<string>;
export type GroupResult = {code: number | null; output: Buffer; truncated: boolean; expired: boolean; escaped: boolean; denied?: boolean; rateLimited?: boolean};
// One process group per operation: the command and every ordinary descendant end together.
// Killing only the leader could leave descendants holding credentials and inherited pipes.
// Output is kept as bytes so multibyte characters split across pipe chunks stay intact.
export function spawnGroup(binary: string, args: string[], options: {env: NodeJS.ProcessEnv; cwd?: string; input?: string; timeoutMs: number; maxBytes: number; overflow: 'fail' | 'keep-tail'; includeStderr: boolean; detectRateLimit?: boolean; onEscape?: 'reject' | 'report'; ownSession?: boolean; signal?: AbortSignal}) {
    return new Promise<GroupResult>((resolve, reject) => {
        if (options.signal?.aborted) {reject(new CodedError('cancelled', 'Operation cancelled')); return;}
        if (process.platform !== 'linux' && process.platform !== 'darwin') {reject(new Error('Operation requires a supported POSIX host')); return;}
        const ownSession = options.ownSession ?? true;
        const child = spawn(binary, args, {env: options.env, cwd: options.cwd, detached: ownSession, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']});
        const chunks: Buffer[] = [];
        let bytes = 0;
        let truncated = false;
        let exceeded = false;
        let expired = false;
        let cleanupFailed = false;
        let finished = false;
        let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
        let leaderCode: number | null = null;
        const finish = () => {finished = true; clearTimeout(timer); clearTimeout(cleanupTimer); options.signal?.removeEventListener('abort', kill);};
        let leaderExited = false;
        // After the leader has exited, macOS answers EPERM for a group that holds only zombies.
        const killGroup = () => {
            try {if (child.pid) process.kill(ownSession ? -child.pid : child.pid, 'SIGKILL');}
            catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code !== 'ESRCH' && !(code === 'EPERM' && leaderExited)) cleanupFailed = true;
            }
        };
        // A process that left the group and keeps our pipes open must not hold the call open.
        const kill = () => {
            if (finished) return;
            killGroup();
            cleanupTimer ??= setTimeout(() => {
                child.stdout?.destroy(); child.stderr?.destroy(); child.stdin?.destroy();
                finish();
                // An agent command that completed is reported with what it printed; the escape is
                // flagged rather than hidden behind a failure that could invite a repeated run.
                if (options.onEscape === 'report' && !expired && !options.signal?.aborted) resolve({code: leaderCode ?? 137, output: Buffer.concat(chunks).subarray(-options.maxBytes), truncated, expired, escaped: true});
                else reject(new CodedError('cleanup-unconfirmed', 'Process cleanup unconfirmed: a process kept running outside its group'));
            }, 1000);
        };
        const timer = setTimeout(() => {expired = true; kill();}, options.timeoutMs);
        options.signal?.addEventListener('abort', kill, {once: true});
        const collect = (chunk: Buffer) => {
            if (exceeded) return;
            chunks.push(chunk); bytes += chunk.length;
            if (bytes <= options.maxBytes) return;
            if (options.overflow === 'fail') {exceeded = true; kill(); return;}
            truncated = true;
            while (chunks.length > 1 && bytes - chunks[0].length >= options.maxBytes) bytes -= chunks.shift()!.length;
        };
        child.stdout!.on('data', collect);
        // The first bytes of a failed CLI call are examined for two fixed categories, then dropped.
        const diagnostic = Buffer.alloc(512);
        let diagnosticBytes = 0;
        if (options.includeStderr) child.stderr!.on('data', collect);
        else child.stderr!.on('data', (chunk: Buffer) => {
            if (diagnosticBytes < diagnostic.length) chunk.copy(diagnostic, diagnosticBytes);
            diagnosticBytes += chunk.length;
        });
        child.on('exit', code => {leaderCode = code; leaderExited = true; kill();}); // the leader's exit ends its group
        child.on('error', error => {kill(); finish(); reject((error as NodeJS.ErrnoException).code === 'ENOENT' ? new CodedError('command-not-found', 'The program was not found on this machine') : new CodedError('command-not-started', 'The process could not start'));});
        child.on('close', code => {
            if (finished) return;
            finish();
            if (options.signal?.aborted) {reject(new CodedError('cancelled','Operation cancelled')); return;}
            if (exceeded || cleanupFailed) {reject(new OpError(exceeded ? 'overflow' : 'cleanup')); return;}
            let output = Buffer.concat(chunks);
            if (output.length > options.maxBytes) output = output.subarray(output.length - options.maxBytes);
            const failure = code !== 0 && !output.length ? diagnostic.toString('utf8', 0, Math.min(diagnosticBytes, diagnostic.length)) : '';
            // Only a single, explicit CLI denial during create can be evidence for the probe.
            const denied = code === 1 && args[0] === 'item' && args[1] === 'create' && diagnosticBytes <= diagnostic.length &&
                /^(?:\[ERROR\] (?:\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d )?)?(?:\(403\) Forbidden: )?You do not have permission to perform this action\.?$/.test(failure.trim());
            const rateLimited = !!options.detectRateLimit && isRateLimited(failure, args);
            resolve({code, output, truncated, expired, escaped: false, denied, rateLimited});
        });
        child.stdin?.on('error', () => {});
        child.stdin?.end(options.input);
        if (options.signal?.aborted) kill();
    });
}
// Desktop (biometric) op calls stay in the host's own session: 1Password recognises an
// authorised caller by its session, so a new session per call asked for a fingerprint each
// time. Only service-account and agent processes get their own group for cleanup.
// A command launched through `op run` holds resolved credentials and always gets its own group.
// The standard error of a launched command is its own, so a limit it reports is not one of 1Password.
const runWith = (ownSession: (env: NodeJS.ProcessEnv) => boolean, detectRateLimit: boolean): Runner => async (binary, args, env, input, signal) => {
    // No input means no pipe: op reads a piped stdin as an item template.
    let result: GroupResult;
    try {
        result = await spawnGroup(binary, args, {env, input, timeoutMs: 90000, maxBytes: 1048576, overflow: 'fail', includeStderr: false, detectRateLimit, ownSession: ownSession(env), signal});
    } catch (error) {
        if (error instanceof OpError) throw error;
        if (signal?.aborted) throw new OpError('cancelled', undefined, 'cancelled');
        if (error instanceof CodedError && error.code === 'cleanup-unconfirmed') throw new OpError('cleanup', undefined, error.code);
        throw new OpError('spawn', undefined, error instanceof CodedError ? error.code : 'command-not-started');
    }
    if (result.expired) throw new OpError('timeout');
    if (result.code === null) throw new OpError('signal');
    if (result.code !== 0 && result.rateLimited) throw new OpError('rate-limited', result.code, 'op-rate-limited');
    if (result.code !== 0) throw new OpError(result.denied ? 'write-denied' : 'exit', result.code);
    return result.output.toString('utf8');
};
export const runProcess: Runner = runWith(env => env.OP_BIOMETRIC_UNLOCK_ENABLED !== 'true', true);
export const runOwnedProcess: Runner = runWith(() => true, false);
// Both the broker and direct CLI consume the same private path.
async function templateRoot(platform: NodeJS.Platform) {
    let root = (platform === 'linux' && process.env.XDG_RUNTIME_DIR) || tmpdir();
    const invalid = () => new CodedError('template-directory','Unsafe template directory');
    if (!isAbsolute(root) || resolve(root)!==root) throw invalid();
    // Resolve only the first macOS system alias. A recursive realpath would
    // also hide a redirect further down the tree from the directory checks.
    const components = root.split('/').slice(1);
    const first = components[0];
    if (platform === 'darwin' && (first === 'var' || first === 'tmp')) {
        const alias = join('/', first);
        const stat = await lstat(alias);
        if (stat.isSymbolicLink()) {
            if (stat.uid !== 0) throw invalid();
            const target = await readlink(alias);
            const expected = join('private', first);
            if (target !== expected && target !== '/' + expected) throw invalid();
            components.unshift('private');
            root = join('/', ...components);
        }
    }
    const uid = process.getuid?.();
    const systemOwner = (await lstat('/')).uid; // Also works in a mapped user namespace.
    let path = '/';
    for (const component of components) {
        path = join(path, component);
        const stat = await lstat(path);
        if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== systemOwner) ||
            ((stat.mode & 0o022) && !(stat.mode & 0o1000))) throw invalid();
    }
    return root;
}
export async function withTemplateFile<T>(json:string, platform:NodeJS.Platform, use:(path:string)=>Promise<T>) {
    const directory=await mkdtemp(join(await templateRoot(platform),'oxi-op-'));
    try {
        await chmod(directory,0o700);
        const path=join(directory,'item.json');
        await writeFile(path,json,{mode:0o600,flag:'wx'});
        return await use(path);
    } finally {await rm(directory,{recursive:true,force:true});}
}

export class StoreFailure extends CodedError {
    constructor(stage:string, reason?:OpError['kind']) {
        super('op-item-'+stage,'Credential operation failed; check for an uncertain write before retrying',reason);
    }
}
function itemList(items:unknown): {id:string;title:string;category?:string}[] {
    if (!Array.isArray(items) || items.some(x=>typeof x?.title!=='string' || typeof x.id!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(x.id)) ||
        new Set(items.map(x=>x.id)).size!==items.length) throw new CodedError('store-invalid-response','Invalid item list');
    return items;
}
export async function storeFields(run:Runner, env:NodeJS.ProcessEnv, vault:string, title:string, plan:Plan, values:string[], signal?:AbortSignal, platform:NodeJS.Platform=process.platform) {
    const op = async (args:string[]) => {
        try {return opJson(await run('op',args,env,undefined,signal));}
        catch(error) {throw new StoreFailure(args[1],error instanceof OpError ? error.kind : undefined);}
    };
    const matches=itemList(await op(['item','list','--vault',vault,'--format=json','--cache=false'])).filter(x=>x.title===title);
    if (matches.length>1) throw new CodedError('duplicate-items','Duplicate titles need owner review');
    let itemId=matches[0]?.id;
    if (!itemId) {
        const names={LOGIN:'Login',API_CREDENTIAL:'API Credential',PASSWORD:'Password',SECURE_NOTE:'Secure Note'};
        const template=fillTemplate(await op(['item','template','get',names[plan.category],'--format=json']),title,plan,values);
        const item=await withTemplateFile(JSON.stringify(template),platform,path=>op(['item','create','--template',path,'--vault',vault,'--format=json']));
        itemId=item?.id;
    }
    if (typeof itemId!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(itemId) || values.includes(itemId))
        throw new CodedError('store-invalid-response','Invalid item identifier');
    const stored=await op(['item','get',itemId,'--vault',vault,'--reveal','--format=json','--cache=false']);
    if (!matchesItem(stored,vault,itemId,title,plan,values)) throw new CodedError('item-differs','Item differs; no overwrite performed');
    return {itemId,verified:true as const};
}
export function storeCredential(run: Runner, env: NodeJS.ProcessEnv, vault:string, title:string, username:string, password:string, signal?:AbortSignal, platform:NodeJS.Platform=process.platform) {
    return storeFields(run,env,vault,title,loginPlan,[username,password],signal,platform);
}
export function serviceEnvironment(token: string) {
    if (!token.trim())
        throw new Error('Scoped service account is missing');
    const env: NodeJS.ProcessEnv = { ...process.env, OP_SERVICE_ACCOUNT_TOKEN: token.trim(), OP_BIOMETRIC_UNLOCK_ENABLED: 'false' };
    for (const key of Object.keys(env))
        if (key.startsWith('OP_SESSION') || key.startsWith('OP_CONNECT') || key === 'OP_RUN_NO_MASKING')
            delete env[key];
    return env;
}

function configuredOperation(route: Route, name: string) {
    const matches = route.operations.filter(x => x.name === name);
    if (matches.length !== 1) throw new Error('Operation is not configured');
    const operation = matches[0];
    for (const [key, reference] of Object.entries(operation.references)) {
        if (key.startsWith('OP_') || !reference.startsWith('op://' + route.vaultId + '/')) throw new Error('Reference is outside the configured vault');
    }
    return operation;
}
export async function readOperationBindings(run: Runner, env: NodeJS.ProcessEnv, route: Route, name: string, signal?: AbortSignal) {
    if (route.authentication !== 'desktop' || !route.requireApproval) throw new Error('Remote resolution requires approved desktop access');
    const operation = configuredOperation(route, name);
    const bindings: Record<string, string> = {};
    for (const [key, reference] of Object.entries(operation.references)) {
        bindings[key] = await run('op', ['read', '--no-newline', reference], env, undefined, signal);
    }
    return { ...bindings };
}
export async function executeOperationBindings(run: Runner, env: NodeJS.ProcessEnv, route: Route, name: string, bindings: Record<string, string>, signal?: AbortSignal) {
    const operation = configuredOperation(route, name);
    const keys = Object.keys(operation.references).sort();
    if (JSON.stringify(keys) !== JSON.stringify(Object.keys(bindings).sort()) || keys.some(key => typeof bindings[key] !== 'string')) throw new Error('Resolved fields do not match the configured operation');
    const childEnv = {...env};
    for (const key of Object.keys(childEnv)) if (key.startsWith('OP_')) delete childEnv[key];
    Object.assign(childEnv, bindings);
    await run(operation.argv[0], operation.argv.slice(1), childEnv, undefined, signal);
}

// Recover only vaults carrying this exact project marker; never adopt a namesake.
export async function provisionProjectVault(run: Runner, env: NodeJS.ProcessEnv, projectId: string, name: string, signal?: AbortSignal, existingVaultId?: string) {
    const description = oxiOpMarker + projectId;
    const op = async (args: string[]) => opJson(await run('op', args, env, undefined, signal));
    if (existingVaultId) {
        const verified = await op(['vault', 'get', existingVaultId, '--format=json']);
        const normalized = (value: string) => value.toLowerCase().replace(/[\s_-]+/g, '');
        if (verified.id !== existingVaultId || typeof verified.name !== 'string' || normalized(verified.name) !== normalized(name)) throw new CodedError('vault-identity', 'Existing vault identity differs; no route configured');
        return {vaultId: existingVaultId, name: verified.name as string};
    }
    const vaults = await op(['vault', 'list', '--format=json']);
    if (!Array.isArray(vaults)) throw new Error('Invalid vault list');
    const matches = vaults.filter((v: {name: string}) => v.name === name);
    if (matches.length > 1) throw new CodedError('duplicate-vaults', 'Duplicate vault names require owner review');
    const candidate = matches[0] ?? await op(['vault', 'create', name, '--description', description, '--format=json']);
    if (typeof candidate.id !== 'string' || !candidate.id) throw new CodedError('vault-missing-id', 'Missing vault identifier');
    const verified = await op(['vault', 'get', candidate.id, '--format=json']);
    if (verified.id !== candidate.id || verified.name !== name || verified.description !== description) throw new CodedError('vault-identity', 'Vault identity differs; no route was configured');
    return {vaultId: verified.id as string, name};
}

export type ServiceAccountRequest = {profile: string; name: string; permissions: ('read_items' | 'write_items')[]};
export const serviceAccountBackupTitle = (name: string) => 'Oxi Op service account — ' + name;
// A token is shown once by 1Password. Back it up before returning it, and recover the
// backup on retry instead of issuing a duplicate service account. Accounts never expire unless
// an expiry is requested; a recovered backup keeps the lifetime it was issued with. A reissue
// never recovers: every existing backup is set aside under a dated title and new accounts are
// issued, so a leaked, expired or faulty token is never brought back. Accounts of a failed
// reissue stay visible through their set-aside backups for the owner to delete.
export async function issueServiceAccounts(run: Runner, env: NodeJS.ProcessEnv, request: {projectId: string; vaultName: string; backupVaultId: string; expiresIn?: string; replaceExisting?: boolean; accounts: ServiceAccountRequest[]}, signal?: AbortSignal, now = new Date()) {
    const {vaultId, name: vaultName} = await provisionProjectVault(run, env, request.projectId, request.vaultName, signal);
    const accounts: {profile: string; token: string; recovered: boolean}[] = [];
    for (const account of request.accounts) {
        const title = serviceAccountBackupTitle(account.name);
        let items: {id: string; title: string}[];
        try {items = opJson(await run('op', ['item', 'list', '--vault', request.backupVaultId, '--format=json'], env, undefined, signal));}
        catch {throw new CodedError('backup-list-failed', 'The token backup vault could not be listed; no service account was issued');}
        const matches = items.filter(item => item.title === title);
        if (matches.length > 1) throw new CodedError('duplicate-backups', 'Duplicate token backups need owner review');
        if (matches.length === 1) {
            if (!request.replaceExisting) {
                let stored: {fields?: {label: string; value: string}[]};
                try {stored = opJson(await run('op', ['item', 'get', matches[0].id, '--vault', request.backupVaultId, '--reveal', '--format=json'], env, undefined, signal));}
                catch {throw new CodedError('backup-read-failed', 'An existing token backup could not be read; owner review is required');}
                const token = stored.fields?.find(field => field.label === 'password')?.value;
                if (!token) throw new CodedError('backup-incomplete', 'An existing token backup is incomplete; owner review is required');
                accounts.push({profile: account.profile, token, recovered: true});
                continue;
            }
            // Reissue: keep the replaced backup under a dated title; its account stays valid until
            // the owner deletes it in 1Password (the CLI cannot delete service accounts).
            try {await run('op', ['item', 'edit', matches[0].id, '--vault', request.backupVaultId, '--title', title + ' (replaced ' + now.toISOString().replace(/\.\d+Z$/, 'Z') + ')'], env, undefined, signal);}
            catch {throw new CodedError('backup-rename-failed', 'A replaced token backup could not be set aside; no service account was issued');}
        }
        let token: string;
        try {token = (await run('op', ['service-account', 'create', account.name, '--vault', vaultId + ':' + account.permissions.join(','), ...(request.expiresIn ? ['--expires-in', request.expiresIn] : []), '--raw'], env, undefined, signal)).trim();}
        catch {throw new CodedError('create-unconfirmed', '1Password did not confirm service account creation; owner review is required before retrying');}
        if (!token || /\s/.test(token)) throw new CodedError('create-unexpected', '1Password returned an unexpected service account response; owner review is required');
        try {await storeCredential(run, env, request.backupVaultId, title, account.name, token, signal);}
        catch {throw new CodedError('backup-failed-after-create', 'The service account was created but its token backup failed; owner review is required');}
        accounts.push({profile: account.profile, token, recovered: false});
    }
    return {vaultId, vaultName, accounts};
}
// Reconcile even after a lost create response. Only delete an exact, unique
// synthetic item and never upgrade an ambiguous outcome to a denial.
export async function probeServiceScope(run: Runner, env: NodeJS.ProcessEnv, vaultId: string, signal?: AbortSignal) {
    const vaults=opJson(await run('op',['vault','list','--format=json','--cache=false'],env,undefined,signal));
    if (!Array.isArray(vaults) || vaults.length!==1 || vaults[0]?.id!==vaultId)
        throw new CodedError('scope-differs','Service account scope differs from the automation vault');
    const title='OXI OP write probe '+randomUUID(), username='synthetic-probe', password=randomUUID();
    const list=async (abort?:AbortSignal)=>itemList(opJson(await run('op',['item','list','--vault',vaultId,'--format=json','--cache=false'],env,undefined,abort)));
    try {await list(signal);}
    catch {throw new CodedError('scope-unreadable','Service account could not read the automation vault');}
    let id:string|undefined, denied=false, attempted=false;
    const probe:Runner=(binary,args,...rest)=>{
        if (args[1]==='create') attempted=true;
        return run(binary,args,...rest);
    };
    try {id=(await storeCredential(probe,env,vaultId,title,username,password,signal)).itemId;}
    catch (error) {
        denied=error instanceof StoreFailure && error.code==='op-item-create' && error.reason==='write-denied';
    }
    const inconclusive=new CodedError('probe-inconclusive','Write unconfirmed; review possible probe residue');
    if (!attempted) throw inconclusive;
    try {
        const matches=(await list()).filter(x=>x.title===title);
        if (!matches.length && !id && denied && !signal?.aborted)
            return {vaultIds:[vaultId],writable:false,writeFailure:'permission-denied'};
        if (matches.length!==1 || (id && matches[0].id!==id)) throw inconclusive;
        const candidate=matches[0].id;
        if (candidate===password) throw inconclusive;
        const stored=opJson(await run('op',['item','get',candidate,'--vault',vaultId,'--reveal','--format=json','--cache=false'],env));
        if (!matchesItem(stored,vaultId,candidate,title,loginPlan,[username,password])) throw inconclusive;
        await run('op',['item','delete',candidate,'--vault',vaultId],env);
        if ((await list()).some(x=>x.id===candidate || x.title===title)) throw inconclusive;
    } catch {throw inconclusive;}
    if (!id || signal?.aborted) throw inconclusive;
    return {vaultIds:[vaultId],writable:true};
}

export type KeyReference = {item: string; field: string};
// Titles and field labels only; values are never returned by this listing.
export const listedItems = 200;
const revisionOf = ({id, version, updated_at}: Partial<ItemRevision>): ItemRevision | undefined =>
    id && Number.isInteger(version) && typeof updated_at === 'string' && updated_at ? {id, version: version!, updated_at} : undefined;
/** The list itself always asks 1Password; with `known` names only new and changed items are read. */
export async function listVaultKeys(run: Runner, env: NodeJS.ProcessEnv, vaultId: string, signal?: AbortSignal, maxCalls = Infinity, available: Available = {project: maxCalls}, known?: ItemNames) {
    // op answers from a cache of its own unless told otherwise. An old list would hide a change, and
    // an old item would be remembered under the new version.
    const options = known ? ['--cache=false'] : [];
    const items = opJson(await run('op', ['item', 'list', '--vault', vaultId, '--format=json', ...options], env, undefined, signal));
    if (!Array.isArray(items)) throw new Error('Invalid item list');
    const entries = items.slice(0, listedItems).filter(entry => typeof entry?.id === 'string' && typeof entry?.title === 'string');
    known?.retainOnly(new Set(entries.map(entry => entry.id)));
    const result: {item: string; fields: string[]}[] = [];
    const missing: {index: number; id: string; revision?: ItemRevision}[] = [];
    for (const [index, entry] of entries.entries()) {
        const revision = revisionOf(entry);
        const fields = revision && known?.recall(revision);
        result.push({item: entry.title, fields: fields ?? []});
        if (!fields) missing.push({index, id: entry.id, revision});
    }
    // The list itself was one call. Stop here if the reads do not fit, instead of making some of them.
    if (missing.length + 1 > maxCalls) throw budgetRefusal(missing.length + 1, available);
    let next = 0;
    let failed = false;
    // A few requests at a time: one per unknown item is unavoidable, a serial chain is not. The first
    // failure stops the other workers so a rate limit is not hammered further.
    const worker = async () => {
        while (next < missing.length && !failed && !signal?.aborted) {
            const {index, id, revision} = missing[next++];
            let item;
            try {item = opJson(await run('op', ['item', 'get', id, '--vault', vaultId, '--format=json', ...options], env, undefined, signal));}
            catch (error) {failed = true; throw error;}
            const fields = Array.isArray(item.fields) ? item.fields.map((field: {label?: unknown}) => field.label).filter((label: unknown): label is string => typeof label === 'string' && label.length > 0 && !label.includes('/')) : [];
            result[index].fields = [...new Set(fields as string[])];
            if (revision) known?.keep(revision, result[index].fields);
        }
    };
    await Promise.all(Array.from({length: Math.min(4, missing.length)}, worker));
    return {items: result};
}
export type CommandResult = {exitCode: number; output: string; truncated: boolean; timedOut: boolean; escapedProcess: boolean};
export type CommandRunner = (binary: string, args: string[], env: NodeJS.ProcessEnv, cwd: string | undefined, timeoutMs: number, signal?: AbortSignal) => Promise<CommandResult>;
const outputLimit = 32768;
// Keep enough raw output to conceal key values before the final cut to the returned size.
const commandCaptureBytes = 1048576;
export const runCommand: CommandRunner = async (binary, args, env, cwd, timeoutMs, signal) => {
    const result = await spawnGroup(binary, args, {env, cwd, timeoutMs, maxBytes: commandCaptureBytes, overflow: 'keep-tail', includeStderr: true, onEscape: 'report', signal});
    return {exitCode: result.code ?? 137, output: result.output.toString('utf8'), truncated: result.truncated, timedOut: result.expired, escapedProcess: result.escaped};
};
// Replace exact key values in the full captured text first, then cut to the returned size.
// A cut can still split a value: the retained head of the output is dropped up to the next
// line break, and any remaining prefix that ends a key value is concealed as well.
export function concealOutput(raw: string, values: string[], alreadyTruncated: boolean) {
    const secrets = values.filter(Boolean).sort((a, b) => b.length - a.length);
    let output = raw;
    for (const value of secrets) output = output.split(value).join('<concealed>');
    let truncated = alreadyTruncated;
    if (alreadyTruncated || output.length > outputLimit) {
        truncated = true;
        if (output.length > outputLimit) output = output.slice(-outputLimit);
        const newline = output.indexOf('\n');
        output = newline >= 0 && newline < 4096 ? output.slice(newline + 1) : output;
        for (const value of secrets) for (let length = Math.min(value.length - 1, output.length); length >= 4; length--) {
            if (output.startsWith(value.slice(-length))) {output = '<concealed>' + output.slice(length); break;}
        }
        // A command stopped mid-print can end with the beginning of a value.
        for (const value of secrets) for (let length = Math.min(value.length - 1, output.length); length >= 4; length--) {
            if (output.endsWith(value.slice(0, length))) {output = output.slice(0, -length) + '<concealed>'; break;}
        }
    }
    return {output, truncated};
}
// Read only the requested fields with the scoped token, then run the agent's command without
// any OP_ variables so the child never receives the service-account token. Exact values are
// replaced in the returned output.
// Services such as the BB host daemon start with a minimal PATH; agent commands should find
// programs the way a login shell does (Homebrew and /usr/local included).
export function commandPath(current: string | undefined) {
    const parts = (current ?? '').split(':').filter(Boolean);
    for (const dir of ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']) if (!parts.includes(dir)) parts.push(dir);
    return parts.join(':');
}
// Is the program runnable on this machine, the way the command will look it up?
export async function programAvailable(program: string, pathValue = commandPath(process.env.PATH)) {
    const {access, constants} = await import('node:fs/promises');
    const {join, isAbsolute} = await import('node:path');
    const candidates = program.includes('/') ? [isAbsolute(program) ? program : ''] : pathValue.split(':').map(dir => join(dir, program));
    for (const candidate of candidates.filter(Boolean)) {try {await access(candidate, constants.X_OK); return true;} catch {}}
    return false;
}
// `op read` rejects a reference whose item or field name has characters outside its reference
// syntax (a Cyrillic title, for example), so a key is taken from the item itself: the item by exact
// title or ID, the field by exact label (or ID). Each item is fetched once per call; values stay here.
export type FieldValue = {id?: string; label?: string; value?: unknown};
export type KeyItem = {fields?: FieldValue[]};
export function keyValue(item: KeyItem, field: string) {
    const fields = item.fields ?? [];
    const byLabel = fields.filter(f => f.label === field);
    const matches = byLabel.length ? byLabel : fields.filter(f => f.id === field);
    if (matches.length !== 1 || typeof matches[0].value !== 'string' || !matches[0].value) throw new CodedError('key-field', 'The key field is missing, empty or ambiguous');
    return matches[0].value;
}
export const readKeyItem = async (run: Runner, binary: string, env: NodeJS.ProcessEnv, vaultId: string, item: string, signal?: AbortSignal, options: string[] = []): Promise<KeyItem> =>
    opJson(await run(binary, ['item', 'get', item, '--vault', vaultId, '--reveal', '--format=json', ...options], env, undefined, signal));
export function keyReader(run: Runner, binary: string, env: NodeJS.ProcessEnv, vaultId: string, signal?: AbortSignal) {
    const items = new Map<string, Promise<KeyItem>>();
    return async (key: KeyReference) => {
        if (!items.has(key.item)) items.set(key.item, readKeyItem(run, binary, env, vaultId, key.item, signal));
        return keyValue(await items.get(key.item)!, key.field);
    };
}
export async function execWithKeys(run: Runner, command: CommandRunner, env: NodeJS.ProcessEnv, vaultId: string, argv: string[], keys: Record<string, KeyReference>, cwd: string | undefined, timeoutMs: number, signal?: AbortSignal, read = keyReader(run, 'op', env, vaultId, signal)) {
    const values: Record<string, string> = {};
    for (const [variable, key] of Object.entries(keys)) {
        if (variable.startsWith('OP_') || key.item.includes('/') || key.field.includes('/')) throw new CodedError('invalid-key-reference', 'Key reference is not allowed');
        try {values[variable] = await read(key);}
        catch (error) {throw keyReadFailure(error, 'Key ' + key.item + ' / ' + key.field + ' could not be read from the automation vault', 'key-read-failed');}
    }
    const childEnv: NodeJS.ProcessEnv = {...process.env};
    for (const name of Object.keys(childEnv)) if (name.startsWith('OP_')) delete childEnv[name];
    Object.assign(childEnv, values);
    childEnv.PATH = commandPath(childEnv.PATH);
    try {
        const result = await command(argv[0], argv.slice(1), childEnv, cwd, timeoutMs, signal);
        return {...result, ...concealOutput(result.output, Object.values(values), result.truncated || result.timedOut)};
    } finally {for (const key of Object.keys(values)) delete values[key];}
}


export const oxiOpMarker = 'Managed by Oxi Op for BB project ';
export type VaultOverview = {id: string; name: string; service: boolean; marker?: string; error?: string; itemTotal?: number; itemsTruncated?: boolean; items?: {title: string; category: string; createdAt: string; updatedAt: string}[]};
const overviewVaultLimit = 200;
const overviewItemLimit = 500;
// Metadata only. Items are listed (titles, categories, dates; never values) only in service vaults:
// those named by routes, the service registry or the Oxi Op marker. Any other vault the owner
// account can see is reported by name alone and never opened.
// op prints nothing for some empty results; treat that as an empty list rather than a failure.
const parseJsonOutput = (output: string) => output.trim() ? opJson(output) : [];
const failureTail = (error: unknown) => {
    const exit = /process exit (\d{1,3}|null)/.exec(error instanceof Error ? error.message : '')?.[1];
    return error instanceof OpError && error.kind !== 'exit' ? error.kind : exit ? 'exit-' + exit : 'failed';
};
export async function overviewVaults(run: Runner, env: NodeJS.ProcessEnv, serviceIds: Set<string>, signal?: AbortSignal) {
    let vaults;
    try {vaults=opJson(await run('op',['vault','list','--format=json','--cache=false'],env,undefined,signal));}
    catch (error) {
        if (signal?.aborted) throw error;
        return {vaults:[],vaultTotal:0,vaultsTruncated:true};
    }
    if (!Array.isArray(vaults)) return {vaults:[],vaultTotal:0,vaultsTruncated:true};
    const seen=new Set<string>();
    const result: VaultOverview[] = [];
    for (const vault of vaults.slice(0, overviewVaultLimit)) {
        if (typeof vault?.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(vault.id) || seen.has(vault.id) ||
            typeof vault.name !== 'string' || !vault.name.trim()) continue;
        seen.add(vault.id);
        // One unreadable vault is reported with a fixed code; it must not hide the rest of the map.
        let description = '';
        try {
            const details=opJson(await run('op',['vault','get',vault.id,'--format=json'],env,undefined,signal));
            if (details?.id!==vault.id || (details.description!==undefined && typeof details.description!=='string')) throw new Error();
            description=details.description??'';
        }
        catch (error) {result.push({id: vault.id, name: vault.name, service: serviceIds.has(vault.id), error: 'vault-get-' + failureTail(error)}); continue;}
        const marker = description.startsWith(oxiOpMarker) ? description.slice(oxiOpMarker.length).trim() : undefined;
        if (!serviceIds.has(vault.id) && !marker) {result.push({id: vault.id, name: vault.name, service: false}); continue;}
        let items: unknown;
        try {items = parseJsonOutput(await run('op', ['item', 'list', '--vault', vault.id, '--format=json'], env, undefined, signal));}
        catch (error) {result.push({id: vault.id, name: vault.name, service: true, ...(marker ? {marker} : {}), error: 'item-list-' + failureTail(error)}); continue;}
        if (!Array.isArray(items) || items.some(x=>typeof x?.title!=='string')) {
            result.push({id:vault.id,name:vault.name,service:true,error:'item-list-invalid'});
            continue;
        }
        const all = items;
        result.push({id: vault.id, name: vault.name, service: true, ...(marker ? {marker} : {}), itemTotal: all.length, itemsTruncated: all.length > overviewItemLimit, items: all.slice(0, overviewItemLimit).map((item: {title?: unknown; category?: unknown; created_at?: unknown; updated_at?: unknown}) => ({title: String(item.title ?? ''), category: String(item.category ?? ''), createdAt: String(item.created_at ?? ''), updatedAt: String(item.updated_at ?? '')}))});
    }
    return {vaults: result, vaultTotal: vaults.length, vaultsTruncated: vaults.length !== result.length};
}

// Run a command with values that were resolved elsewhere (owner-approved desktop read). The child
// gets no OP_ variables; exact values are concealed in the returned output.
export async function execResolved(command: CommandRunner, argv: string[], bindings: Record<string, string>, cwd: string | undefined, timeoutMs: number, signal?: AbortSignal) {
    const childEnv: NodeJS.ProcessEnv = {...process.env};
    for (const name of Object.keys(childEnv)) if (name.startsWith('OP_')) delete childEnv[name];
    for (const name of Object.keys(bindings)) if (name.startsWith('OP_')) throw new CodedError('reserved-variable', 'OP_ variables are reserved');
    Object.assign(childEnv, bindings);
    childEnv.PATH = commandPath(childEnv.PATH);
    const result = await command(argv[0], argv.slice(1), childEnv, cwd, timeoutMs, signal);
    return {...result, ...concealOutput(result.output, Object.values(bindings), result.truncated || result.timedOut)};
}
export type TidyStep =
    | {kind: 'same'; a: {vaultId: string; item: string}; b: {vaultId: string; item: string}}
    | {kind: 'move'; vaultId: string; item: string; toVaultId: string}
    | {kind: 'archive'; vaultId: string; item: string}
    | {kind: 'delete-vault'; vaultId: string}
    | {kind: 'note'; vaultId: string; item: string; text: string; expectedId?:string; expectedVersion?:number};
const digest = async (value: string) => (await import('node:crypto')).createHash('sha256').update(value).digest('hex');
// Owner-approved structural clean-up. Steps run in order and stop at the first failure or at a
// comparison that differs; values are compared by hash inside this process and never returned.
export async function runTidy(run: Runner, env: NodeJS.ProcessEnv, steps: TidyStep[], signal?: AbortSignal) {
    const op = async (args: string[]) => run('op', args, env, undefined, signal);
    const findOne = async (vaultId: string, item: string) => {
        const items = opJson((await op(['item', 'list', '--vault', vaultId, '--format=json'])).trim() || '[]');
        const matches = items.filter((x: {id: string; title: string}) => x.id === item || x.title === item);
        if (matches.length !== 1) throw new CodedError(matches.length ? 'ambiguous-item' : 'item-not-found', 'Item must match exactly one entry');
        return matches[0] as {id: string; title: string};
    };
    const fingerprint = async (vaultId: string, item: string) => {
        const found = await findOne(vaultId, item);
        const full = opJson(await op(['item', 'get', found.id, '--vault', vaultId, '--reveal', '--format=json']));
        const fields = Array.isArray(full.fields) ? full.fields : [];
        const pick = (purpose: string, label: string) => String(fields.find((f: {purpose?: string; label?: string}) => f.purpose === purpose || f.label === label)?.value ?? '');
        return {password: await digest(pick('PASSWORD', 'password')), username: await digest(pick('USERNAME', 'username')), hasPassword: pick('PASSWORD', 'password').length > 0};
    };
    const results: {kind: string; ok: boolean; code?: string; same?: boolean; sameUsername?: boolean}[] = [];
    for (const step of steps) {
        try {
            if (step.kind === 'same') {
                const [a, b] = [await fingerprint(step.a.vaultId, step.a.item), await fingerprint(step.b.vaultId, step.b.item)];
                const same = a.hasPassword && a.password === b.password;
                results.push({kind: step.kind, ok: same, same, sameUsername: a.username === b.username, ...(same ? {} : {code: 'values-differ'})});
                if (!same) break;
            } else if (step.kind === 'move') {
                const found = await findOne(step.vaultId, step.item);
                await op(['item', 'move', found.id, '--current-vault', step.vaultId, '--destination-vault', step.toVaultId]);
                await findOne(step.toVaultId, found.title);
                results.push({kind: step.kind, ok: true});
            } else if (step.kind === 'archive') {
                const found = await findOne(step.vaultId, step.item);
                await op(['item', 'delete', found.id, '--vault', step.vaultId, '--archive']);
                results.push({kind: step.kind, ok: true});
            } else if (step.kind === 'note') {
                const template = {title: step.item, category: 'SECURE_NOTE', fields: [{id: 'notesPlain', type: 'STRING', purpose: 'NOTES', label: 'notesPlain', value: step.text}]};
                await publishNote(op,step,()=>withTemplateFile(JSON.stringify(template),process.platform,
                    path=>op(['item','create','--template',path,'--vault',step.vaultId,'--format=json'])));
                results.push({kind: step.kind, ok: true});
            } else {
                const left = opJson((await op(['item', 'list', '--vault', step.vaultId, '--include-archive', '--format=json'])).trim() || '[]');
                if (left.length) throw new CodedError('vault-not-empty', 'Vault still holds items, including archived ones');
                await op(['vault', 'delete', step.vaultId]);
                const vaults = opJson(await op(['vault', 'list', '--format=json']));
                if (vaults.some((v: {id: string}) => v.id === step.vaultId)) throw new CodedError('vault-still-present', 'Vault deletion could not be confirmed');
                results.push({kind: step.kind, ok: true});
            }
        } catch (error) {results.push({kind: step.kind, ok: false, code: errorCode(error) ?? 'failed'}); break;}
    }
    return {results};
}

// Desktop op calls through the OXI Op broker service (see broker/op_broker.py): one long-lived
// service owns the 1Password and macOS authorisation instead of a new process per call.
export const brokerRunner = (socketPath: string): Runner => (_binary, args, _env, input, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {reject(new OpError('cancelled', undefined, 'cancelled')); return;}
    let socket:ReturnType<typeof createConnection>;
    try {socket=createConnection(socketPath);}
    catch {reject(new OpError('broker-unavailable',undefined,'broker-unavailable'));return;}
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = (error?: Error, value?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        socket.destroy();
        if (error) reject(error); else resolve(value!);
    };
    const abort = () => done(new OpError('cancelled', undefined, 'cancelled'));
    const timer = setTimeout(() => done(new OpError('timeout')), 100_000);
    socket.on('close',()=>done(new OpError('broker-protocol',undefined,'broker-protocol')));
    signal?.addEventListener('abort', abort, {once: true});
    socket.on('error', () => done(new OpError('broker-unavailable', undefined, 'broker-unavailable')));
    socket.on('data', chunk => {size += chunk.length; if (size > 8 * 1024 * 1024) done(new OpError('overflow', undefined, 'broker-output')); else chunks.push(chunk);});
    socket.on('end', () => {
        const invalid = () => done(new OpError('broker-protocol', undefined, 'broker-protocol'));
        let reply;
        try {reply = opJson(Buffer.concat(chunks).toString('utf8'));}
        catch {return invalid();}
        if (!reply || !Number.isSafeInteger(reply.code) || Math.abs(reply.code) > 255) return invalid();
        switch (reply.error) {
            case 'not-allowed': return done(new OpError('broker-refused', undefined, 'broker-refused'));
            case 'spawn-failed': return done(new OpError('spawn'));
            case 'timeout': return done(new OpError('timeout'));
            case 'output-too-large': return done(new OpError('overflow'));
            case undefined: break;
            default: return invalid();
        }
        if (reply.code !== 0) return done(new OpError(reply.code < 0 ? 'signal' : 'exit', reply.code));
        if (typeof reply.stdout !== 'string') return invalid();
        const bytes = Buffer.from(reply.stdout, 'base64');
        if (bytes.toString('base64') !== reply.stdout) return invalid();
        done(undefined, bytes.toString('utf8'));
    });
    // Keep our side open: closing it is how the broker learns a call was cancelled.
    socket.write(JSON.stringify({args, stdin: Buffer.from(input ?? '', 'utf8').toString('base64')}) + '\n');
});

// ---- Migration of local secret files into a project vault -------------------------------
// Values are read here, written to 1Password and compared by hash; only names, counts and
// flags leave this process.
export type EnvEntry = {key: string; value: string};
type EnvLine = {prefix: string; key: string; separator: string; value: string; comment: string; ambiguous: boolean};
// One KEY=VALUE line, read conservatively: anything a shell or dotenv loader could read
// differently (escapes or $ expansion in double quotes, $ outside quotes, unmatched quotes)
// is ambiguous, so the file is kept as a whole document and never rewritten.
function parseEnvLine(raw: string): EnvLine | undefined {
    const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)(\s*=\s*)(.*?)\s*$/.exec(raw);
    if (!m) return undefined;
    const [, prefix, key, separator, rest] = m;
    if (rest.startsWith('#')) return {prefix, key, separator, value: '', comment: rest, ambiguous: false};
    const quote = rest[0];
    if (quote === '"' || quote === "'") {
        const end = rest.indexOf(quote, 1);
        if (end < 0) return {prefix, key, separator, value: '', comment: '', ambiguous: true};
        const value = rest.slice(1, end);
        const after = rest.slice(end + 1);
        if (after && !/^\s+#/.test(after)) return {prefix, key, separator, value, comment: '', ambiguous: true};
        return {prefix, key, separator, value, comment: after, ambiguous: quote === '"' && /[\\$`]/.test(value)};
    }
    const hash = rest.search(/\s#/);
    const value = hash >= 0 ? rest.slice(0, hash).trimEnd() : rest;
    // A hash without a space before it (abc#x) is a comment to dotenv but part of the value to a shell.
    return {prefix, key, separator, value, comment: hash >= 0 ? rest.slice(value.length) : '', ambiguous: /[$`"'\\#]/.test(value)};
}
export function parseEnv(text: string): {entries: EnvEntry[]; ambiguous: boolean} {
    const entries = new Map<string, string>();
    let ambiguous = false;
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const parsed = parseEnvLine(raw);
        if (!parsed || parsed.ambiguous || entries.has(parsed.key)) {ambiguous = true; continue;}
        entries.set(parsed.key, parsed.value);
    }
    return {entries: [...entries].map(([key, value]) => ({key, value})).filter(e => e.value !== ''), ambiguous};
}
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const HEX64_RE = /^[0-9a-f]{64}$/;
export function hmacDigest(nonceHex: string, value: string | Buffer) {
    if (!HEX64_RE.test(nonceHex)) throw new CodedError('invalid-nonce', 'Invalid verification nonce');
    return createHmac('sha256', Buffer.from(nonceHex, 'hex')).update(value).digest('hex');
}
export function sameDigest(left: string, right: string) {
    if (!HEX64_RE.test(left) || !HEX64_RE.test(right)) return false;
    return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}
export function safeDocumentFileName(filePath: string) {
    const clean = basename(filePath).replace(/[\x00-\x1f\x7f/\\]/g, '').trim().slice(0, 160);
    return !clean || clean === '.' || clean === '..' ? 'document' : clean;
}
export async function withTempBytesFile<T>(bytes: Buffer, platform: NodeJS.Platform, use: (path: string) => Promise<T>) {
    const directory = await mkdtemp(join(await templateRoot(platform), 'oxi-op-'));
    try {
        await chmod(directory, 0o700);
        const path = join(directory, 'payload');
        await writeFile(path, bytes, {mode: 0o600, flag: 'wx'});
        return await use(path);
    } finally {await rm(directory, {recursive: true, force: true});}
}
export function vaultStageError(stage: 'vault-get' | 'item-list', error: unknown): never {
    if (error instanceof CodedError && error.code === 'vault-identity') throw error;
    const prefix = stage.startsWith('vault-') ? stage : 'vault-' + stage;
    const message = 'Vault operation failed during ' + stage;
    if (error instanceof OpError) throw new CodedError(prefix + '-' + error.kind, message + (error.status === undefined ? '' : ' (process exit ' + error.status + ')'), error.kind);
    const existing = errorCode(error);
    if (existing) throw new CodedError(existing.startsWith('vault-') ? existing : prefix + '-' + existing, message);
    throw new CodedError(prefix + '-failed', message);
}
export async function prepareMigrationVault(run: Runner, env: NodeJS.ProcessEnv, vaultId: string, vaultLabel: string, signal?: AbortSignal) {
    const op = async (args: string[]) => run('op', args, env, undefined, signal);
    // `op` ends the same way for a dismissed prompt, a locked app, a lost connection and an unknown
    // vault ID, and a second command would prompt again right after a refusal. One uncached list
    // separates them: it fails without access, and a readable list without the ID means a wrong plan.
    let vaults: ({id?: unknown; name?: unknown} | null)[];
    try {
        vaults = opJson(await op(['vault', 'list', '--format=json', '--cache=false']));
        if (!Array.isArray(vaults)) throw new OpError('invalid-json');
    } catch (error) {vaultStageError('vault-get', error);}
    const vault = vaults.find(x => x?.id === vaultId);
    if (!vault) throw new CodedError('vault-not-found', 'This 1Password account does not list the target vault');
    if (vault.name !== vaultLabel) throw new CodedError('vault-identity', 'The target vault name differs from the one shown on the card');
    let rawItems: unknown;
    try {
        rawItems = opJson((await op(['item', 'list', '--vault', vaultId, '--format=json', '--cache=false'])).trim() || '[]');
    } catch (error) {vaultStageError('item-list', error);}
    if (!Array.isArray(rawItems)) throw new CodedError('vault-item-list-invalid-json', 'Vault item list is invalid');
    const items = rawItems.map((x: {id?: unknown; title?: unknown}) => ({id: String(x?.id ?? ''), title: String(x?.title ?? '')})).filter(x => x.id.length > 0);
    return {items};
}
export async function readBoundedRegularFile(file: string, maxBytes: number): Promise<Buffer> {
    // O_NONBLOCK: a pipe opens at once and is refused below, instead of blocking a file thread until someone writes to it.
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    let handle;
    try {handle = await open(file, flags);}
    catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ELOOP' || code === 'EMLINK') throw new CodedError('symlink', 'Symbolic links are not read during migration');
        if (lockedCodes.has(code ?? '')) throw new CodedError('file-locked', 'The file or its folder is locked against reading');
        throw error;
    }
    try {
        const info = await handle.stat();
        if (!info.isFile()) throw new CodedError('not-a-file', 'Not a regular file');
        if (info.size > maxBytes) throw new CodedError('file-too-large', 'File exceeds migration size limit');
        const chunks: Buffer[] = [];
        let total = 0;
        const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
        while (true) {
            const remaining = maxBytes + 1 - total;
            const {bytesRead} = await handle.read(buf, 0, Math.min(buf.length, remaining), null);
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > maxBytes) throw new CodedError('file-too-large', 'File exceeds migration size limit');
            chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
        }
        return Buffer.concat(chunks, total);
    } finally {await handle.close().catch(() => {});}
}
export async function readMigrationFile(file: string, kind: 'env' | 'document', maxBytes: number) {
    const limit = Math.min(maxBytes, migrationMaxBytes(kind));
    try {
        const bytes = await readBoundedRegularFile(file, limit);
        return {bytesBase64: bytes.toString('base64'), sha256: sha(bytes)};
    } catch (error) {
        if (error instanceof CodedError) throw error;
        throw new CodedError(fileFailure(error), 'Migration source file could not be read');
    }
}
export type ImportEntry = {file: string; title: string; kind: 'env' | 'document'};
export type ImportResult = {file: string; title: string; kind: 'env' | 'document'; state: 'imported' | 'already-imported' | 'differs' | 'failed' | 'empty'; itemId?: string; keys?: string[]; code?: string};
const envSectionLabel = 'Environment';
// Fields of the import section, matched by label so references stay valid.
function envFields(stored: {fields?: {label?: string; value?: string; section?: {id?: string; label?: string}}[]}) {
    return new Map<string, string>((stored.fields ?? []).filter(f => f.section?.label === envSectionLabel && typeof f.label === 'string').map(f => [f.label!, f.value ?? '']));
}
async function readDocumentBytes(op: (args: string[]) => Promise<string>, vaultId: string, itemId: string, platform: NodeJS.Platform = process.platform) {
    const dir = await mkdtemp(join(await templateRoot(platform), 'oxi-op-doc-'));
    try {
        await chmod(dir, 0o700);
        const out = join(dir, 'doc');
        await op(['document', 'get', itemId, '--vault', vaultId, '--out-file', out, '--force']);
        return await readFile(out);
    } finally {await rm(dir, {recursive: true, force: true});}
}
async function documentMatches(op: (args: string[]) => Promise<string>, vaultId: string, itemId: string, bytes: Buffer, platform: NodeJS.Platform = process.platform) {
    return sameDigest(sha(await readDocumentBytes(op, vaultId, itemId, platform)), sha(bytes));
}
async function importSingleBytes(
    op: (args: string[]) => Promise<string>,
    vaultId: string,
    entry: ImportEntry,
    bytes: Buffer,
    existingItemId: string | undefined,
    platform: NodeJS.Platform,
): Promise<ImportResult> {
    if (bytes.length > migrationMaxBytes(entry.kind)) {
        return {file: entry.file, title: entry.title, kind: entry.kind, state: 'failed', code: 'file-too-large'};
    }
    const parsed = entry.kind === 'env' ? parseEnv(bytes.toString('utf8')) : undefined;
    const kind: 'env' | 'document' = parsed && !parsed.ambiguous ? 'env' : 'document';
    let itemId = existingItemId;
    const reused = !!itemId;
    if (kind === 'env') {
        const values = parsed!.entries;
        if (!values.length) return {file: entry.file, title: entry.title, kind, state: 'empty'};
        if (!itemId) {
            const template = {title: entry.title, category: 'SECURE_NOTE', sections: [{id: 'env', label: envSectionLabel}], fields: [
                {id: 'notesPlain', type: 'STRING', purpose: 'NOTES', label: 'notesPlain', value: 'Imported by Oxi Op from a local environment file.'},
                ...values.map(v => ({id: 'env-' + v.key, label: v.key, type: 'CONCEALED', value: v.value, section: {id: 'env', label: envSectionLabel}})),
            ]};
            const created = await withTemplateFile(JSON.stringify(template), platform, path => op(['item', 'create', '--template', path, '--vault', vaultId, '--format=json']));
            itemId = opJson(created).id;
        }
        const fields = envFields(opJson(await op(['item', 'get', itemId!, '--vault', vaultId, '--reveal', '--format=json', '--cache=false'])));
        const same = fields.size === values.length && values.every(v => fields.has(v.key) && sameDigest(sha(fields.get(v.key)!), sha(v.value)));
        return {file: entry.file, title: entry.title, kind, state: same ? (reused ? 'already-imported' : 'imported') : 'differs', itemId, keys: values.map(v => v.key)};
    }
    if (!itemId) {
        const fileName = safeDocumentFileName(entry.file);
        itemId = await withTempBytesFile(bytes, platform, async tempPath => {
            const created = opJson(await op(['document', 'create', tempPath, '--vault', vaultId, '--title', entry.title, '--file-name', fileName, '--format=json'])).uuid ?? undefined;
            if (created) return created;
            const again = opJson((await op(['item', 'list', '--vault', vaultId, '--format=json', '--cache=false'])).trim() || '[]').filter((x: {title: string}) => x.title === entry.title);
            return again.length === 1 ? again[0].id : undefined;
        });
        if (!itemId) throw new CodedError('document-unconfirmed', 'Document creation could not be confirmed');
    }
    const same = await documentMatches(op, vaultId, itemId, bytes, platform);
    return {file: entry.file, title: entry.title, kind, state: same ? (reused ? 'already-imported' : 'imported') : 'differs', itemId};
}
export async function importMigrationPayload(
    run: Runner,
    env: NodeJS.ProcessEnv,
    vaultId: string,
    entry: ImportEntry,
    existingItemId: string | undefined,
    bytesBase64: string,
    expectedSha256: string,
    signal?: AbortSignal,
    platform: NodeJS.Platform = process.platform,
): Promise<ImportResult> {
    const op = async (args: string[]) => run('op', args, env, undefined, signal);
    const limit = migrationMaxBytes(entry.kind);
    try {
        if (bytesBase64.length > Math.ceil(limit / 3) * 4) throw new CodedError('file-too-large', 'File exceeds migration size limit');
        const bytes = Buffer.from(bytesBase64, 'base64');
        if (bytes.toString('base64') !== bytesBase64 || bytes.length > limit || !sameDigest(sha(bytes), expectedSha256)) {
            throw new CodedError('payload-corrupted', 'Transferred file checksum does not match source');
        }
        return await importSingleBytes(op, vaultId, entry, bytes, existingItemId, platform);
    } catch (error) {
        return {file: entry.file, title: entry.title, kind: entry.kind, state: 'failed', code: fileFailure(error)};
    }
}
export async function hashMigrationTarget(
    run: Runner,
    env: NodeJS.ProcessEnv,
    vaultId: string,
    itemId: string,
    nonce: string,
    signal?: AbortSignal,
    platform: NodeJS.Platform = process.platform,
): Promise<MigrationTarget> {
    if (!HEX64_RE.test(nonce)) throw new CodedError('invalid-nonce', 'Invalid verification nonce');
    const op = async (args: string[]) => run('op', args, env, undefined, signal);
    const stored = opJson(await op(['item', 'get', itemId, '--vault', vaultId, '--reveal', '--format=json', '--cache=false']));
    if (stored.category === 'DOCUMENT') {
        const docBytes = await readDocumentBytes(op, vaultId, itemId, platform);
        return {category: 'DOCUMENT', docHmac: hmacDigest(nonce, docBytes)};
    }
    const fields = envFields(stored);
    const fieldHmacs: Record<string, string> = {};
    for (const [label, value] of fields) fieldHmacs[label] = hmacDigest(nonce, value);
    return {category: 'ENV', fieldHmacs};
}
// Import each file as one item: env files become concealed fields in an "Environment" section,
// anything else (or an env file the reader cannot parse unambiguously) a document. An existing
// item with the same title is reused only if every value matches.
export async function importFiles(run: Runner, env: NodeJS.ProcessEnv, vaultId: string, entries: ImportEntry[], signal?: AbortSignal, platform: NodeJS.Platform = process.platform, preloadedItems?: {id: string; title: string}[]) {
    const op = async (args: string[]) => run('op', args, env, undefined, signal);
    const results: ImportResult[] = [];
    const existing = preloadedItems ? [...preloadedItems] : (() => {return null;})();
    let items: {id: string; title: string}[];
    if (existing) {
        items = existing;
    } else {
        try {
            items = opJson((await op(['item', 'list', '--vault', vaultId, '--format=json', '--cache=false'])).trim() || '[]') as {id: string; title: string}[];
        } catch (error) {vaultStageError('item-list', error);}
    }
    for (const entry of entries) {
        try {
            const bytes = await readBoundedRegularFile(entry.file, migrationMaxBytes(entry.kind));
            const matches = items.filter(x => x.title === entry.title);
            if (matches.length > 1) {results.push({file: entry.file, title: entry.title, kind: entry.kind, state: 'failed', code: 'duplicate-titles'}); continue;}
            const result = await importSingleBytes(op, vaultId, entry, bytes, matches[0]?.id, platform);
            if (result.itemId && !matches[0]) items.push({id: result.itemId, title: entry.title});
            results.push(result);
        } catch (error) {results.push({file: entry.file, title: entry.title, kind: entry.kind, state: 'failed', code: fileFailure(error)});}
    }
    return {results};
}
// After a verified import: in env files every checked value becomes an op:// reference (layout,
// comments, line endings and mode kept); documents are moved only with an archive folder. A file is only
// touched when the vault still holds identical values. Symbolic and hard links are refused so no
// other path keeps the plaintext. An env file stored as a document is never removed.
// The OS may refuse to change a file (macOS immutable flag set when a project is frozen, a read-only
// folder or volume). That is reported by code and never retried or forced: unlocking is the owner's call.
const lockedCodes = new Set(['EPERM', 'EACCES', 'EROFS']);
async function fsStep<T>(step: () => Promise<T>) {
    try {return await step();}
    catch (error) {
        if (lockedCodes.has((error as NodeJS.ErrnoException)?.code ?? '')) throw new CodedError('file-locked', 'The file or its folder is locked against changes; nothing was changed');
        throw error;
    }
}
const fileFailure = (error: unknown) => errorCode(error) ?? (typeof (error as NodeJS.ErrnoException)?.code === 'string' ? 'fs-' + (error as NodeJS.ErrnoException).code!.toLowerCase() : 'failed');
// Where an imported key file goes: its path under the owner's archive folder, relative to home.
export function archiveTarget(archiveDir: string, file: string, home = homedir()) {
    const rel = file.startsWith(home + '/') ? file.slice(home.length + 1) : file.replace(/^\/+/, '');
    if (!rel || rel.split('/').some(part => part === '..' || part === '')) throw new CodedError('archive-path', 'The file path cannot be placed in the archive folder');
    return join(archiveDir, rel);
}
// Archive folders are created one level at a time and never followed through a link: the root and
// every folder below it must be a real directory, so a planted link cannot carry a key elsewhere.
async function privateArchiveDir(archiveDir: string, target: string) {
    await fsStep(() => mkdir(archiveDir, {recursive: true, mode: 0o700}));
    let dir = archiveDir;
    for (const part of ['', ...relative(archiveDir, dirname(target)).split('/').filter(Boolean)]) {
        if (part) {
            dir = join(dir, part);
            await fsStep(() => mkdir(dir, {mode: 0o700})).catch(error => {if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;});
        }
        const info = await lstat(dir);
        if (info.isSymbolicLink() || !info.isDirectory()) throw new CodedError('archive-link', 'A folder in the archive path is a link or not a folder');
    }
    await fsStep(() => chmod(archiveDir, 0o700));
}
// Move without ever replacing what is already there: a hard link fails if the name exists, and the
// original name is removed only after the link is in place (undone if that removal fails).
// On another file system (EXDEV) the file is copied with an exclusive create instead, checked
// byte for byte against the verified snapshot, and only then removed from its old place.
export async function moveNoClobber(source: string, target: string, bytes: Buffer, mode: number, linkFile: (from: string, to: string) => Promise<void> = link, unchanged: () => Promise<void> = async () => {}) {
    const exists = (error: unknown) => {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new CodedError('archive-exists', 'A file with this path is already in the archive folder');
        throw error;
    };
    let copied = false;
    try {await fsStep(() => linkFile(source, target));}
    catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') exists(error);
        await fsStep(() => copyFile(source, target, fsConstants.COPYFILE_EXCL)).catch(exists);
        copied = true;
        try {
            await chmod(target, mode & 0o777);
            if (sha(await readFile(target)) !== sha(bytes)) throw new CodedError('archive-copy-differs', 'The archived copy differs from the checked file');
        } catch (failure) {await unlink(target).catch(() => {}); throw failure;}
    }
    // Both link and copy can race with source rotation. Recheck after the archive name exists;
    // on failure keep the current source and remove only the archive name we created.
    try {await unchanged(); await fsStep(() => unlink(source));}
    catch (error) {await unlink(target).catch(() => {}); throw error;}
    return copied;
}
// The file to rewrite, read once under the same guards wherever 1Password runs. It may change while
// 1Password is consulted: `unchanged` lets the caller act only on the exact snapshot checked.
async function migrationSnapshot({file, kind}: {file: string; kind: 'env' | 'document'}) {
    const info = await lstat(file);
    if (info.isSymbolicLink()) throw new CodedError('symlink', 'Symbolic links are not rewritten; clean the target file instead');
    if (!info.isFile()) throw new CodedError('not-a-file', 'Not a regular file');
    if (info.nlink > 1) throw new CodedError('hard-link', 'Hard-linked files are not rewritten');
    const read = () => readBoundedRegularFile(file, migrationMaxBytes(kind));
    const bytes = await read();
    const unchanged = async () => {
        const now = await lstat(file);
        if (now.ino !== info.ino || now.dev !== info.dev || now.size !== info.size || now.mtimeMs !== info.mtimeMs || !sameDigest(sha(await read()), sha(bytes)))
            throw new CodedError('changed-during-run', 'The file changed during the run; nothing was changed');
    };
    return {info, bytes, unchanged};
}
export async function applyMigrationReference(
    entry: {file: string; kind: 'env' | 'document'},
    vaultId: string,
    itemId: string,
    nonce: string,
    target: MigrationTarget,
    archiveDir?: string,
): Promise<{file: string; state: 'referenced' | 'moved' | 'skipped' | 'failed'; code?: string; keys?: number; movedTo?: string}> {
    try {
        if (!HEX64_RE.test(nonce)) throw new CodedError('invalid-nonce', 'Invalid verification nonce');
        const {info, bytes, unchanged} = await migrationSnapshot(entry);
        if (target.category === 'DOCUMENT') {
            if (entry.kind !== 'document') return {file: entry.file, state: 'skipped', code: 'kept-as-document'};
            if (!archiveDir) return {file: entry.file, state: 'skipped', code: 'no-archive-dir'};
            if (!sameDigest(hmacDigest(nonce, bytes), target.docHmac)) throw new CodedError('values-differ', 'Vault copy differs');
            const dest = archiveTarget(archiveDir, entry.file);
            await privateArchiveDir(archiveDir, dest);
            await unchanged();
            await moveNoClobber(entry.file, dest, bytes, info.mode, link, unchanged);
            return {file: entry.file, state: 'moved', movedTo: dest};
        }
        if (entry.kind !== 'env') throw new CodedError('kind-mismatch', 'Planned kind differs from the stored item');
        const parsed = parseEnv(bytes.toString('utf8'));
        if (parsed.ambiguous) throw new CodedError('ambiguous-file', 'File is not a plain env file');
        const checked = new Map(parsed.entries.map(e => [e.key, e.value]));
        if (!checked.size) return {file: entry.file, state: 'skipped', code: 'empty'};
        for (const [key, value] of checked) {
            if (!Object.hasOwn(target.fieldHmacs, key) || !sameDigest(hmacDigest(nonce, value), target.fieldHmacs[key]!)) {
                throw new CodedError('values-differ', 'Vault copy differs');
            }
        }
        let replaced = 0;
        const text = bytes.toString('utf8').split('\n').map(full => {
            const cr = full.endsWith('\r') ? '\r' : '';
            const raw = cr ? full.slice(0, -1) : full;
            if (raw.trim().startsWith('#')) return full;
            const line = parseEnvLine(raw);
            if (!line || !checked.has(line.key) || checked.get(line.key) !== line.value) return full;
            replaced++;
            return line.prefix + line.key + line.separator + 'op://' + vaultId + '/' + itemId + '/' + envSectionLabel + '/' + line.key + line.comment + cr;
        }).join('\n');
        if (replaced !== checked.size) throw new CodedError('rewrite-incomplete', 'Not every checked value could be rewritten; nothing was changed');
        const temp = entry.file + '.oxi-op-' + process.pid;
        await fsStep(() => writeFile(temp, text, {mode: info.mode & 0o777, flag: 'wx'}));
        try {
            await chmod(temp, info.mode & 0o777);
            await unchanged();
            await fsStep(() => rename(temp, entry.file));
        } catch (error) {await rm(temp, {force: true}); throw error;}
        return {file: entry.file, state: 'referenced', keys: replaced};
    } catch (error) {
        return {file: entry.file, state: 'failed', code: fileFailure(error)};
    }
}
// Imported key files are never deleted: with an archive folder they are moved there (0700 folders,
// same name and relative path), without one they stay where they are.
export async function replaceWithReferences(run: Runner, env: NodeJS.ProcessEnv, vaultId: string, entries: (ImportEntry & {itemId: string})[], signal?: AbortSignal, archiveDir?: string) {
    const op = async (args: string[]) => run('op', args, env, undefined, signal);
    const results: {file: string; state: 'referenced' | 'moved' | 'skipped' | 'failed'; code?: string; keys?: number; movedTo?: string}[] = [];
    for (const entry of entries) {
        try {
            const {info, bytes, unchanged} = await migrationSnapshot(entry);
            const stored = opJson(await op(['item', 'get', entry.itemId, '--vault', vaultId, '--reveal', '--format=json', '--cache=false']));
            if (stored.category === 'DOCUMENT') {
                if (entry.kind !== 'document') {results.push({file: entry.file, state: 'skipped', code: 'kept-as-document'}); continue;}
                if (!archiveDir) {results.push({file: entry.file, state: 'skipped', code: 'no-archive-dir'}); continue;}
                if (!await documentMatches(op, vaultId, entry.itemId, bytes)) throw new CodedError('values-differ', 'Vault copy differs');
                const target = archiveTarget(archiveDir, entry.file);
                await privateArchiveDir(archiveDir, target);
                await unchanged();
                await moveNoClobber(entry.file, target, bytes, info.mode, link, unchanged);
                results.push({file: entry.file, state: 'moved', movedTo: target});
                continue;
            }
            if (entry.kind !== 'env') throw new CodedError('kind-mismatch', 'Planned kind differs from the stored item');
            const fields = envFields(stored);
            const parsed = parseEnv(bytes.toString('utf8'));
            if (parsed.ambiguous) throw new CodedError('ambiguous-file', 'File is not a plain env file');
            const checked = new Map(parsed.entries.map(e => [e.key, e.value]));
            for (const [key, value] of checked) if (!fields.has(key) || !sameDigest(sha(fields.get(key)!), sha(value))) throw new CodedError('values-differ', 'Vault copy differs');
            let replaced = 0;
            const text = bytes.toString('utf8').split('\n').map(full => {
                const cr = full.endsWith('\r') ? '\r' : '';
                const raw = cr ? full.slice(0, -1) : full;
                if (raw.trim().startsWith('#')) return full;
                const line = parseEnvLine(raw);
                if (!line || !checked.has(line.key) || checked.get(line.key) !== line.value) return full;
                replaced++;
                return line.prefix + line.key + line.separator + 'op://' + vaultId + '/' + entry.itemId + '/' + envSectionLabel + '/' + line.key + line.comment + cr;
            }).join('\n');
            if (replaced !== checked.size) throw new CodedError('rewrite-incomplete', 'Not every checked value could be rewritten; nothing was changed');
            const temp = entry.file + '.oxi-op-' + process.pid;
            await fsStep(() => writeFile(temp, text, {mode: info.mode & 0o777, flag: 'wx'}));
            // The rewritten copy never outlives a failed step.
            try {
                await chmod(temp, info.mode & 0o777);
                await unchanged();
                await fsStep(() => rename(temp, entry.file));
            } catch (error) {await rm(temp, {force: true}); throw error;}
            results.push({file: entry.file, state: 'referenced', keys: replaced});
        } catch (error) {results.push({file: entry.file, state: 'failed', code: fileFailure(error)});}
    }
    return {results};
}
