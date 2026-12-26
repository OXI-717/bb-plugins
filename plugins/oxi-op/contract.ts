import {healthReport} from './health.js';
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { CodedError, opFailureKinds } from './errors.js';
import {planShape, privateValue, validPlan} from './intake.js';
import {assignmentSchema} from './task-contract.js';
export const operationSchema = z.object({ name: z.string().min(1), label: z.string().min(1).max(160).optional(), purpose: z.string().min(1).max(500).optional(), argv: z.array(z.string()).min(1).max(100), references: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().startsWith('op://')), referenceLabels: z.record(z.string(), z.object({item: z.string().min(1).max(160), field: z.string().min(1).max(160)}).strict()).optional() }).strict();
// Items an `op run` has to read for its references; the last part of a reference is the field.
export const referencedItems = (references: Record<string, string>) => Math.max(1, new Set(Object.values(references).map(x => x.split('/').slice(0, 4).join('/'))).size);
export const cardText = /^[^\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]*$/u;
export const multilineCardText = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Zl}\p{Zp}\p{Bidi_Control}]*$/u;
// Upper limits of the cache settings: nothing may turn a short reuse into permanent storage.
export const cacheBounds = {ttlSeconds: 7200, maxEntries: 2048, refreshCooldownSeconds: 3600};
const absolutePath = z.string().regex(/^\/[^\0]*$/).regex(cardText);
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
export const MIGRATION_ENV_MAX_BYTES = 256 * 1024;
export const MIGRATION_DOCUMENT_MAX_BYTES = 2 * 1024 * 1024;
export const MIGRATION_BASE64_MAX_CHARS = Math.ceil(MIGRATION_DOCUMENT_MAX_BYTES / 3) * 4;
export const migrationMaxBytes = (kind: 'env' | 'document') =>
    kind === 'env' ? MIGRATION_ENV_MAX_BYTES : MIGRATION_DOCUMENT_MAX_BYTES;
const migrationEntrySchema = z.object({file: absolutePath, title: z.string().min(1).max(160), kind: z.enum(['env', 'document'])}).strict();
const migrationResultSchema = z.object({file: z.string(), title: z.string().optional(), kind: z.string().optional(), state: z.string(), itemId: z.string().optional(), keys: z.union([z.array(z.string()), z.number()]).optional(), code: z.string().optional(), movedTo: z.string().optional()}).strict();
const migrationTargetSchema = z.discriminatedUnion('category', [
    z.object({category: z.literal('DOCUMENT'), docHmac: hex64}).strict(),
    z.object({category: z.literal('ENV'), fieldHmacs: z.record(z.string(), hex64)}).strict(),
]);
export type MigrationTarget = z.infer<typeof migrationTargetSchema>;
export const keyReferenceSchema = z.object({item: z.string().min(1).max(160).regex(/^[^/\n]+$/).regex(cardText), field: z.string().min(1).max(160).regex(/^[^/\n]+$/).regex(cardText)}).strict();
const vaultRef = z.string().regex(/^[a-z0-9]{26}$/);
const itemRef = z.string().min(1).max(160).regex(cardText);
export const tidyStepSchema = z.discriminatedUnion('kind', [
    z.object({kind: z.literal('same'), a: z.object({vaultId: vaultRef, item: itemRef}).strict(), b: z.object({vaultId: vaultRef, item: itemRef}).strict()}).strict(),
    z.object({kind: z.literal('move'), vaultId: vaultRef, item: itemRef, toVaultId: vaultRef}).strict(),
    z.object({kind: z.literal('archive'), vaultId: vaultRef, item: itemRef}).strict(),
    z.object({kind: z.literal('delete-vault'), vaultId: vaultRef}).strict(),
    z.object({kind: z.literal('note'), vaultId: vaultRef, item: itemRef, text: z.string().trim().min(1).max(20000).regex(multilineCardText), expectedId:vaultRef.optional(), expectedVersion:z.number().int().positive().optional()}).strict(),
]);
export const routeSchema = z.object({
    projectId: z.string().min(1),
    profile: z.string().min(1).max(80).default('default'),
    label: z.string().min(1).max(160).optional(),
    hostId: z.string().min(1),
    credentialHostId: z.string().min(1).optional(),
    hostLabel: z.string().min(1).max(160).optional(),
    vaultId: z.string().min(1),
    vaultLabel: z.string().min(1).max(160).optional(),
    opBinary: z.string().min(1).default('op'),
    authentication: z.enum(['desktop', 'service-account']).default('service-account'),
    accountId: z.string().min(1).optional(),
    tokenEnvironment: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
    tokenSetting: z.enum(['serviceAccountToken', 'projectServiceAccounts']).optional(),
    requireApproval: z.boolean().default(true),
    operations: z.array(operationSchema).default([]),
    // Desktop approval may happen on whichever listed owner machine is connected, in this order.
    desktopHosts: z.array(z.object({hostId: z.string().min(1), opBinary: absolutePath, opBroker: absolutePath.optional()}).strict()).min(1).max(4).optional(),
    // Socket of the OXI Op broker service on the credential machine (desktop routes only).
    opBroker: absolutePath.optional(),
    // Service-account work runs on the requesting session's machine when it is listed here.
    sessionHosts: z.record(z.string().min(1), absolutePath).optional(),
    // Agents may run their own commands with keys from this vault, without a form.
    allowAgentCommands: z.boolean().default(false),
}).strict().refine(x => x.authentication === 'desktop'
    ? !!x.accountId && !x.tokenEnvironment && !x.tokenSetting && (!(x.credentialHostId || x.desktopHosts) || x.requireApproval) && !(x.credentialHostId && x.desktopHosts) && !x.sessionHosts && !x.allowAgentCommands && !(x.opBroker && x.desktopHosts)
    : (!!x.tokenEnvironment !== !!x.tokenSetting) && !x.accountId && !x.credentialHostId && !x.desktopHosts && !x.opBroker && (!x.allowAgentCommands || !x.requireApproval),
    'Configure one explicit op authentication mode');
export type Route = z.infer<typeof routeSchema>;
// Store failures travel as validated data: host transports may replace thrown errors.
export const storeFailureCode = z.enum(['op-item-list','op-item-template','op-item-create','op-item-get','duplicate-items','template-fields','item-differs','store-invalid-response','store-in-progress','store-cancelled','store-host-failed']);
export function resolveRoute(routes: unknown, projectId: string, profile = 'default') {
    const matches = z.array(routeSchema).parse(routes).filter(x => x.projectId === projectId && x.profile === profile);
    if (matches.length !== 1) {
        const profiles = [...new Set(z.array(routeSchema).parse(routes).filter(x => x.projectId === projectId).map(x => x.profile))].slice(0, 12);
        throw new CodedError('project-not-connected', '1Password access needs exactly one route for this BB project and profile. Configured profiles for this project: ' + JSON.stringify(profiles) + '. Select an existing profile explicitly, or ask the owner to connect this project in Oxi Op settings. No credential was requested or read. Do not use macOS Keychain, another project route, chat, or command arguments as a fallback for passwords.');
    }
    return matches[0];
}
// Reuse of keys by unattended commands. The values stay on the machine that read them: the server
// sends the policy, and a new epoch of a vault retires every entry read before it. The instance
// tells a restarted server, whose epochs start again, from the previous one.
export const cachePolicySchema = z.object({instance: z.string().uuid(), epoch: z.number().int().min(0), ttlSeconds: z.number().int().min(0).max(cacheBounds.ttlSeconds), maxEntries: z.number().int().min(1).max(cacheBounds.maxEntries), refreshCooldownSeconds: z.number().int().min(0).max(cacheBounds.refreshCooldownSeconds)}).strict();
export type CachePolicy = z.infer<typeof cachePolicySchema>;
const count = z.number().int().min(0);
// The number of op calls a service account made. The server counts it and removes it from results.
const counted = {upstreamCalls: count.optional()};
// How many calls the work may make, and what is left of each limit, so that a refusal on the
// machine can name the one that stopped it.
const bounded = {maxUpstreamCalls: count.optional(), upstreamAvailable: z.object({project: count.optional(), account: count.optional()}).strict().optional()};
const storeBase = {route:routeSchema, serviceAccountToken:z.string().optional(), title:z.string().min(1).max(160)};
const storeInput = z.union([
    z.object({...storeBase,username:z.string().max(200),password:privateValue}).strict(),
    z.object({...storeBase,...planShape,values:z.array(privateValue).min(1).max(12)}).strict()
        .refine(x=>validPlan(x) && x.fields.length===x.values.length),
]);
export const contract = defineRpcContract({
    runPrepared: {input:z.object({route:routeSchema,serviceAccountToken:z.string(),assignment:assignmentSchema}).strict(),output:z.object({completed:z.literal(true)}).strict()},
    provisionVault: {input: z.object({route: routeSchema, projectId: z.string().min(1), name: z.string().min(1).max(160), existingVaultId: z.string().min(1).optional()}).strict(), output: z.object({vaultId: z.string(), name: z.string()}).strict()},
    issueServiceAccounts: {input: z.object({route: routeSchema, projectId: z.string().min(1), vaultName: z.string().min(1).max(160), backupVaultId: z.string().min(1), expiresIn: z.string().regex(/^[1-9][0-9]{0,3}[dhw]$/).optional(), replaceExisting: z.boolean().optional(), accounts: z.array(z.object({profile: z.string().min(1).max(80), name: z.string().min(1).max(160), permissions: z.union([z.tuple([z.literal('read_items')]), z.tuple([z.literal('read_items'), z.literal('write_items')])])}).strict()).min(1).max(4)}).strict(), output: z.object({vaultId: z.string(), vaultName: z.string(), accounts: z.array(z.object({profile: z.string(), token: z.string().min(1), recovered: z.boolean()}).strict())}).strict()},
    describeScope: {input: z.object({opBinary: absolutePath, serviceAccountToken: z.string().min(1), projectId: z.string().min(1).optional()}).strict(), output: z.object({vaults: z.array(z.object({id: z.string(), name: z.string()}).strict()).max(20), ...counted}).strict()},
    deleteSelftest: {input: z.object({route: routeSchema, serviceAccountToken: z.string().min(1), title: z.string().regex(/^OXI OP selftest [0-9a-f-]{36}$/)}).strict(), output: z.object({deleted: z.number().int(), ...counted}).strict()},
    serviceHealth:{input:z.object({route:routeSchema,serviceAccountToken:z.string().optional(),budget:z.union([z.literal(1),z.literal(2)])}).strict(),output:healthReport.extend(counted)},
    probeScope: {input: z.object({route: routeSchema, serviceAccountToken: z.string().min(1)}).strict(), output: z.object({vaultIds: z.array(z.string()), writable: z.boolean(), writeFailure: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(), ...counted}).strict()},
    listKeys: {input: z.object({route: routeSchema, serviceAccountToken: z.string().min(1), cache: cachePolicySchema.optional(), ...bounded}).strict(), output: z.object({items: z.array(z.object({item: z.string(), fields: z.array(z.string())}).strict()), ...counted}).strict()},
    exec: {input: z.object({route: routeSchema, serviceAccountToken: z.string().min(1), argv: z.array(z.string()).min(1).max(200), keys: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), keyReferenceSchema), cwd: absolutePath.optional(), timeoutSeconds: z.number().int().min(1).max(600), cache: cachePolicySchema.optional(), refresh: z.boolean().optional(), requestId: z.string().uuid().optional(), ...bounded}).strict(), output: z.object({exitCode: z.number().int(), output: z.string(), truncated: z.boolean(), timedOut: z.boolean(), escapedProcess: z.boolean(), cache: z.object({hits: count, misses: count, refreshThrottled: z.boolean()}).strict().optional(), ...counted}).strict()},
    resolve: {input: z.object({route: routeSchema, operation: z.string()}).strict(), output: z.object({bindings: z.record(z.string(), z.string())}).strict()},
    execute: {input: z.object({route: routeSchema, operation: z.string(), bindings: z.record(z.string(), z.string())}).strict(), output: z.object({completed: z.literal(true)}).strict()},
    overview: {input: z.object({route: routeSchema, serviceVaultIds: z.array(z.string()).max(200), registryTitle: z.string().min(1).optional()}).strict(), output: z.object({vaultTotal: z.number().int(), vaultsTruncated: z.boolean(), registryRead: z.boolean(), vaults: z.array(z.object({id: z.string(), name: z.string(), service: z.boolean(), marker: z.string().optional(), error: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(), itemTotal: z.number().int().optional(), itemsTruncated: z.boolean().optional(), items: z.array(z.object({title: z.string(), category: z.string(), createdAt: z.string(), updatedAt: z.string()}).strict()).optional()}).strict())}).strict()},
    importFiles: {input: z.object({route: routeSchema, mode: z.enum(['import', 'reference']), archiveDir: absolutePath.optional(), entries: z.array(migrationEntrySchema).min(1).max(100)}).strict(), output: z.object({results: z.array(migrationResultSchema)}).strict()},
    prepareMigrationVault: {input: z.object({route: routeSchema}).strict(), output: z.object({items: z.array(z.object({id: z.string().min(1).max(160), title: z.string()}).strict())}).strict()},
    readMigrationFile: {input: z.object({route: routeSchema, file: absolutePath, kind: z.enum(['env', 'document']), maxBytes: z.number().int().min(1).max(MIGRATION_DOCUMENT_MAX_BYTES)}).strict(), output: z.object({bytesBase64: z.string().max(MIGRATION_BASE64_MAX_CHARS), sha256: hex64}).strict()},
    importMigrationPayload: {input: z.object({route: routeSchema, entry: migrationEntrySchema, existingItemId: z.string().min(1).max(160).optional(), bytesBase64: z.string().max(MIGRATION_BASE64_MAX_CHARS), sha256: hex64}).strict(), output: migrationResultSchema},
    hashMigrationTarget: {input: z.object({route: routeSchema, itemId: z.string().min(1).max(160), nonce: hex64}).strict(), output: migrationTargetSchema},
    applyMigrationReference: {input: z.object({route: routeSchema, file: absolutePath, kind: z.enum(['env', 'document']), vaultId: vaultRef, itemId: z.string().min(1).max(160), nonce: hex64, target: migrationTargetSchema, archiveDir: absolutePath.optional()}).strict(), output: migrationResultSchema},
    programAvailable: {input: z.object({program: z.string().min(1).max(4096), cwd: absolutePath.optional()}).strict(), output: z.object({available: z.boolean()}).strict()},
    resolveKeys: {input: z.object({route: routeSchema, keys: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), keyReferenceSchema)}).strict(), output: z.object({bindings: z.record(z.string(), z.string())}).strict()},
    execResolved: {input: z.object({argv: z.array(z.string()).min(1).max(200), bindings: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string()), cwd: absolutePath.optional(), timeoutSeconds: z.number().int().min(1).max(600)}).strict(), output: z.object({exitCode: z.number().int(), output: z.string(), truncated: z.boolean(), timedOut: z.boolean(), escapedProcess: z.boolean()}).strict()},
    tidy: {input: z.object({route: routeSchema, steps: z.array(tidyStepSchema).min(1).max(20)}).strict(), output: z.object({results: z.array(z.object({kind: z.string(), ok: z.boolean(), code: z.string().optional(), same: z.boolean().optional(), sameUsername: z.boolean().optional()}).strict())}).strict()},
    inventory: { input: z.object({route: routeSchema, registryTitle: z.string().min(1)}).strict(), output: z.object({expectedId:vaultRef,expectedVersion:z.number().int().positive(),vaults:z.array(z.object({id:vaultRef,name:z.string()}))}) },
    verify: { input: z.object({ route: routeSchema, serviceAccountToken: z.string().optional() }).strict(), output: z.object({ verified: z.literal(true), cleaned: z.literal(true), ...counted }) },
    check: { input: z.object({ route: routeSchema, serviceAccountToken: z.string().optional() }).strict(), output: z.object({ authorized: z.literal(true), ...counted }) },
    store: { input: storeInput, output: z.union([z.object({ itemId: z.string(), verified: z.literal(true), ...counted }).strict(), z.object({failed:z.literal(true),code:storeFailureCode,reason:z.enum(opFailureKinds).optional(),...counted}).strict()]) },
    // Control of the memory above. No answer names an item or a field.
    clearCache: {input: z.object({projectId: z.string().min(1).optional(), vaultId: z.string().min(1).optional()}).strict(), output: z.object({cleared: count}).strict()},
    cacheStatus: {input: z.object({projectId: z.string().min(1)}).strict(), output: z.object({hits: count, misses: count, evictions: count, entriesCount: count}).strict()},
    // For an exec whose answer was lost: how many op calls it made, if this machine still knows.
    upstreamUsage: {input: z.object({requestId: z.string().uuid()}).strict(), output: z.object({upstreamCalls: count.nullable()}).strict()},
    run: { input: z.object({ route: routeSchema, serviceAccountToken: z.string().optional(), operation: z.string() }).strict(), output: z.object({ completed: z.literal(true), ...counted }) },
});
