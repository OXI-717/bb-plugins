# Explicit registry and observed inventory

The existing `catalog_sync.py` cycle may specify `auditConfig`, an absolute local
configuration file path. This adds one model-free comparison to that cycle; it
does not create another scheduler. Never alter recovery, cleanup or intentional
holds merely to standardize display names.

Identity is the tuple host + scheduler + scope + unit/native ID. Technical IDs
remain unchanged. Human display names should follow `OXI · purpose · machine`.
Registry records require name, owner, project, purpose, source, limits, stop and
rollback. Schedule, observed state and execution history come from the source;
absence is unknown, not success. Long-running services have no invented schedule.

Configuration contains `host`, `hosts` (expected host IDs), `sourceId`, `name`,
`owner`, `staleAfterMs`, `registry`, `sources` (expected catalog source IDs), and
optional `inventoryFiles` mapping remote host IDs to protected local metadata
snapshots produced by `catalog_inventory.py`. Each snapshot needs `observedAt`.
A missing file, permission error or expired snapshot produces coverage findings.
Do not pretend one host's output belongs to another.

Each registry object has host, scheduler, scope, unit and the required metadata
above. `exclusions` must specify host, scheduler, scope, nonempty reason and exact
`units` or explicit `prefixes`. Use package/vendor-owned policy only for verified
OS entries; never exclude an entire scheduler or arbitrary application jobs.
Review the exclusion counts with the inventory. Configuration and real host
inventories belong outside the public source repository.

Set `transientOnly: true` on a scoped `systemd` exclusion for one-off services.
A matching service must have positive systemd evidence of a loaded transient
invocation with no restart policy or trigger and a valid invocation ID.
Persistent, restarting, timer-triggered and metadata-missing services remain
subject to registry checks. Registry entries take precedence. The exclusion
also drops matching saved execution cards and their pending run evidence without
emitting a recovery event. Omitted cards disappear from catalog listings and
their published run history is retained. Cards with execution evidence overflow
remain visible for operator reconciliation.

The comparison publishes blocked cards through existing `catalog_publish`.
Stable finding IDs allow the owner to revisit the same card. No raw commands,
environment, journal messages or credentials are published. The initial event
and bounded reminders appear in ordinary catalog history. `reminderMs` defaults
to one day, `maxEventsPerCycle` defaults to 20, and `resolvedRetentionMs`
defaults to 30 days (resolved cards older than this bound with no pending
execution evidence are pruned from `audit-state.json` and omitted from
`source.taskIds` so the snapshot stays within the 2,000-card ceiling, while
their published run history remains in SQLite and a re-occurring finding reopens
the same stable card ID). Unchanged findings retain the card
without producing a new event on every poll. Dedup state advances only after
publication acknowledgement. Unknown coverage never resolves old findings.
Recovery is a new observation, not evidence that the underlying job executed.

Stopping unknown jobs is never automatic. The registry's `stop` and `rollback`
identify the original scheduler operation; use the existing catalog action draft
to inspect that source before changing it. Native BB stop remains the supported
native action. Audit results belong in the existing durable per-task journal.

Remote collection may instead use `remoteHosts` (at most two connected BB hosts)
through the official read-only terminal transport. `coverageRequirements` maps
host IDs to required scheduler/scope pairs. Missing required pairs, malformed or
empty coverage do not establish recovery. `hostAliases` maps legacy display host
names for comparison only, without rewriting persisted catalog identities.

The collector's optional `--metadata-registry` applies that same explicit registry
to display names, ownership and the purpose/source/limits/stop/rollback text. It
never modifies technical IDs, state, schedules or native job definitions. Entries
without the necessary metadata remain visible compliance findings.

Selected systemd sources also accept standalone `.service` identities. An active
long-running service has no invented schedule or next run. A selected timer and
its companion service form one card; selecting both separately is rejected.

## Required entries

Set `expectedPresent: true` for a registry entry whose definition must continue to
exist. Existing records are unchanged unless opted in. Disabled definitions
still count as present. Use stable definitions, and remove the opt-in when
retiring one intentionally.

For OS jobs the exact host/scheduler/scope must have a fresh successful
inventory. For launchd, persistent definitions in the configured inventory
directories are the expected entries. For native BB records, set
`bbInventorySource` to the ID of the authoritative BB inventory, include it in
`sources`, and use the native project ID as the registry scope. Presence is
matched in that source by project and automation ID, regardless of whether
the target execution host is currently known.

Missing required entries and failures to read the inventory are separate
findings. Loss of coverage holds an existing missing finding open. A missing
finding cannot open a stop draft for the absent job.

If enabled explicitly with `notifyMissingRequired: true`, the publisher sends
one summary through BB Push Notifications for the missing-required events that
were durably published in a cycle. The same event and reminder limits apply.
The cycle log records gateway acceptance, no channel, or an unconfirmed
attempt. There is no immediate retry after an ambiguous result. A gateway
acknowledgement does not prove the banner was shown on a device.

## Observed native BB entries

By default an observed native BB automation without a registry record remains
an `unregistered` finding even when the authoritative BB inventory already
lists it. Set `bbInventoryCoversObserved: true` to treat a fresh
`bbInventorySource` as the registry of record for observed BB entries: an
automation present in that source (`missing: false`) needs no duplicate
registry row, while an absent, failed or inconsistent one is still reported.
`bbInventorySource` must be configured and listed in `sources`. Entries with
an explicit registry record keep their metadata checks, and required
(`expectedPresent`) records behave exactly as before.

The flag is fail-closed when authoritative data is missing or expired. When
`bbInventorySource` reports a transient refresh error while its `lastSuccessAt`
is still within `staleAfterMs`, compliance keeps one `coverage` finding open
(holding any previously open BB findings unresolved) while continuing to check
observed BB entries against the last successful snapshot (`missing: false`) so
a single blip does not open a false wave of duplicate cards. Once `lastSuccessAt`
expires past `staleAfterMs`, or the source or task payload is unavailable,
deduplication is disabled and observed BB entries produce findings again. A
previous unknown BB card becomes recovered only through fresh error-free
confirmation; losing the authoritative source or the host inventory holds it
open as unresolved instead of closing it.

## Thread bindings

Set `bindingAudit: true` (default `false`) to check which threads the enabled BB
automations of this server depend on. The check runs inside the same audit, reads
only, uses no model and changes nothing. One `binding` card covers one cause:

| Level | Meaning |
| --- | --- |
| `storage` | State lives in `thread-storage/<id>` of an archived or missing thread. The card gives the cleanup date from the auto-archive settings, or says that it is unknown, off or protected. |
| `address` | The target, a variable, the prompt, the working directory or the stored script addresses an archived or missing thread. |
| `role` | Live conductor or orchestrator threads are absent from `bb auto-archive permanent list`. |
| `failing` | At least 20 finished runs in the latest 100, 90% or more of them failed. |
| `reference` | A prompt or script only reads such a thread. The card stays active, without a blocked state or a history event. |

Comments, docstrings, `@thread:` decision links, assertions, examples, directory
labels outside `thread-storage` and defaults replaced by a configured variable are
not bindings. A default counts as replaced only in a real environment read
(`os.environ`, `os.getenv`, `process.env`, `${VAR:-…}`), not in another mapping. Scripts called from the stored script are not followed. Pinned,
`📌`-titled and explicitly kept threads are shown as protected. The permanent mark
and the unarchive count of an archived thread are not readable here, so the removal
date is the earliest one and applies only if the thread is not marked permanent.

Reads happen at most once per `bindingIntervalMs` (default and minimum one hour),
one CLI process at a time within a 75-second budget. Results are kept between
cycles in `binding-cache.json` next to the configuration. A failed or malformed
read is "not checked": earlier cards stay open, also when the ID has moved to another
field, and no new ones appear. Absence of a
thread needs a second confirming read. If the cache is lost, open cards are held
until one complete read; a partial read is never recovery evidence. The cycle log records the status and the
names of failed reads. Switching the option off withdraws the cards without a
recovery event. Cards, cache and state contain only automation IDs, binding places,
variable names, thread IDs and roles, never prompts, scripts or variable values.

Deploy `catalog_bindings.py`, `catalog_audit.py`, `catalog_compliance.py`,
`catalog_collect.py` and `catalog_sync.py` together.

## Failed commands

A failed source command is reported as a known subcommand and a failure class, for
example `bb automation runs: exit 1`, `timeout` or `response too large`. The same
`operation` and `failure` appear in `last-cycle.json` and in the cycle log.
Arguments, identifiers and command output are never included.
