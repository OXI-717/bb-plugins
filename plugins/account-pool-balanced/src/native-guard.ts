import {z} from 'zod';
import {GuardRequiredError} from './network-errors.js';

const allowReasons=z.enum(['outside_scope','observe','connected','direct']);
const hardReasons=z.enum(['manual_block','vpn_unavailable','restore_required','pool_policy_denied','no_route','no_core','probe_failed']);
const temporaryReasons=z.enum([
  'pool_policy_unavailable','host_unavailable','host_rpc_failed','timeout','cancelled',
  'invalid_evidence','file_stale_or_schema','probe_unverified','probe_stale',
  'healing','epoch_changed','sleep_gap','starting',
]);
const identity={schema:z.literal('bb-vpn-guard/network-decision/3'),hostId:z.string().min(1),checkId:z.uuid()};
export const nativeGuardDecisionSchema=z.union([
  z.strictObject({...identity,allowed:z.literal(true),temporary:z.literal(false),reason:allowReasons}),
  z.strictObject({...identity,allowed:z.literal(false),temporary:z.literal(false),reason:hardReasons}),
  z.strictObject({...identity,allowed:z.literal(false),temporary:z.literal(true),reason:temporaryReasons}),
]);
export type NativeGuardDenial={
  checkId:string;
  reason:z.infer<typeof hardReasons>|z.infer<typeof temporaryReasons>|'invalid_decision'|'rpc_failed';
};

export function acceptNativeGuardDecision(value:unknown,hostId:string,checkId:string) {
  const result=nativeGuardDecisionSchema.safeParse(value);
  if(!result.success||result.data.hostId!==hostId||result.data.checkId!==checkId)
    throw new GuardRequiredError('agy',true,'invalid_decision',{checkId,reason:'invalid_decision'});
  const decision=result.data;
  if(!decision.allowed)
    throw new GuardRequiredError('agy',decision.temporary,decision.temporary
      ? decision.reason==='timeout'?'timeout':'rpc_failed' : undefined,{checkId,reason:decision.reason});
  return {schema:'bb-vpn-guard/network-decision/2' as const,hostId,allowed:true,reason:decision.reason};
}
