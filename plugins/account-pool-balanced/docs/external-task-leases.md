# External task leases for official Antigravity processes

An external launcher is a client outside BB that runs the official CLI for a
headless task or a usage report. It holds an operator-issued external client
credential, bound to one project and optionally to the automation purpose. It
has no BB thread and no BB host of its own.

Before this contract such a lease had no verifiable process. When the release
was lost, the lease stayed unconfirmed and blocked every task on the account
until an operator attested the stop by hand. This document is the contract
between Pooler and an external launcher that removes that manual step without
trusting what the launcher says about itself.

General admission rules are in [native-agy.md](native-agy.md). Nothing here
changes them for thread launchers or for external clients that do not send a
process claim.

## Wire

`POST <pool>/native/agy` with `x-bb-account-pool-token: <external client credential>`
on every request. The body is JSON of at most 4096 bytes. `X-Request-ID` is optional.

### acquire

```
X-BB-Native-Linux-Task-Process: linux-systemd/<boot-uuid>/<controller-pid>/pid:[<namespace>]/oxi-agy-<32 hex>.service

{"action":"acquire","executorId":"<id>","sessionId":"<fresh uuid per launch>","kind":"task"}
```

Task runs and usage reports both use `kind: "task"` and take one task slot of
the account. The reply is unchanged:

```
{"leaseId":"<uuid>","state":"queued"|"active","ttlMs":30000,"heartbeatMs":5000,"accountId":"<id>","hostId":"<id>"}
```

A queued reply also carries the existing `wait` object.

- Send `X-BB-Native-Linux-Task-Process` on `acquire` only, and send the same value on every retry of
  that `acquire`. On `poll` and `release` it is refused with `403 native-task-process-denied`.
- `acquire` is idempotent per credential and `sessionId`: a retry returns the same
  lease. Another unit, controller, boot, namespace, executor or kind under the same
  `sessionId` is refused with `409 native-session-bound`. Omitting the header on a
  retry is refused the same way.
- One unit belongs to one lease. A unit that another lease already names is
  refused with `403 native-task-process-denied`.
- `x-bb-native-model: <model id>` is optional. It says which model the unit will use, so that
  only the [quota of its group](native-agy.md#two-groups-of-models) counts. Send it with the same value on
  `acquire` and on every `poll`: Pooler does not store it, and after a restart the next `poll` of a waiting
  lease names the group again. Without it both groups count, as before 0.4.183.
- `X-BB-Native-Linux-Task-Process` is accepted from an external client with a project, for a task lease,
  on an executor without a prepared execution binding. Any other caller keeps the
  existing rules for this header.

### poll

`{"action":"poll","leaseId":"<uuid>"}` every `heartbeatMs`. `409 native-stop-unconfirmed`
means the lease is no longer renewable: stop the unit, then release with `stopped: true`.

A restart of Pooler does not end the lease: keep polling. While no version runs, BB
answers `503` with `{"ok":false,"error":"plugin \"...\" is not running ..."}`, and a
check that the stop cut off gets `502 {"error":"POOL_SHUTTING_DOWN"}`. Repeat the
`poll` after either of them, as long as the last confirmed term lasts.

### release

```
{"action":"release","leaseId":"<uuid>","stopped":true}
```

The reply is `200` with exactly `{"released":true}`. That reply is the acknowledgement.

- Deliver the release until it is acknowledged. A repeat from the same credential
  after the lease is gone gets the same `200 {"released":true}`, whether the lease
  was released by the launcher, by the host check below, by an operator, or lapsed
  while it was still waiting.
- Ownership is the credential identity (client, project, purpose) together with the
  `leaseId`. A new launcher process or a new boot changes nothing and needs no header.
- `403 native-lease-denied` is never an acknowledgement. It is returned for an
  unknown lease, for a record that has aged out, and equally for a credential whose
  identity differs from the one that acquired the lease, in which case the lease
  may still exist. Do not retry automatically. Keep the item as unconfirmed for
  operator reconciliation against `bb pool native leases --json`.
- `completed: true` on an unconfirmed lease is refused with `409 native-stop-unconfirmed`.
  Clean up and send `stopped: true`.
- Retry on `5xx`, a timeout or a network error.

Pooler remembers a finished lease for 14 days, for at most 256 leases per pool.
Older records give way first.

### Timing

A lease without a `poll` for `ttlMs` becomes unconfirmed if it was active, and
disappears if it was waiting. Until its stop is confirmed it holds the slot it had, and
the other slots of the account go on. A short run may finish without a single `poll`,
but it must still release. The host check runs after the lease has expired:
every 15 seconds in the background, and on demand from the settings page or
`bb pool native check-stopped <lease-id>`.

A lease that a restart of Pooler has cut off is checked before that: right after the
start and every two seconds until its owner polls or its term ends. Before the end of the
term only `stopped` or `rebooted` frees it. Any other verdict is not even recorded, and a
`poll` that arrives first keeps the lease, whatever the host answers later.

While a lease waits, `wait.reason` is `uncertain` if unconfirmed sessions hold all slots,
and `wait.uncertain` counts them in any case. A launcher that gives up should pass this
reason on in its own receipt.

## Trust

The header is a claim. It is never evidence, and a unit that cannot be found is
not evidence either: a unit that never started looks exactly like one that
stopped and was collected.

Evidence is a launch receipt that the privileged launcher writes on the executor
host before it lets the worker run. Pooler reads it on the host named by its own
executor record, never on a host the client names.

### Receipt file

`/var/lib/oxi-agy-native/task-receipts/<unit>.json`, where `<unit>` is the full
unit name including `.service`.

```
{"version":1,"outcome":"bound","unit":"oxi-agy-<32 hex>.service","bootId":"<boot uuid>",
 "controllerPid":123,"pidNamespace":"pid:[123]","leaseId":"<uuid>","sessionId":"<uuid>",
 "poolScope":"<sha256 hex>","workerIdentity":{"invocationId":"<32 hex>"}}
```

`poolScope` is the SHA-256 of the compact JSON array `["<hostId>","<executorId>","<accountId>"]`,
with the values from the acquire reply and the launcher's fixed executor.

Pooler accepts the file only when all of the following hold. Any other state
keeps the lease.

| Check | Requirement |
| --- | --- |
| Path | `/`, `/var`, `/var/lib`, `/var/lib/oxi-agy-native` and `task-receipts` are real directories, owned by uid 0, not writable by group or others |
| Directory | `task-receipts` has mode exactly `0750`; its group is one of the groups of the BB host process |
| File | Opened without following links; a regular file owned by uid 0 with the directory's group, mode exactly `0640`, one hard link, 1 to 2048 bytes |
| Format | One JSON object with `version` 1 and `outcome` `bound`. Unknown fields are ignored |
| Claim | `unit`, `controllerPid`, `pidNamespace` and `bootId` equal the acquire header. `bootId` may be written with or without dashes |
| Lease | `leaseId` and `sessionId` equal the lease; `poolScope` equals the value Pooler computes from its executor record |
| Launch | `workerIdentity.invocationId` is 32 lowercase hex digits and not all zeros |

The caller and project are bound on the server: the lease was created under the
authenticated credential, and the receipt names that lease and session.

Requirements for the launcher:

- Write the file atomically (a temporary name in the same directory, then rename)
  after the unit has its invocation and before the worker is allowed to run.
  Do not change it afterwards.
- Use the PID of the controller process in both the header and the file.
- Keep the file until the release is acknowledged. Pooler never writes or removes
  files in this directory. The directory must survive a reboot.

### Decision

With an accepted receipt, an expired lease, or one that a restart of Pooler has cut off, is released in exactly two cases.

1. **Another boot.** The host's current boot differs from the boot the receipt
   attests. A boot named only in the header is not a reboot.
2. **Same boot, everything gone.** The host is in the claimed PID namespace, the
   controller process no longer exists, and the unit is either not found, or
   inactive or failed with no main process and exactly the attested invocation.
   The unit cgroup is absent or reports `populated 0`.

Before it applies the result, Pooler compares the lease again with the one the
host examined: identifier, session, deadline, caller, executor and claim. A lease
that changed is kept.

Otherwise the lease is kept and the reason is shown on the settings page, in
`bb pool status` and in the `check-stopped` reply:

| Reason | Meaning |
| --- | --- |
| `receipt-missing` | No receipt for this unit. This includes a launcher that died between `acquire` and the receipt |
| `receipt-unavailable` | The receipt directory is absent or not readable |
| `receipt-untrusted` | Wrong owner, group, mode, link count, size or format, or a link in the path |
| `receipt-mismatch` | The receipt names another lease, session, pool scope, unit, controller, namespace or boot |
| `controller-alive` | The controller process still exists |
| `unit-active` | The unit is running, starting or stopping |
| `unit-substituted` | The unit has another invocation, none while loaded, or another cgroup |
| `cgroup-populated` | The unit cgroup still has processes |
| `namespace-mismatch` | The host check runs in another PID namespace |
| `host-check-failed` | The service manager or the cgroup tree could not be read |
| `unsupported-host` | The executor host is not Linux |
| `host-unavailable` | The host did not answer, or answered with something that is not a verdict |
| `lease-changed` | The lease changed while the host was checking |
| `lease-not-expired`, `lease-active` | The lease is still within its deadline |
| `no-binding` | The lease has no claim: a client that sends no header keeps the previous rules |
| `unlock-unconfirmed`, `stop-unconfirmed` | Existing reasons for thread and catalog leases |

A kept lease is released by the launcher's own `release`, or by an operator with
`bb pool native attest-stopped <lease-id> --confirmed` after establishing the stop.
The owner can release it from the settings page as well, unless the host reported
`controller-alive`, `unit-active`, `unit-substituted` or `cgroup-populated` within
the last 5 minutes; see the [README](../README.md#recovering-a-native-lease). Either
way the launcher's later `release` is still acknowledged.

## Audit

Pooler records `claimed`, `released`, `lapsed`, `recovered`, `attested-stopped` and
`kept` events for leases with a claim: time, lease, executor, account, executor
host, project and client identifier, plus the reason for `kept`. A `kept` event is
recorded when the reason changes, not on every pass. Repeated releases are logged
only. No credential, unit name, PID, namespace or boot identifier is recorded. The
stored trail holds 96 events for 14 days and appears as `externalAudit` in the
operator snapshot `bb pool native status --json`.

The acknowledgement records and the audit trail share one stored value, separate
from the lease list. With identifiers of maximum length it stays near 122 KiB; a
size backstop at 160 KiB drops audit events first and the oldest acknowledgements last.

## Rollout and rollback

Update Pooler before the launcher. Earlier Pooler versions answer
`403 native-task-process-denied` to this header from a client without a thread.

Before rolling back to a Pooler version without this contract, drain every lease
that carries a claim. The earlier storage reader is strict: a stored lease with
the claim field stops the plugin at startup. Check `bb pool native leases --json`
for task leases of external clients and release or attest them first. The
acknowledgement records live under their own key and do not affect an earlier version.

Existing leases are not upgraded. A lease stored without the claim, including one
that carries a thread binding under an external client, stays on manual attestation.
