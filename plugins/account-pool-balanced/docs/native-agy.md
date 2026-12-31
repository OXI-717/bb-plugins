# Official Antigravity processes managed by Pooler

This is a separate, opt-in execution mode. It does not add an OAuth account or
claim successful native sign-in. Other providers and existing settings are unchanged.

The official CLI owns Google authentication, storage, refresh and model traffic.
Pooler admits an explicitly registered host/project executor, serializes access
to an operator-declared subscription across hosts and purposes, and records only
bounded admission metadata. This is an execution queue, not a model HTTP proxy.
No Google tokens, authorization codes, prompts, tools or raw provider errors are
accepted by the admission endpoint. Native model selection and advertised editor
identity are forwarded unchanged; there is no client impersonation.

Remote launchers must send the scoped Pooler credential in
`x-bb-account-pool-token` on every admission request, including polls and
release. The machine proxy can replace `Authorization`. A legacy Pooler
Bearer is accepted only when the dedicated header is absent. An empty,
invalid or duplicated pool header fails authentication. Install the server
update first and then update the separately installed launcher on each
remote host. Keep redirects disabled on the admission connection.

Official reference: [ACP](https://antigravity.google/docs/cli/acp/) and
[headless execution](https://antigravity.google/docs/cli/headless/).
These documented interfaces are not a guarantee against account restrictions.

## Registration and activation

Registration is an operator operation, disabled by default:

```sh
bb pool native configure '{"id":"native-mac","accountId":"subscription-one","hostId":"host-one","callerIds":["host-one"],"projectIds":["project-one"],"enabled":false,"autopilotAllowed":false}'
bb pool native status --json
bb pool native leases --json
```

Open the Google subscription card in Accounts to use the existing Projects form.
Choose **All projects** to include future projects, or **Only selected** to limit
execution to the listed projects. As with other accounts, an empty list permits
all projects. Saving applies atomically to every executor sharing the subscription;
active/queued/uncertain leases, ambiguous executor selection and stale forms refuse changes through `native.setProjects`. Lists are limited to 32 project IDs. `account.setProjects` and
`bb pool account projects` also take the primary/reserve role of each project, and need no free account.

Legacy registrations retain their `projectIds` allowlist until explicitly changed.
The optional `projects` field uses the existing account projects contract and takes
precedence over that legacy list. Caller/host, catalog-only and automation permissions,
network checks, prepared runtime bindings and host workspace limits still apply.

**Add account** in the Google section connects an account with buttons where the machine has the command
for it: see [connecting an Antigravity account](antigravity.md). Everywhere else an account is registered
on the pool server machine from its name alone. It starts disabled, without automation and
open to all projects. The host launcher still needs its own private profile, and
sign-in stays with the official client:

```sh
bb pool account add --provider agy --draft --email <email> [--label <name>]
```

New accounts get priority 100. `bb pool account list` and `bb pool status` show these accounts with the others, and
`priority`, `role`, `projects`, `cap`, `reorder`, `enable`, `disable`, `refresh`, `remove`, `egress bind`
and `egress unbind` accept them.

### Exit of a Google account

**Доступ и маршрут** in the account card offers the same exit profiles as Claude and Codex accounts. For
the chosen profile Pooler opens a local CONNECT address on the server machine,
one stable port per account, and shows it in the card under **Особенности Antigravity**. Point the launcher of that
account at this address. Pooler holds the credentials of the exit and passes the
client's own TLS through unread.

An account connected [with the button](antigravity.md) has its exit from its machines instead, and Pooler offers it no other.

- Google sign-in and model hosts leave only through the chosen exit. If it fails,
  the connection fails. There is no direct or second route.
- An unlisted Google host is refused, because it may carry the account too.
- Other sites, which tools may open, use the optional local gateway set with
  `bb pool native work-gateway <http://127.0.0.1:port>`. Without it they are refused.
- The exit cannot change while the account has active, queued or uncertain
  sessions, and no session starts while it changes. A change closes the remaining tunnels.
- A port belongs to its account until the account leaves the registry. Removing the
  account closes the address and gives the port back.
- A plugin update frees the port for the new version, and open tunnels finish.
- **Not selected** closes the address. Pooler then does not control the exit, and
  the launcher's own setting applies.

Any process on the server machine can reach the local address, like other loopback
gateways. The choice works only for accounts that run on the pool server machine.

Use the SAME subscription identifier for executors sharing one real Google
account; do not infer identity from a path or copy a native profile. Multiple
accounts on one host need different priorities in their cards, or an explicit
preferred executor set with `bb pool native prefer <executor-id>` (obsolete, use the priority). The choice is
stored separately from admitted process bindings, so existing sessions keep
their account and queued work is not rebound. A stale UI revision refuses;
unknown/disabled executors cannot be selected. With no explicit preference,
ambiguous matches still refuse. Optional executor `label` identifies the account
in the UI without exposing private profile paths or caller credentials.

The host launcher must separately contain an explicit private profile reference
for each selected executor. Pooler cannot turn an unprepared host profile into
another account. Selection still filters project, caller, catalog and automation
permissions before considering the preference; it does not grant any access.
This is operator selection for future sessions, without quota-driven rotation.
Additional
standalone callers require existing server-issued project/purpose-bound clients;
project IDs and caller-provided host headers do not create authority. Every
executor host must be enrolled. Machine login contexts remain host-local.

Model discovery has no BB thread or project. An explicit `catalogCallerIds` list
authorizes separate existing project-bound catalog clients, never task clients.
The private host profile supplies that catalog credential; no null-project task
token is minted. The wrapper's catalog-only ACP allows initialize/new/list/close,
blocks prompt/auth/resume/tool callbacks and MCP servers. Admission and metadata
share a 30s deadline, followed by bounded process-stop/release cleanup.
The server binds catalog leases to kind=catalog; that credential or lease cannot
be upgraded into task admission. Ambiguous/missing host configuration refuses.

Enable a validated executor by configuring that complete record with enabled=true.
After host setup and live acceptance, `bb pool native mode managed` activates the
new provider environment. With `off` Pooler gives Antigravity threads nothing: they use the client of their
machine as it is. It is not an automatic error fallback. Do not switch modes during an active session.

Managed mode requires routing to remain enabled. Bypass or a missing/ambiguous
executor fails closed. Guard is checked for the EXECUTOR host, including each
heartbeat, without changing its policy. A heartbeat on a direct machine does not
always wait for that check, see
[below](#a-running-session-on-a-direct-machine). A VPN-only native executor without the
Guard host decision is refused. No server VPN evidence is substituted for a
remote machine's egress.

### Removing an account

First switch off every executor of the account and let its sessions end. Then:

```sh
bb pool native remove subscription-one --confirmed
```

The command removes all executors of the account and every stored setting that
names it or them: host preferences, role, priority and label, the number of
sessions, the priority reserve, the exit with its local address, the saved quota
with its alerts, and the list of threads that last used this account. Each of these
threads keeps a small record, so that its header can say why the agent no longer remembers the chat. Lease events
and audit trails stay as history. Other accounts keep their settings and are
chosen as before; if the removed account had the only stored role or priority,
one remaining account gets its default written down to keep that choice.

A refusal changes nothing and exits with 1:

- `native-account-not-found`: no executor uses this account;
- `native-account-enabled`: at least one of its executors is still enabled;
- `native-executor-busy`: a session is active, queued or not confirmed as stopped.

The reply lists the removed `executorIds`. `"quota":"pending"` means that the
account is gone but its quota data could not be cleared yet; Pooler repeats that
at the next start. The command does not touch the host: the launcher, its private
profile and the Google sign-in stay there until you remove them, and so do pool
clients issued for that launcher.

## Lease protocol

POST `/native/agy` uses the existing project/purpose bearer. Every request has
4.5 seconds from HTTP entry to authenticate and decode its action. A timeout
or disconnect during this stage cancels the body reader and stops admission
with `408 native-request-timeout`. A late identity or body cannot start a
transaction. Once dispatched, an acquire or release runs to completion.

- before it: `OXI_AGY_NATIVE_EXECUTOR` names the executor of this launch and `OXI_AGY_NATIVE_ACCOUNT`
  its accountId, both read at once and both empty when nothing may start. A launcher can choose
  the profile and its exit by the account, and must refuse if the accountId of the answer differs;
- `acquire`: executorId, a fresh UUID sessionId and kind=task (default) or catalog;
  returns queued or active,
  leaseId, hostId, accountId, ttlMs=30000 and heartbeatMs=5000. A `poll` can return
  ttlMs=90000, see [a longer term](#a-longer-term-for-a-silent-server).
  A catalog acquire without `catalogProcess` always returns queued, even when the
  slot is free: the first `poll` activates it. If the acquire reply is lost, the
  client never learns the lease, starts nothing, and the slot frees itself within
  30 seconds. A client that polls after that gets `403 native-lease-denied`.
- `poll` repeats authorization and host network checks for the supplied `leaseId`.
  A current, active task lease has 8 seconds from HTTP entry, including
  authentication, decoding, enrollment, Guard and the serialized lease update.
  Queued, catalog and diagnostic polls retain 4.5 seconds; acquire keeps its
  existing deadlines. The heartbeat interval is unchanged.
  A disconnected or expired caller cannot activate or renew a lease. Pooler
  aborts the underlying read when its last waiter leaves. Other polls and
  acquires keep their own limits. If cancellation interrupts a storage write,
  Pooler restores the previous lease before processing another update.
  A validated Guard prohibition returns HTTP 403 `native-guard-blocked` without a
  failure header. `x-bb-native-guard-reason` then names the reason of Guard, for
  example `probe_failed` for a VPN that dropped or `manual_block`. An account that
  is off gets `native-executor-denied` or `native-chat-account-unavailable` and no
  such header. Temporary Guard failures return HTTP 503
  `native-guard-unavailable` with `x-bb-native-guard-failure` set to `timeout`,
  `rpc_failed`, or `invalid_decision`. Lease revocation cancels the outstanding
  check and does not renew the lease. The request correlation ID and the shared
  Guard check ID are recorded together in server diagnostics; neither carries
  client payloads or credentials.
  Ordinary successful polls are counted in one debug line a minute,
  `native poll summary`, with the number of polls, the longest one and the last
  Guard decision per machine. Refusals, polls and checks of one second or more,
  a changed Guard decision and the first poll admitted after a Guard refusal
  are written at once with their IDs and are not part of the summary.
- `release`: leaseId and exactly one of stopped=true or completed=true.
  Completion acknowledges an ACP response; stopped acknowledges process cleanup.

Polls of one machine share a Guard check only while that check lasts about as
long as the poll may wait. A poll that comes near the end of a slow check gets its
own check. At most two checks run at a time per machine and kind of request. At
that limit a poll waits for the check that lasts longest and, if it times out, asks
again within its own 8 seconds. If a new check cannot fit any more, the poll gets
the retryable `503 native-guard-unavailable` with `timeout`. Temporary refusals of
one group leave 25 ms apart, so the retries do not come back together. A refusal by
Guard, a stale confirmation, or a missing or different machine still refuses every
poll of all running checks at once, and a late permission never admits a poll by
itself.

Guard uses the remaining absolute RPC deadline for active polls, capped at
7.5 seconds for both direct and VPN-required hosts. Older implementations
may use a shorter budget. Pooler falls back to an older RPC only after an exact
unknown-method response; each unconfirmed allow needs a fresh matching,
active, connected host record. No launcher request or response fields change.

### A running session on a direct machine

A machine in direct mode needs no VPN: Guard only confirms that BB still lists it as
connected. A slow BB server must not end the sessions that already run there. So a
poll of an active task lease that has not expired uses the last `direct` answer of
Guard for that machine:

| Last `direct` answer | Poll |
| --- | --- |
| up to 30 seconds ago | renews the lease at once; a new check runs in the background, one per machine for all sessions |
| 30 to 90 seconds ago | waits for that check, at most 4 seconds; a late or failed check, or a machine that is not connected, still renews the lease |
| older, or none since Pooler started | waits for the ordinary check and is refused as described above |

The age counts from the start of the check that brought the answer. A renewal gives
the usual 30 seconds, so a session can run for at most 120 seconds after the last
confirmation. With the longer term below it is 180 seconds.

Any other answer ends the confirmation: a manual block, a plugin change that awaits
review, a machine missing from the catalog, or a machine that now requires VPN. Such
an answer counts whoever asked for it, also a new session. A poll that is not
finished yet gets a refusal at once, later ones ask Guard again. An older check that
ends after a refusal does not restore the confirmation.

New, queued, catalog and diagnostic requests, the first poll after a restart of
Pooler and machines that require VPN never use this. Routing, bypass, executor,
revocation and maintenance are checked on every poll.

### A longer term for a silent server

A launcher that sends `X-BB-Native-Max-Lease-Ms: 90000` can hold its slot for 90
seconds without an answer, for example while BB restarts. Pooler then answers a poll
with `ttlMs: 90000`, but only when the poll renews a running task session on a machine
confirmed as direct in the way described above. Every other reply says 30000: to
`acquire`, to a waiting, catalog or diagnostic session, to the first poll after a
restart of Pooler, to a machine that requires VPN and to a launcher without the
header. The launcher takes the term from each reply, so old and new versions work
together in any order.

Only the patience with a silent server is longer. A refusal of Guard, a revoked key,
a released slot and maintenance are answers, and the launcher stops on them at once.
A reply with a shorter term can get lost, so Pooler keeps the slot until the longest
term it has promised. If a machine disappears without a release, its slot is taken for
up to 90 seconds instead of 30 before the usual recovery begins. Pooler stores once
per session that it has promised the longer term, so a crash of Pooler does not shorten it,
also when it follows an ordinary restart.

Only `networkDecisionV5` (VPN Guard 0.1.46) says that a late check was one of a direct
machine. With an older Guard the first row applies and the second does not. The first
renewal without a new answer writes the warning `Account Pooler renews Antigravity
sessions of a direct machine without a new Guard answer`, once until the next
confirmation.

An account shares one queue for interactive sessions and headless tasks across
machines. In the account settings, **Одновременных сеансов** sets the number of
task slots (1–24, default 1). Some of them can be kept free for chosen threads,
see [priority threads](#priority-threads). Catalog discovery has one additional slot per
account, shared across machines. Google still applies its own account limits. Raise the limit during active
sessions or while requests are queued. Lower it when the account is idle. A host that retains its lease for a warm ACP process
uses a slot until the process stops, even between prompts. With more than one
slot configured, a second process for the same BB thread and account is refused.
A waiter already queued for an active thread waits until that thread frees its slot.
Other threads retain their order among eligible waiters.
Diagnostics remain exclusive across both queues. An unconfirmed catalog stop
continues to block discovery for that account and stays visible to operators.
An unconfirmed task holds its own slot and its own BB thread, no more: the other
slots of the account go on, on its machine and on the others. If such sessions hold
every slot, the reason of the waiting ones is `uncertain`; next to a running session it
is `account-capacity`, because that one can make room. An unconfirmed diagnostic, or a
task with an unfinished unlock, still blocks all new admission for that account, and
neither a diagnostic nor an unlock begins next to any unconfirmed session. The exit and
the projects of the account cannot be changed and the account cannot be removed either
until the stop is confirmed. The account window names the machine and how many slots it
holds. If no new chat can start for one of these reasons, the owner's view of the account has
`heldByStop: true`, also with free slots, and the window shows an error. A queued prompt is never forwarded; cancellation never replays it.
Headless holds its lease until the owned process group has stopped. Failed or
changed admission still stops the wrapper without switching accounts.

Before downgrading to a release without this setting, drain the affected
accounts and reset their slot counts to 1. This removes the persisted override.

Expiry quarantines an active lease. So does a plugin restart, but there the next
`poll` of the same owner within the lease term makes the lease active again, after
the usual checks. Until then it holds its slot like any unconfirmed stop. A repeated `acquire` returns such a lease as
queued without renewing it, and `release` with `completed=true` is accepted as for
an active lease. Diagnostic leases and leases with an unfinished unlock stay
quarantined. A check that the stop of a version cuts off gets
`502 POOL_SHUTTING_DOWN` and can be repeated. See
[Updating Pooler](updating.md#what-happens-to-antigravity-sessions). Queued leases expire
normally. A caller may confirm its own process cleanup with `stopped=true`.
If the wrapper has died, an operator can establish actual cleanup and then use
`bb pool native attest-stopped <lease-id> --confirmed`. The owner can release
the same single lease in **Особенности Antigravity** of the account card; the conditions and the trust
behind that button are in the [README](../README.md#recovering-a-native-lease).

For local macOS tasks, the trusted scoped launcher creates an inert process
group before the initial acquire. Every retry for that session must send the
same `X-BB-Native-Task-Process: <lowercase-boot-uuid>/<decimal-pgid>`. The
launcher must run the task inside that exact group and discard it if admission
fails. The bearer supplies the host, project and thread scope. Pooler accepts
the header only for a task whose caller and assigned executor share a host,
outside prepared execution. Malformed or out-of-scope headers are rejected.
A retry of an existing lease cannot add, replace or remove the stored binding. The binding is
internal to the persisted lease.

Every 15 seconds Pooler can reconcile an uncertain bound task whose deadline
has elapsed. A task that a restart has cut off is checked right after the start and
then every two seconds, without waiting for its deadline. Only a confirmed stop frees
its slot then, and only while the owner has not spoken: a live process, a silent machine
or a missing binding changes nothing, and the owner can take its slot back until the
deadline. A machine that has not connected yet is asked again with the next check and
does not delay the others. Pooler uses the existing catalog RPC on the assigned host and checks
the same lease and binding again before committing the release. On macOS, a
changed boot UUID or ESRCH for the entire group confirms that the recorded
group is gone. A live group, EPERM, unavailable host or RPC failure preserves
the hold. Legacy tasks, incompatible hosts and unconfirmed unlocks also
preserve their holds. An expired lease cannot be freed by `completed=true`.
Catalog reconciliation continues to use its existing binding and policy.

Interactive Linux tasks started by the systemd launcher send
`X-BB-Native-Linux-Task-Process: linux-systemd/<boot-uuid>/<controller-pid>/<pid-namespace>/<unit>`.
The binding is immutable on retries and uses the same scoped task admission.
Older Pooler versions ignore this header. For an expired lease on Linux, a
verified reboot confirms termination. Within the same boot, the host verifier
requires the matching PID namespace, a gone controller, a stopped or missing
systemd unit, and an empty or removed unit cgroup. A live controller, a populated
cgroup, or an inaccessible check preserves the lease. The controller can still
start a worker after admission, so an absent unit alone is insufficient.

External launchers, which have no BB thread, send the same header under a
separate contract: [external-task-leases.md](external-task-leases.md). There the
header is only a claim. Pooler releases such a lease on the launcher's
root-owned launch receipt plus the stopped controller, unit and cgroup, or a
verified boot change, and acknowledges a repeated release from its owner. A
kept lease reports its reason in the settings page, `bb pool status` and the
`check-stopped` reply.

Before rolling back to a Pooler version without support for the recorded binding type, drain
bound task leases using the current version so its older storage reader sees
no task binding fields. If a bound process has already stopped and automatic
verification is unavailable, confirm actual cleanup and attest it manually
before rollback. An older Pooler ignores the launcher header. For disconnected
tasks admitted during rollback, use manual attestation after verifying cleanup.
Drain tracked catalog leases before downgrading to a version that predates
their binding.

A canonical lowercase UUID in `X-Request-ID` is echoed in the response header
and included in rejection logs, including authentication and request-shape
errors. When the header is missing or not a canonical UUID, the server
generates one, so every response and rejection stays attributable.

- A reply with `state: queued` also carries a bounded `wait` object with a
  fixed `reason` (`account-capacity`, `uncertain`, `diagnostic`,
  `queued-ahead` or `guard-unavailable`) and four integers: `active`, `capacity`, `uncertain` and
  `diagnostic`. Counts follow the admission lanes; no host, thread, lease or
  session identifiers of other callers are included. An ordinary task held back
  by a priority reserve sees the ordinary share, such as 18 of 18, not the
  reserve or the threads that may use it. Other response bodies
  stay exactly as before: release replies remain `{"released":true}` and error
  replies remain `{"error":code}`, because installed clients compare them as
  a whole.
- `503 native-guard-unavailable` responses add a single
  `X-BB-Native-Guard-Failure` response header with the fixed value `timeout`,
  `invalid_decision` or `rpc_failed`. The Guard category stays in the
  server-side log alongside the Guard check ID and admission request ID.
- With Guard V3, a missing fresh confirmation keeps a new or waiting lease queued.
  This queue entry does not block eligible work on another host. An active lease
  receives a retryable 503 with its previous expiry intact. A definite denial
  still receives 403. Only a fresh permission from Guard may activate a protected
  lease or renew one, except for
  [a running session on a direct machine](#a-running-session-on-a-direct-machine). Guard versions without V3 retain their V2 denial behavior.
- Pooler asks Guard V4 first. When V4 reports `hostConfirmed` for a decision made
  after Guard's own catalog read in the same check, Pooler skips its own
  enrollment lookup. A validated V4 timeout already refuses admission with
  a retryable 503; Pooler does not repeat the catalog read for that timeout.
  For other replies without confirmation, including `outside_scope`,
  `observe` and other decisions Guard makes before reading the catalog, Pooler checks
  enrollment itself after the decision, and a missing host still wins over a Guard
  denial. Guard versions without V4 use the original order: enrollment, then V3,
  then V2. A missing V4 is remembered for 60 seconds; permissions are not.
  Concurrent enrollment lookups share one in-flight machine-list read, and a
  completed list is never reused. After a server stall, new native requests
  do not join a check past its 4.5-second limit, even if its timer has not run.
  Guard stage timings (`guardTimings`) and the
  lookup owner (`hostLookup`) join the debug diagnostic for failed checks and for
  allowed checks slower than 1 second.

Registry: at most 32 executors, 128 leases, 256 events retained for 14 days.
Reserved slots that priority threads can still take keep their places among the 128
leases, up to 64, so a full queue of ordinary waiters cannot turn such a thread away.
Metadata serialization is bounded independently of request history. No additional
scheduler, account policy toggle or model request is introduced.

### A pause after a lost connection

A launcher that can suspend its client sends `X-BB-Native-Link-Pause: 180000/<bootId>/<groupId>`
with `acquire` and `poll`. The process must be the one of `X-BB-Native-Task-Process` of the
same session. Pooler answers a running task session with `pauseMs: 180000`; without the header, for
another process, for a session with the 90-second term and for catalog, diagnostic and external
sessions the reply is the same as before. The permission is stored once per session, before it is
given. An older Pooler ignores the header, and a launcher without `pauseMs` in the last reply ends
its turn as before.

The permission does not extend `ttlMs`. When the term ends without a poll, the lease becomes
`uncertain`, holds its slot and is checked on the host like any other. For another 195 seconds a
`poll` with `X-BB-Native-Link-Pause: 180000/<bootId>/<groupId>/suspended` of the same caller makes it
active again, after all checks of an ordinary poll including a new Guard decision. A temporary Guard
failure leaves the lease as it is. A poll without `/suspended` gets `409 native-stop-unconfirmed`: its
launcher has not held the client, for example because the machine was asleep.

The launcher is responsible for what the pause means: no process of the client runs, no byte of it
is sent, and before it goes on the launcher itself has checked the VPN of its machine between two
confirmed polls.

The log of the plugin has one line for the end of each pause: `Account Pooler pause of an Antigravity
session without connection {"hostId","threadId","outcome","outageMs","announced"}`.

| `outcome` | What Pooler has seen |
| --- | --- |
| `resumed` | Confirmed polls with `/suspended`, then one without it or a completed turn |
| `expired` | No confirmed return before the pause ran out |
| `guard-refused` | Guard refused a poll with `/suspended` for good; a temporary failure is no outcome |
| `launcher-gone` | The machine confirmed the end of the process before the pause ran out |
| `ended` | After a poll with `/suspended` the launcher ended the session itself, for example because a person stopped the turn |

`outageMs` begins with the last answer before the pause, so it includes the seconds in which the turn still
ran; after a restart of Pooler it can begin with that. `announced: false` means that no poll with `/suspended`
has arrived: then only the silence of a session that may be suspended speaks for a pause, and a launcher that was
killed without one looks the same. `bb pool diagnostics` counts the outcomes of a period in
`nativeLinkPauses`, from memory, since `countedSince`.

## Account session capacity

A managed account takes between 1 and 24 task sessions. The default for a newly
configured account is one. The configured capacity is shared across its executors
on all hosts. The catalog lane has its own single slot.

Releases from 0.4.114 to 0.4.148 accept at most 16 and do not start if the lease
record holds more. Pooler therefore never writes more than 16 there and keeps a
larger number in a record of its own, `native-agy-slots-v1`, which those releases
do not read. After a rollback to them the account runs with 16 sessions. The larger
number returns with the next upgrade, unless another number was chosen in the older
release. A deliberate choice of 16 there looks the same as the stored limit, so set
it again after the upgrade.

Before rolling back to 0.4.113 or earlier, drain leases for every account whose
capacity exceeds four and lower each of those settings to four or less in
the current version. Those versions reject persisted values above four.

## Priority threads

All tasks of an account share its slots, so ordinary threads and workers can take
every one of them. The owner can keep some slots free for chosen BB threads. With
24 slots and a reserve of 6, ordinary tasks hold at most 18.

- A listed thread takes any free slot, reserved or not, and goes ahead of waiting
  ordinary tasks. Listed threads keep their own order.
- An ordinary task starts only while fewer than 18 ordinary tasks are active and
  the account has a free slot. It gets these 18 even when listed threads already
  hold the six reserved ones.
- While fewer listed threads than the reserve are active, the next one finds a
  free slot.
- A list without a reserve only puts its threads first in the queue.

A thread is recognised by the pool token that the BB server issued for it. No
header or request field can claim the priority. Autopilot runs, catalog reads,
diagnostics and external clients without a BB thread are always ordinary.

The reserve does not lift the other rules. An unconfirmed diagnostic
and a running one hold the whole account for listed threads too, and an unconfirmed task
counts in the share where it began. A thread
still gets one session per account, and Guard still decides about its host. The
catalog slot is outside the reserve.

An account keeps 0 to 23 slots for at most 32 threads, always leaves at least one
slot to ordinary tasks, and needs a listed thread for a reserve above zero. Because
a thread gets one session, slots beyond the number of listed threads stay idle; the
settings page points that out.

Open **Особенности Antigravity**, then **Приоритетные треды** in the account card to pick the threads by title.
The form offers every visible thread that is not archived, with its project, machine
and creation time. **Выбрать всех дирижёров** picks the threads that the OXI Session
Tree plugin marks as conductors. Pooler never infers this role: without an answer from
that plugin the button stays disabled. The form also names the threads that cannot take
a session here, because of their provider, project or machine, and keeps a chosen
thread that BB archived, hid or deleted until the owner clears it.

The CLI takes thread identifiers:

```sh
bb pool native reserve subscription-one
bb pool native reserve subscription-one '{"reservedSlots":2,"priorityThreadIds":["thread-priority-1","thread-priority-2"]}'
bb pool native reserve subscription-one off
```

The first command shows the settings and their `revision`. The second replaces
both values; add the `revision` as `expectedRevision` to refuse the change if the
settings are no longer the ones you read. The settings page always sends it. The
third removes the reserve and the list. A refusal changes nothing, prints
`{"state":"refused","code":"…"}` and exits with 2. The codes are `reserve-changed`,
`reserve-exceeds-capacity` and `unchanged`.

A change works while sessions run and stops none of them. Waiting and new tasks
meet the new limits at their next request. After the reserve grows on a busy
account, ordinary tasks above their new share finish normally, and until then a
waiting one can see `active` above `capacity`, such as 23 of 18. Lowering the
number of sessions to the reserve or below is refused with
`409 native-reserve-exceeds-capacity`: reduce the reserve first.

The reserve is stored in `native-agy-slots-v1` next to the larger capacities. A
release that does not read this record treats every thread as ordinary; the reserve
returns with the next upgrade. An unreadable record does not stop Pooler: accounts
run with at most 16 sessions and without a reserve, and the server log gets one
warning. The next saved reserve or number above 16 replaces the record.
Reconfiguring the last executor of an account to another one drops both settings.

## Who switched an account on or off

`bb pool native status --json` lists the last owner actions in `managementAudit`, for 14
days; each also leaves a line in the plugin log. An `executor-enabled-update` names the
time, the account, the executor and its machine, `enabled` before and after, and `origin`:
`bb-client` for the settings page or another BB client, `operator-cli` for `bb pool native
configure` and `bb pool account enable` or `disable`, with the BB thread that ran it. An
`executor-autopilot-update` tells the same about automation, with `allowed` before and after. An
account with several machines gets one entry for each of them. The first registration of an executor
is not listed. Pooler 0.4.170 does not know the second entry: after a rollback its list starts empty.

## Quota and the choice of an account

Pooler reads the quota that the official client reports for each account: a five-hour and
a weekly window. `native.accounts` shows both in the form used for other providers, as
the share used, the reset, the time of the measurement and whether it is out of date.
Google counts two groups of models apart, see [two groups of models](#two-groups-of-models).
Each window shows the group closest to its limit, and `groups` lists the use of both.

Taking chats and knowing the quota are separate. On the machine this server runs on, Pooler
also reads the quota of an executor that is switched off. Such an executor still gets no
chat and no model list, and its settings do not change. For each reading Pooler makes a
one-time permit for this account, executor and machine and gives it only to the launcher
process it starts, in `OXI_AGY_NATIVE_QUOTA_READING`. The launcher shows it in the header
`x-bb-native-quota-reading` of its catalog `acquire`. The first session takes the permit; it
ends after 60 seconds if nobody does, and with the reading in any case. Key, project,
VPN Guard and the single catalog place apply as before. A request with this header and
without a valid permit gets `403 native-executor-denied`, a task always does.

Only a Linux machine can read a quota. Pooler does not ask a machine that BB names as another
system, and shows no error for it while another executor of the account can be read. A failed
reading has `error: "collection-failed"` in `quotaStatus` and, when it is known, a `reason`:

| Reason | What happened |
| --- | --- |
| `unsupported-machine` | No machine of the account can read a quota. |
| `launcher-missing` | The machine has no launcher. |
| `launcher-outdated` | The executor is switched off, and its launcher does not mark a reading yet. |
| `profile-missing` | The machine has no profile for this executor, for example after the account was removed there. |
| `guard-denied`, `guard-unanswered` | VPN Guard refused, or gave no answer. |
| `admission-failed` | The reading did not get its place in Pooler. |
| `client-failed`, `client-timeout` | The official client showed no quota, or did not answer in time. |
| `report-unreadable` | The launcher could not read the answer of the client. |

The reason is kept in memory only. The plugin log gets one line for each new reason, with the
executor and the code, never text of the client.

### Two groups of models

Google gives an account one quota for Gemini and another one for Claude and GPT, each with five hours and a week of its own.
A chat is judged by the group of its model alone: `claude-*` and `gpt-*` count for `claude`, `gemini*` for `gemini`. This
holds for the start, the queue, the choice of the account, [the moves that Pooler makes itself](#moves-that-pooler-makes-itself) and
the time when the account opens. Caps, personal limits and the weekly rule stay one value per account and apply to each group separately.

The model is read again for every turn, so a change inside a chat counts from the next message:

| Step | Where the model comes from |
| --- | --- |
| A message before it is sent, its place in the queue, a move | What BB is about to send, `requestedExecution.model` of the dispatch hook |
| The account of a new chat, the slot, the chat window, the lists of chats | The last turn BB has recorded, `threads.defaultExecutionOptions` |
| A client without a BB chat | Its header `x-bb-native-model` on `acquire` and on every `poll`, for example `claude-sonnet-5-5` |

The header is optional and only counts where BB does not know the model. If the model cannot be told within a second, or belongs to neither
group, the earlier rule holds: any limit closes the account, and it is exhausted only when both groups are. The plugin log says so
once per chat.

The client leaves a group out of its report until somebody uses it. In a reading of the last five minutes such a group therefore counts as
free: `resetAt` is `null`, and the page says that the window has not started. This holds only while the report names no group that Pooler does
not know.

When one group is used up and the other is not, the queue, the chat window and the refusal say that a model of the other group can be
chosen. Pooler never changes the model itself. `modelGroups` in the summary of an account, `bb pool status` and `bb pool account list`
show both groups.

### Limits of an account

An account can have a spending cap, the same `early` and `late` shares as for other
providers. The allowed share grows from `early` at the start of a window to `late` at
its reset:

```sh
bb pool account cap <account-id> 0.4 0.8
bb pool account cap <account-id> off
```

This cap applies to both windows and to each group of models on its own. It can be changed while
sessions run. A primary account has no cap until the owner sets one. A reserve account without
one of its own gets the cap that the pool gives every reserve: 15% of the week at its start, growing to 98% at the
reset. That cap is applied, never stored, and concerns the weekly window alone. As for other
providers, the role in the project decides whether the account is a reserve.

The other settings are those of Claude and Codex accounts, with the same calls and commands:

| Setting | On an Antigravity account |
| --- | --- |
| Weekly rule, steps, manual ceiling | Replaces every cap for the week, also the five-hour part of the account's own cap. Each group of models is judged on its own, with its own reset. |
| Personal limits for 5 h and 7 d | Ordinary sessions stop when only that share is left. With a weekly rule the 7 d share does not apply. |
| Personal schedule | Outside its hours nobody starts, priority threads neither. The refusal names the next opening. |
| Use until exhaustion | The account goes first, past its limits and its schedule, until a measurement shows an exhausted window. Then the earlier settings apply again. |
| Hours of reserve use | A reserve joins the primary accounts this long before its weekly reset. Without a personal number the pool setting `reserveDrainHours` applies. |
| Common weekly rule | `weeklyRules.agy`. Only for accounts without a weekly rule and without a cap of their own. |
| E-mail | Written down by the owner. The official client does not tell it. |
| Proxy, exit | Only on the pool server machine, see [the exit](#exit-of-a-google-account). |

Five things do not apply, and the summary names the first three in `unavailable`:

- Model rules: the client starts the model by itself. Pooler reads from BB which one that is, but cannot refuse it.
- The number of requests: they go from the client to Google and do not pass Pooler.
- The account browser: the official client holds the sign-in, and Pooler does not always know its route to the network.
- The pool-wide fixed thresholds for 5 h, 7 d and other windows.
- The balancing strategy: Antigravity accounts are chosen as described below.

`admission` is one answer to the question whether an ordinary session can start now, with
the time from which it can. `closedBy` names the group of models and the window that hold it back.
`groups` has the answer for each group. For an account as such the state is that of the group that is open, or opens
first; for a chat it is that of the group in `group`, which is the one the chat uses:

| State | New sessions |
| --- | --- |
| `open` | Start. |
| `schedule` | The personal schedule is closed. Nobody starts, priority threads neither. |
| `reserve-only` | A limit is reached: the cap, the weekly rule or a personal limit. Only [priority threads](#priority-threads) start and may use the rest. |
| `exhausted` | A window is used up, for an account as such in both groups of models. Nobody starts, priority threads neither. |
| `slots-full` | There is quota but no free slot. Sessions wait in the queue. |
| `quota-unknown` | There is no measurement of the last five minutes. Sessions start. |

A new chat goes to an account that can start it now: open, with a free slot. Among those,
the role for the project decides first, then fresh and complete quota, the priority, the
host preference, and the order in which the accounts were added. Three rules concern accounts without fresh quota:

- An account with unknown quota is not chosen while another one with fresh quota can start the chat.
- A reserve account does not stand in for a primary one only because the quota of the primary one is
  unknown. It is used when the primary accounts are closed or have no free slot, and only within its own cap.
- An old measurement still counts as the least that has been used, until its window is reset. If that is
  90% or more, any account with fresh quota and a free slot goes first, a reserve account too.

If no account can start the chat now, it waits for a slot of an open account. If all are closed, it is
refused with the time of the one that opens first. Only enabled accounts that the project
may use on that machine are considered. A chosen place is kept for 45 seconds, so that two
starts do not both count on the last slot.

### Turns that a lost connection has cut off

The launcher ends a running turn when no `poll` was answered before its term. BB records the failure with exit code 70
and the report of the launcher. Pooler continues such a turn, and only such a one: the report has to name the stop of a running
session (`Native stop ms=…`) and a reason that means that nobody has answered:

- `Pooler active admission poll failed: …` with a term that ran out, `connection refused`, `connection lost`, HTTP 502, 503 or 504,
  a plugin that is being replaced, or a Guard check that timed out; or `Pooler active admission poll ran out of time`.
- `Pooler admission transport failure (…)` with `DNS failure`, `TLS failure` or `transport error`, if it was a poll.
- `Pooler admission deadline expired`, word for word and nothing after it: the term ran out before the launcher could ask again. The
  report has to show that this was a poll (`phase=poll … class=deadline`), or the release has pushed the polls out. A poll that
  met HTTP 503 before does not count, because a pause or a refused network check may be behind it. The same words with `while queued`
  mean a queue. A server says `reason=admission-timeout` for this and for a launch that took too long; there the poll has to be in the report.
- `reason=poll-failed` of a server, if the failed requests in the report show that nobody has answered.

Every other text, known or not, is no such turn. The report holds only the last three failed requests. Lines with `phase=release`
may have pushed out the polls and do not count against the turn, also not HTTP 403: the slot was free already.

The agent must have got the message of the turn. BB writes `exited unexpectedly` only when the agent had its session; a launch
that ends before that is `exited (code 70, signal null)`. The launcher of a server keeps its slot between two messages and hands over the next one
only after a new answer of Pooler. If the last answer (`lastPollAgeMs`) is older than the message, the agent does not have it.

The continuation is a message of Pooler (`threads.send`), not BB's retry. BB's retry of a turn that the agent has accepted
says only `Please continue.`. The message of Pooler says that the turn was cut off and that the running command may have finished, partly
finished or not run, so its result has to be checked first. The agent reads it in the same session; the chat does not show it.

Before it is sent, Pooler checks:

- the cut turn is still the last one, and nobody has written, asked for a retry, stopped or archived the chat;
- no question is open, and the cut has not ended one;
- the account of the chat has its history and takes the turn, the machine passes the network check, and no slot is held by the
  old process.

Otherwise it looks again every 15 seconds, after five minutes every minute, for six hours. These count
from the cut by the clock of the server: from the end of the last term that Pooler has confirmed, or from the failure in BB if that came first or
the term is not known. One message gets at most three
continuations, after 10 seconds, 2 minutes and 10 minutes. Pooler can check its own side of the connection only. If the launcher
of a continuation does not reach Pooler at all, that continuation counts, and the next one follows. Turns of automations and workflows
are left to them. The waiting turns are kept in the storage of the plugin.

On a Mac the launcher opens an SSH connection before it starts the agent. While the screen is locked, macOS keeps the passphrase of
the key, so a continuation ends with `Mac Pooler egress SSH unavailable: ключ не принят. …`, unless the SSH agent holds the key. Pooler
knows this text word for word; the launcher must not change it alone. Such a continuation has not reached the agent and does not count.
The chat shows the reason once. Pooler then asks the machine (`agyKeyReady`: is the screen unlocked, or does the agent hold a key?)
every minute, after half an hour every five minutes, and sends the message again only when the answer is yes. The six hours still count from the
cut. If the launcher refuses the key although the machine has it, the next tries follow after 5, 15, 30 and 60 minutes, and
then none.

### An account that ordinary chats never use

Give it the role `reserve` and a cap of zero:

```sh
bb pool account cap <account-id> 0 0
```

Ordinary chats never start there, whatever its quota is and even if every other account is
closed. They are refused with the time of the account that opens first. Its
[priority threads](#priority-threads) can use it. The hours of reserve use, a common weekly rule and a new week
do not open it. Without the cap of zero a reserve account takes ordinary chats when the
primary ones cannot and shortly before its weekly reset, both within the cap of the pool.

### Chats that have begun

A chat that has begun stays with its account. The official client keeps the
history of a chat in the private profile of one account, and another account cannot
read it. If that account takes no more chats, the next message waits, or Pooler moves the chat when the owner has
allowed that: see [Moves that Pooler makes itself](#moves-that-pooler-makes-itself). Because of the history the pool's cap of a reserve
account holds back new chats only: one that has begun there goes on until the quota is used up. A
limit that the owner has set for the account holds back both.

The owner can move a begun chat to another permitted account (`native.moveThread`, with
`"historyLoss": "accepted"`). The agent then starts without its memory of the chat; the messages stay
visible in BB. Until the chat has started on the new account the owner can move it back, and nothing is lost.
If the account of a chat has been removed, its next message goes to
another account. In both cases `historyLost` in the thread header gives the reason and the time.

The window behind the account name in the header of the chat offers this move. While the account serves the chat, it takes two
steps: choose an account, then confirm. Until the second step the window says **Not moved yet**. If the account is
[closed](#chats-of-a-closed-account), the window begins with that and one button moves the chat.

BB asks Pooler for the account before every message. But when a launch fails, its ACP bridge keeps that launch and repeats
it, old account included, until the chat is stopped (read in BB 0.52.0). So Pooler stops the chat once in BB after a move
in either direction, and after a launch that was refused because the account of the chat is a different one by now.
An idle chat is stopped at once, a running answer is finished first. If the stop fails or is late, it is done before the
next message, which waits for it in the queue of BB. Only **Send now** on a queued message passes that check; then one
message can still be refused, and the next one starts on the right account.

A process that is still open would answer the next message on the old account. So Pooler asks it to stop, in the way
described under [Making room for waiting sessions](#making-room-for-waiting-sessions), but without a waiting session, and also
for priority threads and after a failed turn:

- A running answer is finished first. The request comes with a `poll` after BB reports the end of the turn.
- A message that reaches the launcher before the stop is answered on the old account. The launcher ignores the request
  then and gets it again after that answer. A message that arrives during the stop itself is refused with an error that asks to send it again.
- The request does not wait for the end of [a longer term](#a-longer-term-for-a-silent-server), and it is repeated after a crash of Pooler.
- After the `release` the next message starts a process on the new account.
- A message that waits for a slot on the old account is refused with `native-chat-account-moved` and has to be sent again.

A process that cannot be asked to stop is ended before the move: Pooler stops the idle chat in BB and moves it as soon as the host
reports the end of the process. This is so for one chat, for several and for **Disable and move**, and for the moves that Pooler makes itself. While an
answer runs, nothing is stopped.

Pooler knows what a launcher can do from its last `poll`: `X-BB-Native-Stop-If-Idle: 1` or no such header. It keeps this
per session, in memory. `blocked` in the list of accounts, and a refusal of `native.moveThread`, say why a chat cannot be moved now:

- `launcher` (`409 native-chat-launcher-outdated`): the process of this chat is open, its launcher does not send the
  header, and an answer runs or the process was still there after BB had stopped the chat. The same holds for a launcher that gives its slot back between prompts and keeps the process: it does not poll. Its host is
  asked whether that process has ended.
- `unconfirmed` (`409 native-chat-process-unconfirmed`): the launcher has not polled yet, for example right after a restart of
  Pooler, or the end of the process is not confirmed.

A chat without an open process can be moved with any launcher. So can a chat that goes back to the account of its process.

Chats from before this record keep the account that Pooler 0.4.160 had stored for them. If it had
stored none, the first launch chooses an account like a new chat.

### Moves that Pooler makes itself

With `pinnedFailover` on (`bb pool config set pinnedFailover true`, off by default) a chat that has begun goes to another account by
itself when its own one does not take its next message. As with a move by the owner, the agent does not remember the chat there. With
`pinnedFailover` off nothing in this section applies: such a message waits.

A chat is moved only when it has something to do: a message waits for it, or its last turn was refused before it started. A
running answer is always finished first. The reasons, `because` in all answers:

- `closed`: the account is switched off, also on the machine of the chat, or closed to its project. The chat leaves at the earliest ten
  seconds after that change (after a start of Pooler: ten seconds after the start), so that a short switch-off costs it nothing.
- `quota`: an ordinary launch is refused by the five-hour window, the week or a limit of the owner.
- `schedule`: the account is outside its hours.

A full account, a VPN Guard that does not answer, a stop that is not confirmed and an unknown quota are no reasons. The message waits
there as before.

The new account is the one that a new chat of the same project and machine would get. It has to take the chat right now: project, machine,
autopilot, quota, a free slot and the network check. Pooler checks all of it before the move, and the reason once more in the
step that makes the move. If the owner moves the chat or opens its account meanwhile, Pooler does nothing.

A chat does not return because its former account is open again. Only a new reason moves it again, for `quota` and `schedule` at the earliest
six hours after the last move that Pooler made. There is no such limit for `closed`, nor for the way back before the chat has
started on the new account: its history is still there, so nothing is lost. The time is stored with the chat and survives a restart.

An idle process that stays open and does not stop when asked (`launcher` above, as on a Mac that keeps it warm between prompts) is no
obstacle: Pooler stops the chat in BB, makes sure that the process has ended, and then moves the chat. If the process is still
there, the message waits with `launcher`, and Pooler tries again after a minute.

If the chat cannot be moved, its message waits and the queue of BB names the reason. No turn is started for nothing. `blocked` says why:

- `no-target`: no other account can take the chat now. `until` is the first time by the clock that can change it, or `null`.
- `cooldown`: the six hours are not over. `until` is their end, or an earlier opening of its own account.
- `launcher`: its process is still open after the stop. `unconfirmed`: as for a move by the owner, see above.

Such a message is checked again within a minute, and at once when an account is changed.

A turn that the launcher refused before its start is repeated once on the new account, by the rules
[below](#chats-of-a-closed-account): not after 24 hours, not when somebody stopped it, not for automations and workflows. This covers
`chat-account-unavailable`, `quota-exhausted` and `quota-reserved`. The launcher does not name the schedule yet, so a turn refused
for that is not repeated; it can only get that far with **Send now**. A turn that Google ended half way is never repeated,
because it may have done something already; then the next message moves the chat.

`autoMove` in `thread.account` and in `native.accountChats` tells what happens to the next message: `to`, and `at` while the ten seconds run, or `blocked`.
In the list of an account that is on, it tells what would happen if the account were switched off now. After the move `historyLost`
has `by: "pool"`, `because` and `from`. The page says the same: before an account is switched off it names how many chats go and where, and which ones stay. `bb pool journal` shows every such move with the source `pooler`, the reason and both accounts.

### Chats of a closed account

An account can be switched off, or closed to a project, while chats have their history on it. The next message of such a chat
does not start there and does not fail. If Pooler does not [move the chat itself](#moves-that-pooler-makes-itself), it holds the message in the queue of BB (`message.dispatch`) and gives the reason there. A person,
an agent and an automation are treated alike. The message goes out by itself

- when the account serves the chat again, or
- when the owner or [Pooler itself](#moves-that-pooler-makes-itself) has moved the chat, then with the new account and without the agent's memory.

If the change is made while Pooler is away, the message goes out after the start. Every held message is also checked again
every five minutes. If the state of the account cannot be read, the message is held for ten seconds and checked again.
**Send now** in the queue of BB goes past this check; that message is refused with `403 native-chat-account-unavailable`.

A turn that was refused with this code is repeated once as soon as the account serves the chat again or the chat has been
moved. Pooler looks at the last turn of the failed chats, stops the chat to drop the refused launch, and asks BB to retry that turn. What
waits in the queue goes after it. A turn is left alone if somebody stopped it or sent another one, and if an automation or a
workflow had sent it: these repeat their own work. If BB does not answer, Pooler asks again for five minutes.

Only a turn refused within the last 24 hours is repeated, whether the account was switched on, the chat was moved or Pooler has
started. An older one stays as it is: its work may have been done elsewhere by now. The messages that wait in the queue go out
as usual. BB's own provider-retry may have queued the refused turn too; Pooler takes that row out of the queue by the same rule.

The owner can move a chat without its refused turn: `"repeatFailedTurn": false` in `native.moveThread` (`true` if left out). Pooler
records that in its retry journal, so the turn is not repeated later either, nor after a restart. If BB does not say which
turn that is, or the record cannot be made, the chat is not moved. If the move itself is refused, the turn may be repeated as before. The
page shows this as one checkbox, **Repeat the failed turn**, in every confirmation of a move, and only if one of the chats has such a
turn. It is on by default. For several chats the answer holds for all of them.

The header of such a chat says that the account is off, or closed to the chat, and that the chat waits, whatever its quota is
(`closed`: `off` or `denied` in `thread.account` and in the `native` part of `thread.accountChoices`).

The row of the account shows how many chats wait (`native.waitingChats`, one call for all accounts; the page repeats it every minute).
Chats that Pooler moves with their next message are not counted.
The open card lists them, without archived ones, and can move one or all of them. The same list:

```sh
bb pool account chats [<account-id>] --json
```

`waiting` is the number of chats that wait; those with `to` in `autoMove` are listed too, but move by themselves. `state` is `running`, `failed` or `idle`, `queued` counts the messages in the queue, and `choices` names the
accounts a chat can go to, with `blocked` where it cannot go now. `refusedTurn` marks a chat whose last turn would be repeated. `native.accountChats` returns every chat of one account,
`closed` marks those whose account does not serve them. Only the owner's page may call it.

Before the page switches off an account that has chats, it lists them with their state, also those that go on for now, and offers
two ways, unless Pooler moves them itself. **Disable only** leaves them here to wait. **Disable and move** switches the account off first, so that nothing new
starts on it, and then moves one chat after another to the chosen account. If the account cannot be switched off, nothing is moved.
A chat that cannot be moved, or whose move is refused, is named with the reason and waits in the card. An account without chats is
switched off without a question.

The first session of a moved chat gets a short instruction from Pooler (`contributeInstructions` of BB): the agent remembers nothing, so
it should read `bb thread log --self`, the files in the storage of the thread and the instructions of its role before it goes on. It is
given until the chat has started on the new account, and not at all when the chat went back to the account with its history.
What the agent reads this way goes to the model through the new account; the confirmation of a move says so before the owner agrees.

An automated client with a key of its own does not use the queue of BB. It gets the refusal at once, as before.

If the account is removed instead, its chats start elsewhere without their history, and the held messages go out too.

### A pause of one machine

While the launcher or the official client of a machine is replaced, nothing new should start there. Switching the accounts
off is not meant for that: it is the owner's own setting, and a new chat then has no account at all. A pause leaves the accounts as they are.

```sh
bb pool native pause <host-id> [--minutes <1-30>] --json
bb pool native resume <host-id> --json
bb pool native pauses --json
```

`pause` answers when the pause is stored: `startedAt`, `until`, and how many sessions are `running` or `starting`. The machine is
at rest when both are zero. Without `--minutes` it lasts 30 minutes. It ends by the clock, so a restart of BB neither ends nor prolongs it. Another
`pause` can move the end back, but never beyond 30 minutes from the start, and never makes it shorter.

- A message to any Antigravity chat of the machine, new or old, waits in the queue of BB (`message.dispatch`) with the time in its reason.
- What runs finishes its answer. Idle sessions are then asked to stop, like those of a [closed account](#running-sessions-and-refusals). A chat
  that BB had let through just before the pause may still start.
- Model lists and readings of the quota go on.
- An account that the owner has switched off keeps its own reason. Pooler does not move a chat because of a pause.
- Readiness of the project says `paused` if only paused accounts could take a new chat.

After the end the held messages go out by free slots, the oldest first; those that come meanwhile, also before BB asks for the held ones again, stand behind them. A launcher
waits for a slot only for a limited time, so a crowd in front of it would fail.

**Send now** goes past the queue. Its launch gets `503 POOL_MAINTENANCE` with `X-BB-Native-Opens-At`, and Pooler notes the chat. It then puts the
failed turn back into the queue, where the turn waits like any other. This also happens when BB restarts in between.
Turns sent by automations and workflows are left to these, as [above](#chats-of-a-closed-account).

A client with a key of its own has no queue in BB. Its `acquire` is answered with `queued` and `wait: {reason: "paused", pausedUntil}`; it gets
its slot after the pause if it still polls.

### Running sessions and refusals

Limits apply only to new processes. A running session is never stopped for quota, so
an account can pass its cap by what its running sessions still use. A process that
gives its slot back between prompts is still the same process and passes the check, also after an
update of Pooler.

Changes of the account reach the next launch in the same way. It can be switched off, and its projects
and automation can be changed, while sessions run. New sessions follow the new settings at once. Only a smaller number of
sessions, another exit or proxy, the callers and the removal wait until the account is free.

A running session whose chat the account no longer serves finishes its answer and then ends. This holds for an account
that is switched off, for a chat whose project was removed, and for an automated run after automation was switched off.
Pooler asks the launcher to stop with the same `"stopIfIdle": true` as below, and only while BB shows no turn in progress.
If the owner changes the setting back first, the request is withdrawn. The history stays with the
account; the next message [waits](#chats-of-a-closed-account) until the account serves the chat again.

A launcher that does not send `X-BB-Native-Stop-If-Idle: 1` cannot be asked: its session goes on until somebody
closes it. `summary.closedChats` in `native.accounts` tells how many chats are still `open` on an account that is closed to
them, and how many of these are `lasting`, that is, will not end on request. The card of the account says the same.

A refused launch gets one of these answers. The first three carry the time in the
`X-BB-Native-Opens-At` response header (ISO 8601):

- `409 native-quota-reserved`: a limit is reached.
- `409 native-account-schedule`: the personal schedule is closed.
- `409 native-quota-exhausted`: a window is used up.
- `403 native-chat-account-unavailable`: the account that holds this chat is switched off or no
  longer permitted for the project. Messages in BB wait instead, see [above](#chats-of-a-closed-account).
- `409 native-chat-account-moved`: the owner has moved this chat. Its next process starts on the new account.

A waiting session gets the same answer to its next `poll` when the quota ends in the meantime.

### Making room for waiting sessions

A Linux launcher keeps its slot while the process is warm, so idle chats can fill an account. When a
session waits for a slot, Pooler can ask an idle one to stop. This needs a launcher that
sends `X-BB-Native-Stop-If-Idle: 1` with its polls. For other launchers nothing changes.

1. Pooler asks BB about the threads that hold slots, at most once in five seconds per account.
   Only a thread whose turn has ended and that has no waiting message can be chosen, the one
   idle for the longest time first. A message that only waits for its own time, such as a reminder a chat has set for itself, does not
   count until a minute before it is due. It then starts the chat again like any other message. Age alone is never a reason. Priority threads, autopilot runs and
   sessions without a BB thread are never chosen.
2. At the next `poll` of the chosen session Pooler asks BB once more and checks that
   somebody still waits. Only then does the reply carry `"stopIfIdle": true`. If BB does not answer, nobody is asked.
3. The launcher checks, in one step with accepting prompts, that none is waiting or running. If
   so, it stops the client, exits with code 0 and sends `release` with `stopped=true`. Otherwise it
   ignores the field and goes on.
4. The slot is free only after that `release`, and goes to a waiting priority thread first. The
   chat starts again with its next message, in the same account and with its history.

#### A session that went without a slot

When a waiting session leaves without a slot, Pooler keeps one record of what stood in its way. It is in `nativeQueue` of
`bb pool diagnostics` and in one line of the plugin log, `Account Pooler Antigravity session got no place`; only the log line names the chat.

| Field | Meaning |
| --- | --- |
| `session` | `chat`, `priority`, `autopilot`, or `no-chat` for a session without a BB thread |
| `waitedMs`, `reason` | how long it waited, and the last reason the queue gave it |
| `outcome` | `withdrawn`: its launcher gave up, because the time was over or somebody stopped it. `lapsed`: it stopped asking. `refused`: Pooler refused it, with `code` |
| `used`, `limit` | slots taken and slots there are for a session of this kind |
| `held`, `total`, `reserved` | slots taken in the whole account, its limit, and those kept for priority threads |
| `unconfirmed` | slots of processes whose end is not confirmed |
| `idle`, `longestIdleMs` | slots of chats that run no turn, and how long the longest of them has been idle. Unconfirmed ones are not among them |
| `asked`, `yielded` | how many chats of the account were asked to make room during the wait, and how many did |
| `holders` | every taken slot by the reason it was not freed, see below |

`holders` counts `asked` and `can-be-asked` (idle, and nothing speaks against it), `running`, `queued-message`, `failed-turn`, `priority`,
`autopilot`, `no-chat`, `launcher` (it cannot be asked to stop), `stop-unconfirmed` and `no-answer` (BB did not say what the chat does).
Pooler cannot tell a wait that ran out from one that somebody stopped: the launcher sends the same `release` for both. A short `waitedMs` speaks for a stop. A full one proves nothing: a chat that is stopped while it starts can go on waiting until its start has ended.

`waited`, `started`, `left` and `freed` count by the hour the sessions that had to wait, those that got a slot, those that did not, and the slots that became free on request.
The last 100 records and the counters of 14 days are kept, across restarts. The report shows the newest 50 records and says in
`recordsOmitted` how many it leaves out. Nothing here takes part in admission: if it cannot be stored, the log gets one warning and sessions start as before.

### Stored records

The caps are in `native-agy-caps-v1`, the account of each chat in
`native-agy-thread-home:<thread-id>`, and the processes between two prompts in
`native-agy-resting-v1`, written when Pooler stops. Earlier releases ignore these records: after a
rollback accounts run without a cap, and a chat can be given to another account. The caps return
with the next upgrade. If their record cannot be read, accounts run without a cap and the
server log gets one warning.

The settings shared with other providers are in `native-agy-settings-v1`, the time of the last use in
`native-agy-usage-v1` and the common weekly rule in `weekly-rule-agy:v1`. Pooler 0.4.167 and
earlier ignore them and read everything else as before. After a rollback, accounts therefore run without
weekly rules, personal limits, schedules and the pool's reserve cap; own caps, roles, priorities and projects stay in force.
The settings return with the next upgrade.

The pauses of machines, and the chats whose turn a pause refused, are in `native-agy-pauses-v1` for a day. An earlier release ignores
them, so a rollback ends every pause. If the record cannot be read, no machine is paused and the log gets one warning.

The records of sessions that went without a slot are in `native-agy-queue-trace-v1`. An earlier release ignores them.

## Read-only lease status

In a BB thread, `bb pool native leases --json` returns the project binding
and a bounded view of its own lease phases, ages, task capacity and counts.
The task capacity is the whole account, including slots kept for priority threads.
An expired active lease is projected as uncertain and expired waiters are
omitted, without persisting a sweep. A missing binding fails closed.
The complete inventory is available through `bb pool native status --json`.
The settings UI uses `native.accounts`.
See [management access](management-access.md).

## Readiness and acceptance limits

Configured/installed does not mean authenticated, quota-ready or working. Native
subscription headroom is unknown until the official client has reported it;
local usage counters are not a substitute. Autopilot's existing budget floors,
project rules, isolation and explicit opt-ins remain mandatory. Do not enable it
when required budget or executor evidence is unavailable. A native account is not
an OAuth account in the old model-proxy inventory.

Host rollout requires the reviewed native wrapper and private host-bound launch
profile, installed official CLI, explicit native login, successful ACP file/tool
and continuation checks, and one ordinary headless acceptance in its intended
isolated user/workspace. No copying native credentials to containers, no disabling
container isolation and no automatic Google consent. Synthetic tests and CLI help
checks do not establish those live results.

## Accounts settings

Google accounts from the native registry use the same rows, quota scales, cards and
menus as Claude and Codex accounts. Executors with the same `accountId` share one card;
no proxy OAuth account or duplicate Google login is created. The row and the card take the
common account summary of the server, so their blocks, words and order are the same for every provider. A reading that is
old or failed is marked as stale. One block, **Особенности Antigravity**, holds what only these accounts have: priority threads,
callers, sign-in machines, stuck places, the access check and the account name. Claude and Codex keep their saved resets in
the same place; a provider without anything of its own has no such block. A test compares the blocks of the card between
providers and fails on a difference outside its short list.
The section refreshes every 15 seconds and reports registry read failures.

Registration is configuration evidence only. The card does not claim that a
client is signed in. In managed mode,
legacy OAuth controls are hidden; routing and VPN controls remain available
for native execution. Official clients retain
ownership of authentication. With managed mode off, registered cards remain
visible with that state, and legacy controls remain available.

When a catalog launch supplies an explicit project without a thread,
executor selection also checks that project against the configured
allowlist. The launch still requires the separate catalog identity and
receives no task token.
