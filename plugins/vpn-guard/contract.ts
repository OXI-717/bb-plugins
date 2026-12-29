import {rpcDiagnosticSchema} from './remote-evidence.js';
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {automationInputSchema,automationReplySchema,automationStatusSchema} from './automation-contract.js';
import {guardEventSchema} from './event-journal.js';
import {changeSchema} from './protection-changes.js';

export const evidenceSchema=z.object({state:z.enum(['connected','disconnected','unknown']),assurance:z.enum(['verified_ipv4','system_ipv4','unverified','invalid']),source:z.enum(['incy','tailscale','happ']).optional(),reason:z.string(),updatedAt:z.number().nullable(),probeAt:z.number().nullable(),failedProbeAt:z.number().int().nonnegative().optional()});
export const hostContract = defineRpcContract({
  automation: {input:automationInputSchema,output:automationReplySchema},
  // `timing` is optional: older host workers omit it and older servers strip it.
  readState: { input: z.null(), output: z.object({ state: z.enum(['connected','disconnected','unknown']),evidence:evidenceSchema.optional(),timing:z.object({executionMs:z.number().nonnegative().finite()}).optional() }) },
});
export const modeSchema = z.enum(['observe','enforce']);
export const stopReasonSchema=z.enum(['manual_block','host_rpc_failed','host_catalog_unavailable','no_route','no_core','probe_failed','probe_stale','healing','invalid_evidence','file_stale_or_schema','probe_unverified','epoch_changed','sleep_gap','starting']);
export type StopReason=z.infer<typeof stopReasonSchema>;
export const stopObservationSchema=z.object({threadId:z.string().max(160),hostId:z.string().max(160),at:z.number().int().nonnegative(),reason:stopReasonSchema});
export const configurationSchema = z.object({
  mode: modeSchema,
  manualBlock: z.boolean().default(false),
  manualBlockHostIds: z.array(z.string().min(1).max(160)).max(256).default([]),
  hostIds: z.array(z.string().min(1)).max(256),
  directHostIds: z.array(z.string().min(1)).max(256).default([]),
  suspendNativePluginsGlobally: z.boolean(),
  coordinateAutomations:z.boolean().default(false),
  automationControllerPath:z.string().max(1024).nullable().default(null),
  automationHostId:z.string().min(1).max(160).nullable().default(null),
}).strip();
export const statusSchema = z.object({
  mode: modeSchema,
  manualBlock: z.boolean(),
  manualBlockHostIds: z.array(z.string()).default([]),
  serverHostId:z.string().nullable(),
  hostIds: z.array(z.string()),
  directHostIds: z.array(z.string()).default([]),
  suspendNativePluginsGlobally: z.boolean(),
  coordinateAutomations:z.boolean().default(false),
  automationControllerPath:z.string().max(1024).nullable().default(null),
  automationHostId:z.string().min(1).max(160).nullable().default(null),
  hosts: z.array(z.object({
    id:z.string(), name:z.string(), selected:z.boolean(), available:z.boolean(), networkMode:z.enum(['direct','vpn-required']).optional(),
    vpn:z.enum(['connected','disconnected','unknown']).nullable(),evidence:evidenceSchema.nullable().optional(),rpc:rpcDiagnosticSchema.nullable().optional(),
    // Selected machines only; absent in older Guard status.
    lastEvidenceAt:z.number().nullable().optional(),unobservedSince:z.number().nullable().optional(),
  })),
  protectedProviders: z.array(z.string()),
  ownedDisabledPlugins: z.array(z.string()),
  ambiguousPluginChanges: z.array(z.string()),
  stoppedThreadIds: z.array(z.string()),
  stopHistory:z.array(stopObservationSchema).max(100).optional(),
  events:z.array(guardEventSchema).max(100).default([]),
  /** What released or weakened protection, and who asked for it. */
  changes:z.array(changeSchema).max(100).default([]),
  limitations: z.array(z.string()),
  automations:z.object({status:automationStatusSchema.nullable(),error:z.string().nullable(),held:z.boolean(),needsReconcile:z.boolean(),busy:z.boolean().default(false),lastAttemptAt:z.number().nullable().default(null),lastSuccessAt:z.number().nullable().default(null),retryAt:z.number().nullable().default(null)}),
  pool:z.object({linked:z.boolean().nullable(),vpnPolicyVersion:z.literal(2).nullable(),error:z.string().nullable()}),
});
const decisionIdentity={schema:z.literal('bb-vpn-guard/network-decision/3'),hostId:z.string().min(1),checkId:z.uuid()};
export const admissionAllowed=z.enum(['outside_scope','observe','connected','direct']);
export const admissionHardDenial=z.enum(['manual_block','vpn_unavailable','restore_required','pool_policy_denied','no_route','no_core','probe_failed']);
export const admissionTemporaryDenial=z.enum([
  'pool_policy_unavailable','host_unavailable','host_rpc_failed','timeout','cancelled',
  'invalid_evidence','file_stale_or_schema','probe_unverified','probe_stale',
  'healing','epoch_changed','sleep_gap','starting',
]);
const timingMs=z.number().nonnegative().finite().nullable();
/** Monotonic durations of one admission. Null means the stage did not run or the host did not report it. */
export const admissionTimingsSchema=z.strictObject({
  totalMs:z.number().nonnegative().finite(),poolPolicyMs:timingMs,hostsListMs:timingMs,
  readStateRpcMs:timingMs,readStateHostMs:timingMs,hostsListJoined:z.boolean(),readStateJoined:z.boolean(),
  // Set only when the budget or caller ended the check while a stage was still waiting.
  stageAtTimeout:z.enum(['pool_policy','hosts_list','read_state']).nullable().optional(),stageElapsedMs:timingMs.optional(),
});
// `hostConfirmed` is present only when this check's own catalog read found the host connected.
const decisionIdentityV4={schema:z.literal('bb-vpn-guard/network-decision/4'),hostId:z.string().min(1),checkId:z.uuid(),
  hostConfirmed:z.literal(true).optional(),timings:admissionTimingsSchema.optional()};
const decisionOutputV4=z.union([
  z.strictObject({...decisionIdentityV4,allowed:z.literal(true),temporary:z.literal(false),reason:admissionAllowed}),
  z.strictObject({...decisionIdentityV4,allowed:z.literal(false),temporary:z.literal(false),reason:admissionHardDenial}),
  z.strictObject({...decisionIdentityV4,allowed:z.literal(false),temporary:z.literal(true),reason:admissionTemporaryDenial}),
]);
const decisionIdentityV5={schema:z.literal('bb-vpn-guard/network-decision/5'),hostId:z.string().min(1)};
/** The check ran out of time, its catalog read failed, or the machine is not connected. */
export const directUnconfirmed=z.enum(['timeout','check_failed','host_unavailable']);
/** `elapsedMs` is Guard's own time, so its caller can tell it from the time spent on the way. */
const decisionIdentityV6={schema:z.literal('bb-vpn-guard/network-decision/6'),hostId:z.string().min(1),elapsedMs:z.number().nonnegative().finite()};
const providerSchema=z.enum(['codex','claude','cursor','devin','opencode-go','neuraldeep','agy','grok']);
export const rpcContract = defineRpcContract({
  setAutomationHost:{input:z.object({hostId:z.string().min(1).max(160).nullable()}).strict(),output:statusSchema},
  automationIdentity:{input:z.null(),output:z.object({instanceId:z.string()})},
  setAutomationCoordination:{input:z.object({enabled:z.boolean(),executable:z.string().nullable()}),output:statusSchema},
  automationAction:{input:z.object({action:z.enum(["pause","resume"])}),output:statusSchema},
  networkDecision: {input:z.object({hostId:z.string().min(1),provider:providerSchema}).strict(),output:z.object({schema:z.literal('bb-vpn-guard/network-decision/1'),allowed:z.boolean(),reason:z.enum(['manual_block','vpn_unavailable','outside_scope','observe','connected','restore_required'])}).strict()},
  setDirectHosts: {input:z.object({hostIds:z.array(z.string().min(1)).max(256)}).strict(),output:statusSchema},
  networkDecisionV2: {input:z.object({hostId:z.string().min(1),provider:providerSchema}).strict(),output:z.object({schema:z.literal('bb-vpn-guard/network-decision/2'),hostId:z.string().min(1),allowed:z.boolean(),reason:z.enum(['manual_block','vpn_unavailable','outside_scope','observe','connected','restore_required','direct'])}).strict()},
  // The V2 decision for a caller that can tell an unanswered check from a refusal. Only a
  // direct machine can get `temporary:true`; every other answer is the same as in V2.
  networkDecisionV5: {input:z.object({hostId:z.string().min(1),provider:providerSchema}).strict(),output:z.union([
    z.strictObject({...decisionIdentityV5,allowed:z.literal(true),temporary:z.literal(false),reason:admissionAllowed}),
    z.strictObject({...decisionIdentityV5,allowed:z.literal(false),temporary:z.literal(false),reason:z.enum(['manual_block','vpn_unavailable','restore_required'])}),
    z.strictObject({...decisionIdentityV5,allowed:z.literal(false),temporary:z.literal(true),reason:directUnconfirmed}),
  ])},
  // The V5 decision for Account Pooler, which reads the machine itself after every answer. For a
  // direct machine `direct` is therefore Guard's policy alone; that later read must confirm it.
  networkDecisionV6: {input:z.object({hostId:z.string().min(1),provider:providerSchema}).strict(),output:z.union([
    z.strictObject({...decisionIdentityV6,allowed:z.literal(true),temporary:z.literal(false),reason:admissionAllowed}),
    z.strictObject({...decisionIdentityV6,allowed:z.literal(false),temporary:z.literal(false),reason:z.enum(['manual_block','vpn_unavailable','restore_required'])}),
    z.strictObject({...decisionIdentityV6,allowed:z.literal(false),temporary:z.literal(true),reason:directUnconfirmed}),
  ])},
  networkDecisionV3:{
    input:z.strictObject({hostId:z.string().min(1),provider:providerSchema,checkId:z.uuid()}),
    output:z.union([
      z.strictObject({...decisionIdentity,allowed:z.literal(true),temporary:z.literal(false),reason:admissionAllowed}),
      z.strictObject({...decisionIdentity,allowed:z.literal(false),temporary:z.literal(false),reason:admissionHardDenial}),
      z.strictObject({...decisionIdentity,allowed:z.literal(false),temporary:z.literal(true),reason:admissionTemporaryDenial}),
    ]),
  },
  networkDecisionV4:{
    input:z.strictObject({hostId:z.string().min(1),provider:providerSchema,checkId:z.uuid()}),
    output:decisionOutputV4,
  },
  networkDecisionV4Poll:{
    input:z.strictObject({hostId:z.string().min(1),provider:z.literal('agy'),checkId:z.uuid(),deadlineAt:z.number().int().positive()}),
    output:decisionOutputV4,
  },
  resumeThread: {input:z.object({threadId:z.string().min(1).max(160),stoppedAt:z.number().int().nonnegative()}).strict(),output:z.object({accepted:z.literal(true)})},
  status: {input:z.null(),output:statusSchema},
  setHostManualBlock: {input:z.object({hostId:z.string().min(1).max(160),blocked:z.boolean()}).strict(),output:statusSchema},
  setManualBlock: {input:z.object({blocked:z.boolean()}),output:statusSchema},
  setMode: {input:z.object({mode:modeSchema}),output:statusSchema},
  setHosts: {input:z.object({hostIds:z.array(z.string().min(1)).max(256)}),output:statusSchema},
  setGlobalSuspension: {input:z.object({enabled:z.boolean(),acknowledgeGlobalImpact:z.boolean()}),output:statusSchema},
  restoreOwned: {input:z.null(),output:statusSchema},
  acknowledgeAmbiguous: {input:z.object({pluginId:z.string(),acknowledgeReviewed:z.boolean()}),output:statusSchema},
});
