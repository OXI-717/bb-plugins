# External client account scope

An operator may narrow an external project-bound credential using
`bb pool client add <name> --project <project-id> --output <new-private-file> --account-scope-json <json>`.
The JSON contains authority metadata, never a credential:

```json
{
  "schema": "bb-account-pool/client-account-scope/1",
  "accountIds": ["11111111-1111-4111-8111-111111111111"],
  "egress": {"id": "dedicated-vpn", "version": 1}
}
```

The strict server schema accepts at most 32 UUIDs, deduplicates and sorts them.
An empty array denies every account. Missing, disabled or ineligible accounts
never widen the scope. Existing project, purpose, schedule, quota, routing,
network and maintenance restrictions still apply. Legacy credentials without a
scope retain their existing behavior.

## Codex quota exceptions

Only the protected management CLI can inspect or change this policy. Use
`bb pool management execute --request-stdin` with a short-lived **manage**
grant. Keep the grant in the private request stream. The examples below
show the inner `argv` arrays. Never supply the client credential.

1. Read `["client","codex-quota","example"]`. Check the returned identity,
   project, purpose, account set and exact egress ID and version against the
   intended assignment. Both account and proxy scopes are supported. An
   empty scope cannot be enabled. Existing assignments start off. No egress
   binding or acceptance is created, reactivated or updated.
2. To enable, use `["client","codex-quota","example","--change-json",change]`
   where `change` is the JSON string encoding
   `{ "expected": snapshot, "enabled": true }`. Use the complete reviewed
   response as `snapshot`, including its revision. Verify the response and
   read back. On mismatch, inspect a fresh snapshot before deciding again.
3. To withdraw only the exception, repeat with the current snapshot and
   `enabled: false`. The client keeps its key and existing access. To revoke
   the credential itself, use `["client","revoke","example"]`. Rotation,
   grace credentials and reissuing the same name do not carry the exception.

The server stores the decision separately for each credential issuance and
checks it again at dispatch, including after waits and on retries. Requests
already sent cannot be recalled. No request field, client name, project,
purpose or egress assignment grants an exception. Other sessions sharing
the account still use the standard limits. An enabled Codex client can
consume the remaining real quota beyond internal switch thresholds,
reserves, weekly rules and progressive caps. Consumption is still shared.
Provider refusals, holds, authorization, project and model rules, schedules,
purpose restrictions and network checks still apply. An explicit usage
denial stays authoritative for up to five minutes from observation or until
replaced. Actual window exhaustion and holds have independent lifetimes.

## Scope enforcement

Only operator issuance supplies this authority. Request bodies, headers, model
names, client names and affinity cannot grant it. The namespace includes the
server-owned client identity, project, purpose and scope. Scoped clients never
write the legacy persisted active-account cursor. Scope changes require revoke
and new issuance. Rotation and grace credentials preserve scope. Malformed
stored scope is a load failure, never an unscoped credential.

Model calls and enumeration use the same selection and final dispatch fence.
Token revocation is checked synchronously inside the account metadata snapshot
immediately before transport starts. Already dispatched work may finish.
Cursor's local exchange returns only the same pool credential. Native executor
endpoints reject scoped credentials because their account and lease authority
differs. Budget services expose only scoped accounts and report route readiness
as false: these read-only services do not prove VPN egress.

Each scoped request requires an actual assigned route matching the exact
profile ID and immutable version, with `closed` failure and an available
transport. The existing `ssh-connect` branch requires `proxy-enforced` assurance.
An ordinary `http-connect` profile is denied. The HTTP branch additionally
requires a server-owned account/host/profile-fingerprint-bound acceptance and
a separate code-owned live VPN enforcement source. Assignment is checked before
credential refresh or dispatch. Assigned-route errors return without fallback or replay. A transient failure
on the proxy CONNECT exchange may open one fresh tunnel on the same assigned
profile after renewed admission, before the origin POST can have been sent. The existing registry supports Claude and Codex accounts; this
change does not expand its provider inventory.

## Account scope with an existing HTTP proxy

For an account allowlist using an ordinary assigned HTTP CONNECT proxy, issue a
separate explicit authority with the same CLI flag:

```json
{
  "schema": "bb-account-pool/client-proxy-scope/1",
  "accountIds": ["11111111-1111-4111-8111-111111111111"],
  "egress": {"id": "example-proxy", "version": 1}
}
```

This credential requires an assigned `http-connect` route with the exact immutable
profile ID/version, `closed` failure and available transport. It retains the same
server-side account intersection, final admission/revocation checks, scoped
namespace and restart/rotation rules. An empty, deleted or ineligible account set
refuses dispatch even when other project accounts are eligible. An unavailable
proxy refuses without direct transport or other-account fallback. The same
pre-POST CONNECT retry rule applies. Models and
budget inventory remain scoped. Clients cannot choose this authority themselves.

This is proxy enforcement, not independent VPN acceptance. It does not call the
managed VPN observer and grants no VPN guarantee. The original
`client-account-scope/1` contract and its HTTP acceptance requirement are unchanged;
missing egress or acceptance never converts it into proxy scope. Switching modes
requires revoke and new issuance. Replace an earlier unscoped credential and
revoke it before handing the new credential to a client.

## Managed HTTP CONNECT acceptance

`management.call` with a short-lived **manage** grant exposes `egress.scopeAccept`
and `egress.scopeRevoke`. Direct client/plugin RPC calls and read grants cannot
write this authority. Accept records are separate from immutable profiles;
neither `configureProxy`, readiness nor client request fields create them.
Acceptance requires account ID, pool host ID, exact profile ID/version and SHA256
of the schema-parsed profile (including endpoint and immutable secret reference),
receipt/config digests, auth generation, expected IPv4 exits and checked/expiry
times. Maximum declaration lifetime is fifteen minutes. Accept returns its
server-generated ID and whether the independent source currently permits it.
Revoke uses the same binding/fingerprint and expected acceptance ID. A stale
revoke cannot revoke a replacement record. Restart preserves declarations and
revocation; malformed persisted records fail closed.

A declaration and its timestamps do **not** prove VPN. Production uses an external
host-side adapter for on-demand managed CONNECT. Its fixed root-owned helper must
be installed and independently accepted for the exact runtime. Missing helper, permission, timeout or unknown runtime keeps HTTP scope denied. The adapter
prepares observations asynchronously before secret access/transport and supplies
them to the synchronous final fence; it is not an RPC/config setting; it must supply
independently accepted fail-closed VPN enforcement for the same account, pool
host, profile fingerprint, receipt, gateway config and auth generation. It must
confirm remote DNS, IPv6 deny, tunnel-loss closure, no direct fallback and the
actual accepted IPv4 exit. Its observation must be current (maximum thirty
seconds) and unexpired. Unknown, invalid, absent, mismatched or throwing sources
deny. A recent receipt file or global Guard readiness cannot implement this
capability. The adapter supplies readback, preflight and isolated process checks.
Compatibility depends on verification for the exact managed host runtime. No network path is activated.

HTTP acceptance is checked before provider-secret access, at the final metadata
snapshot and immediately before assigned transport starts (including refresh,
after asynchronous host validation). Loss/expiry/revocation fails without
fallback/replay. The proxy dispatcher and legacy routes are retained. Already
sent requests may finish. Future acceptance must verify the actual VPN loss
case while the proxy remains reachable, not just stop/restart of the proxy.

## Before issuing a pilot credential

Tests and profile metadata do not establish that an exit is a VPN. Independently
accept a dedicated VPN egress: verify the actual exit, DNS and IPv4/IPv6 behavior,
kill switch and loss-of-tunnel failure, including credential refresh, model
enumeration and model dispatch. `direct`, `observe` and `outside_scope` guard
results are not VPN evidence. Do not repurpose the operator's personal network.

Check the selected account and project server-side, with exactly one account in
the pilot scope and no personal fallback. Review and accept final code and
public checks before installation. Only then authorize issuance into a new
private server file and a separately authorized minimal client smoke test.
Installation, network configuration, live key issuance and live inference are
outside this code preparation change. No Team Access UI or new resource/session
budget system is included.
