# Bounded request observations

Account Pooler 0.4.35 adds `bb pool observations --json`, a local BB CLI inspection command. It does not contact providers, refresh quotas, select accounts or change policy. There is no new public HTTP endpoint. Use the existing BB CLI authorization; treat the output as private operational metadata.

The journal starts with authenticated requests that passed the hub's admission guards and reached `forward`. Invalid tokens, pre-forward refusals, model catalog/auxiliary quota calls, and specialized routes that bypass `forward` are outside coverage. It cannot reconstruct incidents before installation. Records correlate only what the server actually knows:

- A pool-generated random request ID identifies one logical forwarding operation. Its `attempt` is zero until the first upstream attempt, then increments on every upstream fetch, including retries to the same account. It is not a caller-supplied or upstream request ID.
- `clientHash` is a truncated SHA-256 of the authenticated context's host/client identifier, never of a token. For a machine's project/thread credentials this is the machine identity; for external credentials it is the external client identity. Labels, names, emails, token values and provider-side session identifiers are never recorded. Correlate with known authenticated contexts; the hash is not proof of a human identity.
- `projectId` and `threadId` come exclusively from the authenticated token context and must match canonical BB ID shapes; otherwise null. External clients often have no thread binding. Body/header session IDs are never interpreted as BB thread IDs.
- `model` is an exact allowlisted request model ID; unfamiliar aliases remain null. `modelFamily` is the adapter's existing classification, not proof of an upstream selected model. No request text or response model headers are logged.
- `accountId` is the selected account's internal UUID. `inFlight` is the total upstream count; `accountInFlight` is the selected account's count at that observation. Attempt events follow increment; stream-end events follow decrement. These are instantaneous counters, not a provider concurrency quota.

Event names distinguish causal observations:

| Event | Meaning |
| --- | --- |
| `request` | One logical operation entered forwarding |
| `attempt` | A fetch is about to be attempted; it may still fail a network guard |
| `upstream` | Headers arrived; status and time to headers are known |
| `hold` / `upstream429` | Non-quota upstream 429 created an account deadline |
| `local-held` / `existing-hold` | Pool formed a local 429 because the selected pinned account was already held |
| `hold` / `upstream403` | Recoverable upstream 403 created an account deadline |
| `result` | Forwarding returned response headers or threw; this is not stream completion |
| `stream-end` | Upstream resource released once, including completion, cancellation or read/fetch error |

`retryAfterMs` records the existing routing parser's effective delay, not a new policy. Missing/invalid Retry-After defaults to one second; `retryAfterSupplied` distinguishes presence only, not validity. No original header strings are retained. `quotaEvidence` records the adapter's quota rejection predicate for upstream 429: Codex window over-limit/used-percent headers or Claude rejected rate-limit status headers. False does not prove per-minute throttling, concurrency exhaustion or overload. There is no provider-side per-minute/concurrency evidence field because the current adapters do not establish that contract. `errorClass` is a fixed local classification, never an upstream error message. A local held event cannot recover the original hold's source once that earlier record has expired.

`result.failover` is `none`, `succeeded`, or `failed`, based on whether multiple distinct accounts were attempted and the final HTTP response was successful. `outcome=failed-over` means multiple accounts were attempted; check the status/failover fields to determine success. Retries on one account remain a single-account operation. Duration at result is time to returned headers; duration at stream-end is that attempt's full resource lifetime. An internally discarded failed attempt is canceled; cancellation alone does not identify which side ended the request.

## Retention, limits and failure behavior

At most 2,048 validated records from the last 24 hours remain in memory and in one private snapshot under the plugin's server data directory. The snapshot is limited to 2 MiB; one temporary replacement file can add at most another 2 MiB. The dedicated directory is mode 0700 and files 0600. This is a shared event cap, not 2,048 complete requests: requests may lose their earliest or latest events under load.

Recording performs no disk I/O. Every 15 seconds a background task coalesces changes into an atomic asynchronous snapshot of the recent rows; the larger hourly history is written at most once a minute (before 0.4.89 both were rewritten every second). Readers are served from memory, so the coarser cadence only widens the window that a crash can lose. Only one write is in flight; a slow write cannot create an unbounded queue. Storage/validation failure does not throw into forwarding or streaming. Data since the last snapshot can be lost on a crash. Failed writes increment a counter, without logging exception text; the next changed snapshot can try again. Disposal flushes the bounded snapshot. A periodic pass removes expired rows even without new traffic. Abandoned temporary files are removed at initialization and after failed writes. Filesystem refusal can prevent deletion or replacement; the failure counter reports that limitation and routing continues. Retention enforcement resumes when storage permits it.

The response declares `coverage=retained-events-only`, oldest retained timestamp, row/time caps, `truncated`, eviction and storage-failure counts since process start. Counts restart with the plugin process. Minute aggregates cover only retained events in the trailing hour: `logicalRequests` counts `request` events, `attempts` counts `attempt` events, and upstream 429, locally formed held 429 and upstream 403 holds have separate counters. Missing/evicted events make these lower bounds, not complete traffic rates. Raw per-token/chunk events are not emitted. Inspect per-record identity/provider fields to attribute repeated requests within this bounded sample; absence of a record is not evidence of absence of traffic.

The feature observes naturally occurring traffic. It requires no model smoke call, canary, quota refresh or account change. Install through normal accepted publication and a coordinated idle-only update; never hotpatch a running pool.

## Codex quota-header evidence (0.4.41)

Codex `upstream` events may additionally contain `codexQuota`, observed at the existing response-header/adapter boundary. No extra provider request is made. `primary` and `secondary` are fixed five-element tuples in this order: `used-percent`, `window-minutes`, `reset-at`, `reset-after-seconds`, `over-limit`, for the respective `x-codex-<slot>-` header prefix. Numeric fields are finite numbers within the safe integer magnitude; boolean fields are case-insensitive exact true/false. Missing, empty and unrepresentable values become the fixed strings `missing`, `empty`, `invalid`. Zero and negative finite numbers remain numbers: recording them does not declare them valid quota evidence. Arbitrary invalid strings and all other headers are discarded.

`priorUsage` records the existing complete/partial usage proof before the adapter call: observation time, signed age in milliseconds, primary/secondary states and allowed/limitReached flags; null means no proof existed. A future observation has negative age, not fresh proof. `priorDurations` lists primary/secondary durations before merging (null if unavailable). `evidencePreserved` reports whether that same proof survives the actual adapter call. These are diagnostic facts, not another validity evaluator; numeric fields and states do not authorize requests or imply fresh budget readiness. A missing diagnostic can mean an older record or isolated collection failure. Existing journal identity, retention, size, coverage and failure limits apply unchanged. Read only the target account/time when investigating; the journal cannot recover prior raw header values.

## Shared account admission (0.4.45)

`maxConcurrentRequestsPerAccount` is a server setting, default **2**, valid integers
1–32. It applies independently to each selected account and to every provider's
forwarded inference/RPC route, across native BB hosts and issued external clients.
It limits requests, not open threads. A slot remains occupied through stream end,
cancel or error, not merely until response headers arrive. Quota collectors and
OAuth calls retain their existing separate coalescing/ownership; they do not use
these inference slots or generate inference pressure observations.

Additional requests enter a FIFO admission queue, bounded to 64 waiting requests
per account and 1,024 across the server. Capacity and cooldown waits have a shared
15-minute deadline; disconnect or pool stop cancels waiting requests. Overflow or
deadline returns HTTP 503 with `POOL_QUEUE_FULL` or `POOL_QUEUE_TIMEOUT`, never a
fabricated upstream 429. Existing active streams drain under the normal stop
contract. Lowering the limit does not interrupt existing streams.

A generic upstream 429 sets an account cooldown from Retry-After. Header/usage
merges cannot shorten any still-active persisted cooldown, including a late 200
from an already-running request. Dispatch rechecks cooldown and current account,
project and purpose eligibility after asynchronous network guards and account
snapshot acquisition. Session affinity stays on its account. Unbound requests
may use another already-authorized eligible account under existing routing;
family-specific quota rejections retain their existing quota/reset behavior.
No new account is enabled or opted into any workload.

### Load-aware placement (0.4.89)

With the `balanced` strategy the pool no longer queues a request behind a full account while another account that the same caller may already use can start it now. "Full" means the account's slots are taken, counting requests that are running, waiting, or already placed on the account but not yet in its queue; a simultaneous burst therefore spreads over the free slots of all allowed accounts instead of piling onto the first one.

- Among accounts of the preferred tier a free one is chosen first; the existing quota balance decides between free accounts. When none is free the request waits on the shortest line of the preferred tier.
- When every preferred account is busy, the nearest less preferred tier that can start the request now is used (for example a reserve account of the same project). Project access, purpose opt-in, schedules, quota thresholds and reserve caps are evaluated exactly as before: only accounts that were already eligible for this request are considered.
- A warm conversation keeps its account. It is moved for a single request only when that account is full and another one can start now; the binding is kept, so later requests return to it. A detour costs the prompt cache of that request on the other account.
- Load alone never moves a pinned conversation away from its eligible home account. When home is ineligible, ordinary selection may use another eligible account with that account's own route. Unassigned conversations retain load-aware placement and always use the selected account's current binding.
- A waiting request stays in its queue when another account frees up. A hold alone cannot trigger busy overflow. On a subsequent request, a confirmed assigned-route 429 can allow automatic placement on another eligible account using the same exit. See [account egress](account-egress.md).

### Token counting lane (0.4.90)

`POST /v1/messages/count_tokens` produces no inference, and Claude clients send it in bursts of dozens when a session starts or resumes. On the inference lane those bursts occupied request slots, were spaced like inference starts and delayed the first real request; many were cancelled by the client before they were sent. They now use the auxiliary admission lane that Cursor control calls already use: bounded by the same per-account limit, still subject to provider holds and network policy, but outside start pacing, the inference slots and the load used for placement. Journal and history rows are unchanged, so request counts still include them.

`busyOverflow` (default `true`) turns this off: `bb pool config set busyOverflow false` restores the former placement without a reload. The `sequential` strategy is unchanged.

`status` adds per-account `queuedRequests` and `concurrencyLimit`. The settings UI
shows current active/queued requests by provider and edits the shared account
limit. `observations` returns only the last 100 rows plus aggregates over **all
retained rows**: provider and account attempts, upstream 429s, account peak active
requests, and provider queue waits/failures. `totalRetainedRows` and
`rowsTruncated` distinguish the returned page from retention eviction.
`attempt` events mark actual dispatch; `queue-wait` records a completed wait or
queue refusal. These remain lower bounds over the disclosed retained interval,
not permanent usage accounting. Local queue refusals, upstream failures and
historical local-held 429 records are separate.

Two concurrent requests is a conservative initial operator setting, not a
published provider guarantee. Concurrency alone cannot prevent variable provider
request/token limits or shared subscription consumption outside this server.
Respect provider cooldowns and observe natural traffic before adjusting it.


## Bounded hourly traffic history (0.4.48)

`bb pool history --json` inspects independently persisted hourly counters for up to
fourteen days. The existing `observations` output includes a compact `history` summary across all retained buckets; the
short event ring remains unchanged. Both commands are local authorized inspection,
not new public endpoints. No provider, quota or model calls are made.

Each aggregate groups hour, provider and selected account UUID (or null before
selection). Client and project fields remain null in the existing file format;
loading older snapshots merges these dimensions, summing counters and retaining
maximum pressure timestamps and concurrency. The short event ring retains its
existing detail. No prompts, response bodies, credentials or conversation IDs
are persisted in history. The bounds are 65,536 rows and 64 MiB: 128 account
series plus ten provider request series for 336 hours use 46,368 rows, leaving
more than 25% spare capacity. Higher account/provider cardinality remains bounded
and reports dropped events and evicted buckets. Pool status reports retained rows
and limits. This is a service limit, not a routing setting.

`requests` counts logical starts and therefore belongs to the null-account row.
`firstDispatches` counts the first actual upstream dispatch assigned to an account;
`attempts` includes retries and failover dispatches. Do not sum attempts as unique
requests or assign pre-selection refusals to an account. Upstream responses, 429,
401/403 and 5xx are counted only at upstream header events; pool-local held 429,
queue waits/refusals and completed/canceled/error stream lifetimes are separate.
Hold/result events do not count a second upstream failure. Latest 429/auth/queue
failure timestamps support the existing observer even after raw-event eviction.
Stream duration sums are recorded in the hour in which the stream ends, and may
include concurrent streams or ones begun earlier: they are not wall-clock busy
percentages. The account peak is an observed dispatch/header count, not a provider
limit. Missing ended streams after a process crash cannot be reconstructed.

The file cap is 64 MiB / 65,536 aggregate buckets, in addition to the existing raw
2 MiB / 2,048-event ring. At cardinality capacity the oldest hour is evicted as a
group for new hours; within a full single hour new keys are omitted while existing
keys continue counting. `capacityEvictedBuckets`, `capacityDroppedEvents` and
`truncated` disclose these limits. Hour buckets expire entirely after fourteen
days (the boundary may shorten coverage by less than an hour). There is no
append-only log or per-request file. One temporary atomic replacement adds at most
another 64 MiB. The containing directory is 0700 and files are 0600. Temporary files
are removed at startup or failed writes. Expiry runs on the journal's existing
background tick even with no traffic. Filesystem refusal may prevent replacement
or deletion; it increments the isolated history failure counter, never blocks or
fails forwarding. A single asynchronous write per file coalesces changes; failed
history writes retry on the next tick. No new service, timer or scheduler is added.

History starts on this version's installation and survives ordinary restarts; it
is never inferred from the truncated legacy ring. `startedAt`, `observedAt`, caps,
omission counters and `storageFailuresSinceStart` must accompany any report.
Unavailable/corrupt storage resets the new in-memory start boundary and reports
failure; crashes can lose the last coalesced snapshot. This is operational traffic
coverage through this pool's existing forward seam, not complete subscription
accounting or proof about independent applications. It cannot quantify ban risk.
Actual 429/auth/queue failures are reasons to investigate under existing policy,
not authorization to disable, reroute or rotate an account automatically.


History transport is paginated independently from storage. `bb pool history
--offset 0 --limit 100 --json` returns at most 100 detail rows by default; `limit`
is a strict integer 1–200 and `offset` is 0–65,536. `totalRows`, `offset`, `limit`,
`nextOffset` and `rowsTruncated` describe the page, separately from the persistent
capacity-omission flag `truncated`. Follow `nextOffset` until null. Rows sort by
hour then full aggregate key. Pages are live, not an immutable export: each has
its own `observedAt`; concurrent new keys, expiry or capacity eviction can shift
offsets. A coherent static export requires a quiet interval or repeating a read,
not assuming transactional pagination. Machine label lookup is limited to the
returned page; overlong labels become null instead of unbounded strings.

`observations.history.providers` contains fixed-provider totals across ALL retained
buckets. Its `recentPressure` has at most one row per provider and the maximum
actual timestamps of upstream 429, upstream auth errors and queue failures over
ALL buckets, never just the first page. It has no detail `rows` array. The existing
monitor uses these actual latest timestamps within its recent observation window;
large counts alone cannot make stale failures current. Output remains below the
BB one-MiB CLI limit at admitted capacity; persisted data limits remain unchanged.


## Causes of refusals (0.4.212)

`refusals.json` lies beside `recent.json` and is read by `bb pool refusals`. It is separate from the
events above, which did not change. One row is one caller and one cause within one stop; a repeated
refusal raises its `count` and replaces its numbers with the newest ones. A caller is a BB chat, or for
Autopilot, issued keys and plugins without a chat the same `clientHash` as above.

A refusal of Pooler is recognized by its `x-bb-pool-error` header. The share, the threshold, the step and
the opening time are the values from which the text of the refusal is made. A 429 of the provider is
recorded after its body has gone to the client, with the number from `error.code` or `code`. A 429 that
Pooler answers by trying another account is not a refusal.

Rows are kept in memory and written with the hourly history, so a request performs no disk I/O. The file is
limited to 30 days, 4,096 rows and 8 MiB, with mode 0600. A damaged file is replaced by an empty record. Any failure
raises `failuresSinceStart` and does not reach the request. Earlier versions do not read this file.

## Codex token counts and the prompt cache (0.4.172)

`bb pool history --json` has a `codexUsage` part: how many input, cached, output and reasoning tokens the
answers of Codex reported, by hour, account and key. BB on its own machines is counted the same way as an
issued key, so both can be compared. The counts are read from the `usage` of the finished answer while it
passes through. The answer is neither delayed nor changed.

- `rows` are hours. Each names the account, the hash of the machine or key, the kind of request (`responses`,
  `compact` or `models`), the model, the mode (`effort`), the speed (`tier`) and the version of Codex.
  `withoutUsage` counts answers that reported no tokens, for example because they were interrupted.
- `day` sums up the last 24 hours by account, by key and by key on each account. `cachedShare` is the share of
  the input that came from the cache, `averageInputTokens` is the input of one answer. Both are `null` when no
  answer reported its tokens: not measured is not zero.
- `clients` names the machines and keys behind the hashes. An issued key is `external_<name>`.

`--offset` and `--limit` apply to these rows too, with their own `nextOffset`. `bb pool client limits <name>`
shows the last 24 hours of one key as `usage.codexLast24h`, and the card of a Codex account shows them for the
account, for BB and for each key.

No text, session, thread, address or key is stored. The caller chooses the model, mode, speed and version, so
they must be short identifiers, and one key gets at most 16 combinations an hour on an account. The rest is
counted in one row without names (`overflow`). The counts are kept for 14 days in a file of their own,
`codex-usage.json`, with at most 16,384 rows. An older version of Pooler ignores this file and keeps the rest
of the history.

Since the same version reads of a model list are not among `requests` and `attempts`. They are counted in
`catalogRequests`, `catalogAttempts` and `catalogErrors`. Their refusals (401, 403, 429, 5xx) still count for
the account. `catalogSplitStartedAt` says from when. Hours before it have both together.

## Claude service-error continuity and authorization refresh evidence (0.4.49)

A Claude HTTP 503 received before a successful response is returned is passed back
to the client, preserving Retry-After and the selected session account. It does
not trigger cross-account fallback or successful affinity rebinding. This applies
to cold sessions too. There is no new retry loop: existing client retries pass
through the same shared concurrency, start pacing and account hold checks. Other
providers and other HTTP statuses retain their existing routing behavior. A
successful stream is never replayed on another account by this forwarding loop;
a client retry after a stream error is a new operation. Explicit account policy
changes or authorization failures can still change eligibility.

The raw journal adds `account-switch` with `switchOutcome=dispatched|accepted`.
Dispatched means a different account is actually about to send within the same
logical operation, not merely selected or waiting for admission. Accepted means
that switched attempt returned successful headers and its routing acceptance ran;
it does not guarantee that a concurrent change allowed a binding write or that
the stream completed. Requests begun directly on another account are not counted
as within-request switches. These events do not reconstruct cross-request changes.

`auth-refresh` is recorded once by the existing single owner of a refresh flight,
not once per coalesced waiter. It is emitted only if the adapter entered the
outbound fetch pipeline; a guard/transport failure can precede an HTTP response,
leaving status null. A fresh cached token or a backoff refusal without a new fetch
produces no refresh event. Outcomes are `succeeded`, `transient-failed`,
`reauth-required` and `failed` (unexpected parsing/other error). Successful means
the adapter accepted its refresh result, not that subsequent inference succeeds.
Provider and account identity are known; client, project and thread are null
because the refresh can be shared with quota collection or several callers.
Only the existing fixed OAuth code allowlist is retained. No token, token hash,
response body, URL or error description is recorded. A rejected refresh does not
establish account enforcement or the cause of a logout.

History adds `upstream503` (a subset of `upstream5xx`), `accountSwitches`,
`accountSwitchSuccesses`, `authRefreshes`, `authRefreshSucceeded`,
`authRefreshTransient`, `authRefreshRejected` and `authRefreshFailed`.
`lastUpstream503At` and `lastAuthRefreshFailureAt` are included in the compact
ALL-retained pressure summary. Authorization-operation counters are independent
of inference starts/attempts and have no client binding. Existing forward-event
coverage remains limited to that seam; refresh events additionally cover the
single-owner refresh path. Older snapshots load these new fields as zero, with
`extendedCountersStartedAt` marking their newer coverage boundary; zeros are not
historical proof of no errors. No backfill, expiry extension, additional file,
scheduler or logging service is added. Existing storage/CLI bounds and isolated
failure handling apply. These are operational facts, not an account risk score or
permission to disable, rotate, relogin or reassign an account.

### Event loop stalls

Every ten seconds a diagnostic window is reset. A maximum delay of at least
1000 ms emits one `Account Pooler event loop delay` warning with numeric fields:
`maxDelayMs`, `p99DelayMs` (histogram sampled at 20 ms), `windowMs` (actual
monotonic elapsed time), `utilization` (event loop active fraction over that
window), `maxGcPauseMs`, `heapUsedMb`, `rssMb`, and `inFlight` (pool requests).
The timer is unreferenced and all observers are stopped on disposal.
A diagnostic source failure stops diagnostics without affecting requests.

High delay with utilization near 1 suggests synchronous work or garbage
collection; compare the maximum GC pause. High delay with low utilization
suggests the process did not receive CPU time (VM freeze or steal).
These are clues, not proof: external descheduling during an active callback and
synchronous I/O can also count as active time. Independent host scheduling
telemetry and process CPU deltas are needed to distinguish those cases.


## Codex Responses overload

For HTTP 200 Responses, Pooler inspects bounded SSE frames even when
Content-Type is missing. Only eligible replay candidates wait for a
terminal decision. Observation continues after the first bytes are forwarded.
The stream-end observation retains HTTP 200, sets outcome to error, and
records the first allowlisted `codexSseOverload` code
(`server_is_overloaded` or `service_unavailable_error`). Hourly history counts
it once in `codexSseOverloads` and `streamErrors`, not in HTTP 503 or 5xx.

The optional hourly `codexOverloads` array breaks down this same count by
allowlisted request model and code. History v1 retains up to eight models per
account-hour and 4,096 detail entries overall. Existing entries continue
counting at capacity. Expiry and bucket eviction free their slots. If a
snapshot would exceed 64 MiB, optional details are discarded first. Legacy
totals and unknown models remain unattributed. The journal never replays
the event ring into history. See [diagnostics](diagnostics.md) for period
totals and omitted counts.

A recognized overload counts once per upstream attempt, even if replay
is disabled or an unknown prelude prevents it. Generated output makes it a
late failure. Cancellation is neutral. The opening attempt records
`breaker=open` on `stream-end` with its account ID. A fresh eligible internal
turn diverted by the circuit records `breaker=reserve` on the first
`attempt` with the reserve account ID before sending the POST. Scoped
requests stay on their route. See [retry policy](external-clients.md#optional-codex-responses-overload-retry).
