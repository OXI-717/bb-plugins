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

## Pool thresholds and team keys

Pooler's internal thresholds protect the work of this BB: the switch thresholds, the
reserve, the weekly rule and the progressive cap. They do not stop a **team key**. A team
key is an external key with a project and at least one account in its scope, and without
the purpose `autopilot`. It keeps working on Codex and Claude accounts until the provider
refuses, and needs no setup. Keys issued before this rule follow it too.

| Credential | Internal thresholds |
| --- | --- |
| Team key, no saved decision | do not apply |
| Team key, an operator saved `enabled: false` | apply |
| BB thread, machine or project token | apply |
| External key without an account scope | apply |
| `autopilot` key | apply, unless an operator granted the exception. It covers Codex only |

Everything else still stops a team key: a spent provider window (100 %), a provider
refusal or hold, a switched-off account, its schedule, project and model rules, the
assigned exit, network checks and the [limits of the key itself](#limits-of-one-client-key).
Consumption is shared: a team key can use up what the thresholds keep free for BB. To
leave a part of the account untouched, give the key `minAccountRemaining5hPercent` or
`minAccountRemainingWeeklyPercent`.

Other providers are not covered. A scoped key needs an account with an assigned exit,
and only Codex and Claude accounts can have one.

**See what holds.** `bb pool client codex-quota <name>` answers for one key. The command
keeps its old name and covers Claude too. `enabled: true` means that the thresholds do
not apply. `source` is `default` or `operator`, for a saved decision. `summary` says in
Russian and in English whether the thresholds apply and whether the key has a remaining
limit of its own. When a threshold is reached, the account card in the settings says how
many team keys keep working, how many stop earlier at their own limit and how many are
stopped by the threshold.

**Change it.** The arrays below list the arguments after `bb pool`. Keep the client
credential out of the request.

1. Read `["client","codex-quota","example"]`. Check the identity, project, purpose,
   account set and exact egress ID and version. Both account and proxy scopes are
   supported. A key with an empty scope has no such policy.
2. Write `["client","codex-quota","example","--change-json",change]`, where `change` is
   the JSON string encoding `{ "expected": snapshot, "enabled": false }`. This puts the
   thresholds back in force for the key; `true` lifts them. Use the complete answer as
   `snapshot`, including its revision. On a mismatch look at a fresh snapshot before
   deciding again.
3. Read back. The key keeps its token and access. To stop it, use
   `["client","revoke","example"]`.

**How long a decision lasts.** A saved `enabled: false` belongs to the name of the key. It
survives a restart, a change of accounts, a rotation, and also a revocation followed by a
new key with the same name, so it never turns into a permission unnoticed. Only an
operator lifts it, with `enabled: true`. After a revocation a small file with this
decision stays on the server. It contains no token. A saved `enabled: true` ends with a
change of accounts, a rotation or a new issuance. After that a team key follows the
default, and an `autopilot` key is under the thresholds again.

The decision is checked again at dispatch, including after waits and on retries. Requests
already sent cannot be recalled. No request field, client name, project or egress
assignment changes it. An explicit usage denial stays authoritative for up to five
minutes from observation or until replaced. Actual window exhaustion and holds have
independent lifetimes. Plugin versions up to 0.4.163 do not know the default: after a
downgrade the thresholds apply to every key without a saved `enabled: true`, and a
revocation there deletes a saved refusal.

## Changing the accounts behind an issued key

An operator can point a scoped key at other accounts, at another egress profile, or at
both. The client keeps its token, project, purpose and limits, so nothing has to be
handed over again.

1. Bind every account to the egress profile first.
2. Read `["client","scope","example"]`. The answer is
   `{ hostId, projectId, purpose, accountScope, revision }`. It never contains the token.
3. Write `["client","scope","example","--change-json",change]`, where `change` is the
   JSON string encoding `{ "expected": snapshot, "accountScope": next }`. `next` is a
   complete scope like the examples in this document.
4. Read back. If the server reports that the scope changed, look at a fresh snapshot
   before deciding again. A restart of the pool also makes an older snapshot invalid.

The change is refused, and nothing is written, if an account does not exist, the exact
profile version is not registered or does not fit the scope mode, or an account is bound
to another exit. An empty list is refused too: revoke the key to stop it. The scope mode
itself cannot change, and a key issued without a scope cannot receive one.

The next request with the same token uses the new accounts for model calls, the model
list and `/v1/subscription`. A request that was admitted under the old accounts and has
not left yet gets `403 POOL_ACCOUNT_POLICY`. A request already sent may finish. A saved
refusal to lift the [pool thresholds](#pool-thresholds-and-team-keys) stays with the key.
A granted exception ends with the change: a team key follows the default again, and an
`autopilot` key needs a new grant. In `client-account-scope` mode an HTTP CONNECT exit
still needs its own acceptance for each account.

## Limits of one client key

Limits protect the owner's work on a shared account from one issued client. They apply
only to that client's model requests. Its model list, `/v1/subscription`, token counting
and control calls stay available. BB threads and other clients are not affected. Any
external client can have limits, with or without an account scope.

| Limit | Range | Meaning |
| --- | --- | --- |
| `maxConcurrentRequests` | 1–16 | Requests running at the same time |
| `maxRequestsPer5h` | 1–100000 | Requests sent in the last five hours |
| `maxRequestsPer24h` | 1–1000000 | Requests sent in the last 24 hours |
| `minAccountRemaining5hPercent` | 1–99 | Share of the account's five-hour quota that must stay unused |
| `minAccountRemainingWeeklyPercent` | 1–99 | Share of the account's weekly quota that must stay unused |

1. Read `["client","limits","example"]`. The answer is
   `{ hostId, projectId, purpose, limits, usage, revision }`. `usage` describes this
   client alone: `activeRequests`, `requestsLast5h` and `requestsLast24h`.
2. Write `["client","limits","example","--change-json",change]`, where `change` encodes
   `{ "expected": snapshot, "limits": { "maxConcurrentRequests": 2, "minAccountRemaining5hPercent": 30 } }`.
   A limit left out keeps its value, and `null` removes it.
3. Read back. New requests follow the new limits at once.

A new key has no limits. Set them before handing the token over.

| Answer | Code |
| --- | --- |
| `429 Client concurrency limit reached.` | `POOL_CLIENT_CONCURRENCY_LIMIT` |
| `429 Client request limit reached.` with `Retry-After` | `POOL_CLIENT_REQUEST_LIMIT` |
| `429 Client account quota reserve reached.` | `POOL_CLIENT_QUOTA_RESERVE` |
| `403 Client limits could not be checked.` | `POOL_CLIENT_POLICY_UNREADABLE` |

The answers name no account, owner, quota share or reset time. Each refusal also writes
one line to the server log, for example
`Account Pooler client limit {"hostId":"external_example","provider":"codex","reason":"window_5h"}`.
The reasons are `concurrency`, `window_5h`, `window_24h`, `account_reserve_5h`,
`account_reserve_weekly`, `account_quota_unavailable` and `policy_unreadable`.

**Counting.** A request counts from the moment it is sent to a provider, whatever the
answer is. While it waits for an account it already holds its place. Retries of the same
request inside the pool count once, and a request refused earlier does not count. The
counts survive a restart. A request occupies its concurrent slot until the whole answer
has been delivered or the client has disconnected.

**Reserve.** An account serves the client only while a quota reading that is at most ten
minutes old shows at least the given share left. Readings come from the regular quota
checks and from the answers to anybody's requests through that account. An account
without a current reading counts as unavailable to this client. This happens:

- after a window has reset, until the next quota check or answer, normally within minutes;
- for API-key accounts, for a plan that has no such window, and for providers that do not
  report it. Claude and Codex subscriptions normally have both windows, as do Z.ai, Kimi,
  OpenCode Go and connected OpenDesign accounts (Go reports both; other plans report the
  weekly window). NeuralDeep reports only the weekly one, the other providers neither.

The weekly reserve also covers the separate weekly window of the requested Claude model
family. If the scope has several accounts, the client moves to one that has enough left,
and its conversation moves with it. A session with an assigned egress moves only to an
account behind the same exit. The check is repeated right before a request leaves.
Requests already running may finish and can take the account slightly below the reserve,
so combine it with `maxConcurrentRequests`. It also holds for team keys, which the pool's
own thresholds do not stop.

**Failure and removal.** Limits are kept in a private file next to the token. If that file
is damaged, only this client is refused, until the operator writes all five limits again
with `null` for the ones not needed. Revoking the key deletes its limits and counts.
Rotation keeps them. An older plugin version ignores the file, so a downgrade suspends
the limits.

Native executor endpoints refuse a key with limits, because their sessions do not pass
through the pool. Do not set limits while a native task of this client is running.

## Scope enforcement

Only operator issuance supplies this authority. Request bodies, headers, model
names, client names and affinity cannot grant it. The namespace includes the
server-owned client identity, project, purpose and scope. Scoped clients never
write the legacy persisted active-account cursor. Only an operator can
[change the scope](#changing-the-accounts-behind-an-issued-key) of an issued key.
Rotation and grace credentials preserve scope. Malformed stored scope is a load
failure, never an unscoped credential.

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

`egress.scopeAccept` and `egress.scopeRevoke` require explicit BB client
attribution. Accept records are separate from immutable profiles;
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
outside this code preparation change. No Team Access UI is included.
