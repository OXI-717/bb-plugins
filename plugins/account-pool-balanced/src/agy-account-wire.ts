import {z} from 'zod';
import {hostLoginAnswerSchema, hostLoginIdSchema, hostLoginProgressSchema, hostLoginStartSchema, hostLoginSubmitSchema} from './host-login-wire.js';

/** The account in Pooler and its profile on every machine have the same name. */
export const agyAccountIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{2,39}$/);
const exitId = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
const hostId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const nothing = z.object({}).strict();
const profile = z.object({id: agyAccountIdSchema}).strict();

/** Why the machine's command refused. A word this version does not know counts as `failed`. */
const AGY_REFUSALS = ['bad-request', 'unknown-account', 'unknown-exit', 'exit-busy', 'exit-unavailable', 'other-data', 'legacy', 'signed-in', 'busy',
  'client-missing', 'client-unsigned', 'repair-by-installer', 'no-answer', 'failed'] as const;
export const agyRefusalSchema = z.enum(AGY_REFUSALS);
export type AgyRefusal = z.infer<typeof agyRefusalSchema>;

/** One point of a check: in order, or what is wrong. */
const item = <const T extends readonly [string, ...string[]]>(...codes: T) => z.enum(['ok', ...codes, 'failed']);
export const agyCheckSchema = z.object({
  email: z.string().max(320).nullable(),
  login: item('sign-in-needed', 'network'),
  exit: item('exit-unavailable', 'exit-mismatch'),
  models: item('sign-in-needed', 'no-models', 'network'),
  hooks: item('hooks-missing'),
}).strict();
export type AgyCheck = z.infer<typeof agyCheckSchema>;
export const AGY_CHECK_ITEMS = ['login', 'exit', 'models', 'hooks'] as const;

/** `legacy`: connected the old way, only the check works for it. */
const profileState = z.enum(['empty', 'signed-in', 'sign-in-needed', 'broken', 'legacy']);
const exit = z.object({id: exitId, label: z.string().min(1).max(80), free: z.boolean()}).strict();
export type AgyExit = z.infer<typeof exit>;
/** `client-changed`: the client renewed itself and still is Google's own. Chats work. */
export const agyClientStateSchema = z.enum(['ok', 'client-changed', 'client-unsigned', 'client-missing']);
export const agyMachineSchema = z.object({
  client: z.object({version: z.string().max(40).nullable(), state: agyClientStateSchema}).strict(),
  exits: z.array(exit).max(64),
  accounts: z.array(z.object({id: agyAccountIdSchema, state: profileState, exit: exitId.nullable()}).strict()).max(64),
}).strict();
export type AgyMachine = z.infer<typeof agyMachineSchema>;

const done = z.object({state: z.literal('done')}).strict();
const refused = z.object({state: z.literal('refused'), code: agyRefusalSchema}).strict();
const outcome = z.discriminatedUnion('state', [done, refused]);
export type AgyOutcome = z.infer<typeof outcome>;
export const agyDescriptionSchema = z.discriminatedUnion('state', [
  z.object({state: z.literal('ready'), machine: agyMachineSchema}).strict(),
  /** The machine has no command for these accounts. */
  z.object({state: z.literal('missing')}).strict(),
  refused]);
export type AgyDescription = z.infer<typeof agyDescriptionSchema>;
const checked = z.discriminatedUnion('state', [z.object({state: z.literal('checked'), check: agyCheckSchema}).strict(), refused]);
export type AgyChecked = z.infer<typeof checked>;

/** What the plugin's process on the machine of the client answers. No method takes a path, a port, a variable or a command. */
export const agyAccountHostMethods = {
  agyDescribe: {input: nothing, output: agyDescriptionSchema},
  agyCreate: {input: profile.extend({exit: exitId}).strict(), output: outcome},
  agyCheck: {input: profile, output: checked},
  agyRepair: {input: profile, output: outcome},
  agyRemoveEmpty: {input: profile, output: outcome},
  /** `again`: a new sign-in in place of the one that is there, which works until the new one succeeds. */
  agyLoginStart: {input: profile.extend({again: z.boolean()}).strict(), output: hostLoginStartSchema},
  agyLoginProgress: {input: hostLoginIdSchema, output: hostLoginProgressSchema},
  agyLoginSubmit: {input: hostLoginSubmitSchema, output: hostLoginAnswerSchema},
  agyLoginCancel: {input: hostLoginIdSchema, output: nothing},
};

const place = z.object({accountId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), hostId}).strict();
export const agyLastCheckSchema = agyCheckSchema.extend({at: z.number().int().nonnegative(),
  /** The last email that was seen here. It stays when the sign-in has ended. */
  seen: agyCheckSchema.shape.email}).strict();
export type AgyLastCheck = z.infer<typeof agyLastCheckSchema>;
/** A sign-in that must not be used: another machine of this account has another one, or another account has the same. */
const conflict = z.enum(['other-email', 'email-taken']);
export type AgyConflict = z.infer<typeof conflict>;
export const agyStatusSchema = z.object({
  machines: z.array(z.object({
    hostId, name: z.string().max(256),
    /** `silent`: it does not answer now. `missing`: it has no command for these accounts. */
    state: z.enum(['ready', 'missing', 'silent']),
    client: agyClientStateSchema.nullable(),
  }).strict()).max(256),
  exits: z.array(z.object({id: exitId, label: z.string().max(80),
    /** No account has it, on any machine. */
    free: z.boolean(),
    /** The account of this pool that has it. Null: free, or held by an account that is not in the pool. */
    holder: place.shape.accountId.nullable(),
    hostIds: z.array(hostId).max(256)}).strict()).max(64),
  accounts: z.array(z.object({
    accountId: place.shape.accountId,
    exit: z.object({id: exitId, label: z.string().max(80)}).strict().nullable(),
    machines: z.array(z.object({
      hostId,
      /** `absent`: the profile is not made yet. Null: the machine does not tell. */
      state: z.enum(['absent', ...profileState.options]).nullable(),
      /** Passed its first check here, or worked before Pooler asked for one. Otherwise it stays switched off. */
      accepted: z.boolean(),
      check: agyLastCheckSchema.nullable(),
      conflict: conflict.nullable(),
    }).strict()).max(32),
  }).strict()).max(32),
}).strict();
export type AgyStatus = z.infer<typeof agyStatusSchema>;
export type AgyAccountView = AgyStatus['accounts'][number];

const connectRefusal = z.enum(['machine-unavailable', 'account-not-found', 'exit-busy', 'other-exit', 'executor-limit']);
export type AgyConnectRefusal = z.infer<typeof connectRefusal>;
export const agyConnectResultSchema = z.discriminatedUnion('state', [
  /** The account is in the pool, switched off. `failed`: machines where its profile could not be made; the same call tries again. */
  z.object({state: z.literal('saved'), accountId: place.shape.accountId, failed: z.array(z.object({hostId, code: agyRefusalSchema}).strict()).max(32)}).strict(),
  z.object({state: z.literal('refused'), code: connectRefusal}).strict(),
]);
export type AgyConnectResult = z.infer<typeof agyConnectResultSchema>;
export const agyConnectInputSchema = z.object({
  /** Null: a new account. Otherwise the machines join it, those that have it already are left as they are. */
  accountId: place.shape.accountId.nullable(),
  hostIds: z.array(hostId).min(1).max(8).refine(ids => new Set(ids).size === ids.length),
  exitId,
}).strict();
export type AgyConnectInput = z.infer<typeof agyConnectInputSchema>;
export type AgyPlace = z.infer<typeof place>;

export const agyAccountRpc = {
  'agyAccounts.status': {input: z.null(), output: agyStatusSchema},
  'agyAccounts.connect': {input: agyConnectInputSchema, output: agyConnectResultSchema},
  'agyAccounts.check': {input: place, output: outcome},
  'agyAccounts.repair': {input: place, output: outcome},
  'agyAccounts.loginStart': {input: place.extend({again: z.boolean()}).strict(), output: hostLoginStartSchema},
  'agyAccounts.loginProgress': {input: hostLoginIdSchema.extend(place.shape).strict(), output: hostLoginProgressSchema},
  'agyAccounts.loginSubmit': {input: hostLoginSubmitSchema.extend(place.shape).strict(), output: hostLoginAnswerSchema},
  'agyAccounts.loginCancel': {input: hostLoginIdSchema.extend(place.shape).strict(), output: z.null()},
};
