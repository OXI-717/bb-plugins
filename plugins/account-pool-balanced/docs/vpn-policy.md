# VPN-only providers and recovery

The **Only VPN** switch applies to every account of the selected provider. Claude, Codex, Cursor and Devin default to VPN-only. For every other provider it is off until the operator turns it on. While it is off for Kimi and Z.ai, neither the VPN state nor Guard is asked about them. Use-until-exhaustion never bypasses the network gate.

Before each outbound request the pool checks a local status file on the **pool server**. Model requests, token refresh, browser/device login, quota polling, account profiles, reset-credit details and standalone Devin cloud requests use the same gate. Missing, stale, corrupt, untrusted or disconnected status produces a local refusal with `x-bb-pool-error: VPN_REQUIRED` on model routes. No provider request is attempted and the account is not marked invalid. Cached account information remains visible. Manual quota refresh reports the refusal, including the BB usage panel's Account Pooler source.

The response depends on the entry point and protocol:

- **BB-hosted Pooler:** ordinary model responses use HTTP `503` with `Retry-After: 10`. Cursor streaming retains the Connect HTTP `200` envelope and carries the local `503` in `x-bb-pool-http-status`.
- **Standalone HTTP server:** its initial VPN admission check returns HTTP `403` without `Retry-After`. If admission succeeds but a later check in the shared model hub refuses the request, the hub uses the response format described above. Standalone Devin cloud routes return HTTP `403` for VPN refusals.

These are local network-policy refusals, not provider authentication failures. See [Pool errors and recovery](../../../docs/pool-errors.md) for the reason codes and retry behavior.

## Status writer

Default path: `~/.local/state/vpnks/vpn-state.json` in the server user's home. Configure another absolute path with `bb pool config set vpnStatusFile /path/to/vpn-state.json`; `default` restores the default. The operator-controlled writer must confirm the outbound VPN route and live tunnel. The pool performs no external VPN probes.

The file must be a root-owned regular file, not a symlink, at most 4096 bytes, without group/world write permissions. Write it atomically every 10 seconds:

```json
{
  "schema": "oxi-vpnks/vpn-state/2",
  "updated_unix": 1800000000,
  "state": "connected",
  "reason": "ok",
  "coverage": "ipv4",
  "guard_version": "2.0.0",
  "tunnel": {"iface": "utun244", "core_pid": 123},
  "epoch_hash": "example-epoch",
  "traffic_probe_epoch_hash": "example-epoch",
  "traffic_probe_ok": true,
  "traffic_probe_unix": 1800000000,
  "last_probe_attempt": {"ts": 1800000000, "ok": true},
  "traffic_probe_max_age": 390,
  "file_ttl": 90
}
```

Only `connected` with a timestamp between now and 90 seconds ago and a coherent successful probe no older than 390 seconds allows protected traffic. Verification is mandatory and the older evidence format is rejected. Future timestamps also deny traffic. Use `disconnected` otherwise. Extra writer metadata is permitted. Reads, including cleanup, have a one-second deadline; overlapping reads of the same file share one operation, and a stalled operation returns `unknown` without spawning more reads. A server without a configured writer will correctly refuse protected providers, including after suspend.

## Configuration

The choice for Kimi, Z.ai, OpenCode Go and Grok is stored apart from the other settings, because Pooler 0.4.169 and older refuse a configuration that names them. After a return to such a version they work without this requirement, and it applies again after the next update.

```sh
bb pool config set vpnOnlyProviders codex,claude,cursor,devin
bb pool status --json
```

The `vpn.state` and `vpn.blockedProviders` fields report the current local decision. A provider's switch in settings changes the same configuration. An explicit deployment opt-out is available with `bb pool config set vpnOnlyProviders none`. Standalone configurations accept the same `vpnOnlyProviders` and `vpnStatusFile` fields.

This gate protects **the pool's traffic**. BB's built-in Codex/Claude usage sources and agents bypassing the pool are separate network clients. Their requests require their own admission checks or an enforced host firewall/VPN policy. A pool switch does not intercept another plugin's fetch or an agent's direct network activity. A heartbeat is not a packet-level firewall; keep the host VPN kill switch enabled to cover state-change races and already-running connections.

## Recovery

Network failures and OAuth HTTP 403 use bounded retry backoff rather than permanent credential rejection. HTML HTTP 403 edge-block pages pause an account for one minute and permit a later attempt. The periodic five-minute quota refresh can recheck legacy saved OAuth-403/HTML edge errors; a successful provider quota response clears them. Manual refresh can also recover them without toggling the account.

OAuth HTTP 400/401 remains an authentication error. Quota exhaustion remains a provider limit. No automatic reset credits are consumed, and client requests are never resent after an uncertain successful outcome.

## Upgrade and policy compatibility

Upgrade Pooler 0.4.21 and Guard 0.1.6 together when linked. A mixed-version pair can locally refuse protected traffic during the update. Stored settings are sanitized without resetting provider choices, machine scope, accounts or automation bindings. The retired verification switch is not a writable API/CLI setting; `config.get` exposes immutable `vpnPolicyVersion: 2` for the Guard handshake. There is no cached legacy allow or ordinary-transport fallback for VPN-only providers.

When Follow VPN Guard is enabled, only Kimi and Z.ai bypass Guard admission, and only while **Only VPN** is off for them. All other providers ask Guard before provider calls, including maintenance. Guard has no name for Kimi and Z.ai; with the switch on Pooler asks it about the machine with the name of OpenCode Go, so an allowed direct machine needs no VPN for them either. Go therefore requires Guard with Go network-decision support; an older Guard refuses locally. The linked protected transport uses IPv4, matching the proof coverage. VPN-only provider settings still govern independent VPN checks; a connected VPN does not itself mean the manual Guard block is off.

A timed-out state-file result is discarded before the next read. At most 16 underlying file operations may remain outstanding; timeouts never free an underlying operation's capacity until that operation settles. This prevents unbounded resource growth while allowing a later healthy read after an isolated stall.


A Guard permission read that times out after four seconds is retried once with
fresh server-host binding and a new abort signal, before any provider request.
The total permission-read budget is eight seconds. A Guard answer that its own
check of a direct machine ran out of time or failed is retried in the same way.
An explicit denial, invalid decision or RPC failure is never retried. A second timeout still denies traffic;
no previous permission is cached and no provider operation is replayed.

The first check resolves the primary host before asking Guard. Subsequent checks
may use the last observed host ID to address the RPC, but every decision must
still match a fresh primary-host read after Guard replies. A missing or changed
host denies traffic; the host hint cannot authorize a request.
Across providers, lookups queued in the same event-loop turn can share a
single `system.config` read. The batch closes before the SDK call: a Guard
reply arriving later must use a new read. Elapsed time is checked against
the monotonic clock before acting on an allow, even if a timeout callback
was delayed.


## Guard refusal diagnostics and rehearsal

Pooler logs every failed permission attempt and recovery on the second attempt
with `Account Pooler Guard permission`. Fields contain a check ID shared by
both attempts, provider, validated server host ID, current stage, per-stage
milliseconds, outcome and deadline overrun. The overrun is a timing symptom,
not proof of an event-loop stall. Normal first-attempt successes are not logged.
Raw RPC errors, prompts, headers and credentials are never included. Use
`bb plugin logs account-pool-balanced` to read these persistent BB logs;
retention follows the server log rotation, independently of request observations.

`bb pool guard-probe --provider cursor --json` reads the real Guard through the
same server-host binding and retry path, without an upstream model request.
To inject a delay into this probe only:

```sh
bb pool guard-probe --provider cursor --delay-stage guard-rpc --delay-ms 4100 --json
bb pool guard-probe --provider cursor --delay-stage guard-rpc --delay-ms 4100 --delay-attempts all --json
```

Stages are `server-host`, `guard-rpc` and `server-host-recheck`. Delay is bounded
to 4500 ms and aborts with that attempt. The default delays only the first read;
`all` delays both reads and should refuse with a timeout. A healthy second read
may still refuse if real Guard policy denies it. These probe results include
all attempts in their own response; injected delays are never installed in the
live Guard policy or used by other clients. This rehearses admission, not model
availability. An aborted host lookup cannot proceed to a later SDK call even if
its underlying operation returns late.

## An unanswered Guard read and running responses (0.4.89)

A Guard read that gets no answer (a timeout after both attempts, or a failed call) is not a refusal: nothing indicates that the network changed. From 0.4.89 it is handled by what it protects:

- **New requests** are refused locally from the first unanswered read, exactly as before. Nothing is sent.
- **Responses that were already admitted** by a successful read keep running for at most 30 seconds while the Guard stays unreadable. The repeat read after response headers and the periodic one-second check both follow this rule. If the Guard is still unreadable after 30 seconds they are cancelled with `VPN_GUARD_UNAVAILABLE`; one successful read restarts the allowance.
- **The pool's own requirement is never suspended by Guard silence.** The allowance applies only when the last answered read allowed the provider. If that answer was not `direct`, the local VPN evidence required for the provider is read again on every check during the silence; missing, stale or unverified evidence cancels running responses at once with `VPN_REQUIRED`.
- **An explicit refusal** (manual block, VPN unavailable, restore required) and an invalid decision cancel running responses at the next check, with no allowance, and discard the remembered answer: a later unanswered read is then not tolerated.

Before this change one slow control call on a busy server cancelled healthy responses. The allowance narrows the fail-closed guarantee for running responses by at most 30 seconds of Guard silence; it never applies to a decision the Guard actually returned. A heartbeat remains not a packet-level firewall.

## A direct machine that Guard could not check in time

A machine in direct mode needs no VPN. Guard only confirms that BB still lists it as connected. Earlier every failure of that check came back as `vpn_unavailable`, a refusal, so one stall of the BB server ended all open responses of the provider. With a Guard that offers `networkDecisionV5`, Pooler keeps these cases apart:

| Guard's check of a direct machine | Log: `outcome`, `reason` | Repeated at once | Open responses | New requests |
|---|---|---|---|---|
| ran out of time | `timeout`, `timeout` | once | go on within the allowance | wait for the repeat, then get a temporary `503` |
| its catalog read failed | `rpc_failed`, `check_failed` | once | go on within the allowance | wait for the repeat, then get a temporary `503` |
| the machine is not connected | `rpc_failed`, `host_unavailable` | no | go on within the allowance | get a temporary `503` |
| manual block, native plugin restore pending, machine missing from the catalog | `blocked` and the reason | no | end at once | refused |

A `timeout` without a reason means that Pooler's own four seconds ended before Guard answered.

**The allowance is the same 30 seconds as above.** It starts when the first check ends without a confirmation, and one successful check resets it. It is applied when a check ends, and a check with its repeat takes up to eight seconds, so a response of a single provider can go on for about 48 seconds after the last confirmation. Checks of several providers with open responses run one after another, which can add to that. New requests have no allowance: nothing is sent without a fresh confirmation.

For a machine that requires VPN nothing changes. Guard never marks its refusals as temporary, whatever caused them.

With a Guard that offers `networkDecisionV6`, Guard answers for a direct machine from its policy, and Pooler reads the machine itself after that. Pooler judges every outcome of that read as Guard does, a denied read (`401`, `403`) as a refusal included, so the table stays the same. The tests of both plugins run one list of outcomes, `shared/direct-read-outcomes.ts`. A check is one call shorter, which matters on a busy server.

Either plugin can be updated first. Pooler asks a Guard without V6 for V5 and one without V5 for `networkDecisionV2`, whose refusals are all treated as before. It looks for a missing method again after a minute. An older Pooler keeps using `networkDecisionV2`, whose answers are unchanged. Only the pair of new versions keeps responses open.
