import {describeTransportError} from './transport-diagnostics.js';

/** Why an assigned egress was refused. Fixed words only: they may be logged. */
export type EgressReason=
  // Registry and route
  'profile_missing'|'host_mismatch'|'binding_changed'|'route_invalid'|'transport_missing'|'target_rejected'|'registry_unavailable'|
  // Proxy credentials
  'secret_storage_missing'|'secret_unreadable'|'secret_mismatch'|'proxy_agent_failed'|
  // Transport
  'proxy_connect_failed'|'upstream_request_failed'|'retry_exhausted'|'canceled'|
  // Admission and replay
  'scope_denied'|'account_changed'|'credential_busy'|'credential_failed'|'quota_route_mismatch'|
  'reserve_denied'|'reserve_unavailable'|'health_blocked'|'deadline_expired'|'unspecified';
export type EgressPhase='configure'|'acquire'|'proxy_secret'|'proxy_agent'|'dispatch'|'egress_connect'|'egress_headers'|
  'admission'|'credential'|'quota'|'replay'|'login'|'native';
export interface EgressDiagnostic {
  reason:EgressReason;phase?:EgressPhase;elapsedMs?:number;
  /** From the fixed transport vocabulary; never a message or an arbitrary code. */
  errorCode?:string;errorCategory?:string;
}
/** `requestId` matches the request journal; a login or a quota refresh has none. */
export type EgressEvent=EgressDiagnostic&{provider:string;operation:'model'|'catalog'|'usage'|'login';requestId?:string;requestMs?:number};

export function egressDiagnostic(reason:EgressReason,detail:{phase?:EgressPhase;elapsedMs?:number;cause?:unknown}):Readonly<EgressDiagnostic> {
  const {phase,elapsedMs}=detail;
  const failure='cause' in detail?describeTransportError(detail.cause):undefined;
  return Object.freeze({reason,...(phase?{phase}:{}),
    ...(elapsedMs!==undefined&&Number.isFinite(elapsedMs)?{elapsedMs:Math.max(0,Math.round(elapsedMs))}:{}),
    ...(failure?{errorCode:failure.code,errorCategory:failure.category}:{})});
}
