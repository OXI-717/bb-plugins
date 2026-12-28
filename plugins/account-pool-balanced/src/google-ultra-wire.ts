import {z} from 'zod';
import {hostLoginAnswerSchema, hostLoginIdSchema, hostLoginProgressSchema, hostLoginStartSchema, hostLoginSubmitSchema} from './host-login-wire.js';

const nothing = z.object({}).strict();
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const projectChange = z.object({projectId: id, enabled: z.boolean()}).strict();

export const googleUltraInfoSchema = z.object({
  /** Null: nobody is signed in on this machine. */
  login: z.object({email: z.string().max(320).nullable(), at: z.number().int().nullable()}).strict().nullable(),
  /** Null: the launcher would not accept the list, and this page does not touch it. */
  projects: z.array(z.string().max(256)).max(4096).nullable(),
}).strict();
export type GoogleUltraInfo = z.infer<typeof googleUltraInfoSchema>;

/** What the plugin's process on the machine of the client answers. No method takes a command, a path or a variable. */
export const googleUltraHostMethods = {
  /** Null: the client's launcher is not installed there. */
  googleUltraInfo: {input: nothing, output: googleUltraInfoSchema.nullable()},
  googleUltraLoginStart: {input: nothing, output: hostLoginStartSchema},
  googleUltraLoginProgress: {input: hostLoginIdSchema, output: hostLoginProgressSchema},
  googleUltraLoginSubmit: {input: hostLoginSubmitSchema, output: hostLoginAnswerSchema},
  googleUltraLoginCancel: {input: hostLoginIdSchema, output: nothing},
  googleUltraSetProject: {input: projectChange, output: z.object({state: z.enum(['saved', 'list-unusable'])}).strict()},
  googleUltraLogout: {input: nothing, output: z.object({state: z.enum(['done', 'failed'])}).strict()},
};

const machine = z.object({hostId: id}).strict();
export const googleUltraStatusSchema = z.object({
  /** A connected machine did not tell whether it has the launcher, so the list may lack it. */
  unanswered: z.boolean(),
  /** Machines that have the launcher, the pool server first. Empty: the page shows nothing. */
  machines: z.array(z.object({hostId: id, name: z.string().max(256),
    /** Null: the machine did not answer now. */
    info: googleUltraInfoSchema.nullable()}).strict()).max(256),
}).strict();
export type GoogleUltraStatus = z.infer<typeof googleUltraStatusSchema>;
const refused = z.object({state: z.literal('refused'), code: z.enum(['list-unusable', 'project-unknown', 'logout-failed'])}).strict();
const done = z.discriminatedUnion('state', [z.object({state: z.literal('done')}).strict(), refused]);
export type GoogleUltraChange = z.infer<typeof done>;

export const googleUltraRpc = {
  'googleUltra.status': {input: z.null(), output: googleUltraStatusSchema},
  'googleUltra.loginStart': {input: machine, output: hostLoginStartSchema},
  'googleUltra.loginProgress': {input: hostLoginIdSchema.extend(machine.shape).strict(), output: hostLoginProgressSchema},
  'googleUltra.loginSubmit': {input: hostLoginSubmitSchema.extend(machine.shape).strict(), output: hostLoginAnswerSchema},
  'googleUltra.loginCancel': {input: hostLoginIdSchema.extend(machine.shape).strict(), output: z.null()},
  'googleUltra.setProject': {input: projectChange.extend(machine.shape).strict(), output: done},
  'googleUltra.logout': {input: machine, output: done},
};
