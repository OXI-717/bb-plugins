---
name: automation-catalog
description: Inspect the unified automation inventory, source freshness and execution history across schedulers in BB.
---

Use `bb automation-catalog list --json` to inspect up to 100 entries and the total count.
`truncated: true` means that more entries follow. Never conclude from such an answer that an
entry is absent. Narrow it with `--project <id>` or `--source <id>`, page with `--offset <n>`,
or read the complete inventory with the RPC below. `total` counts the entries after the filters.
Use `bb automation-catalog detail <key> --offset 0 --json` for 25 history records.
The panel search accepts prompt text or a target thread ID/URL as well as names.
For connected BB tasks it reads current definitions on demand with catalog_search
(query string, 2–2000 characters). Results include matching catalog keys and short
excerpts; unavailable text coverage is reported. It invokes no models. Metadata
search remains available for external sources; their prompt text is not indexed.
The catalog_definition RPC (key) shows the current prompt and target thread for
agent tasks and literal `bb thread tell` relay scripts. It does not execute scripts.
Relay .md/.txt message files must be inside the resolved script working directory
and at most 64 KiB. Unsupported/dynamic scripts are reported as such.
The detail panel separates the scheduling host from the target agent host, links
to the target thread and native BB schedule, and copies a direct catalog link.
Prompt text is not persisted in shared catalog snapshots. Search uses a 30-second
in-memory cache; “Update BB” (“Обновить BB”) invalidates it. Sending a prompt successfully is not
proof that the receiving agent completed its work.
For the complete inventory, and for any comparison with another list, use `bb plugin rpc call automation-catalog catalog_list --json`.

The plugin displays observations. Connected BB tasks can be managed through catalog_manage_bb; external tasks remain owned by their original schedulers.
A source's declared state is distinct from its observed live state. Missing times and outcomes must not be inferred.
A stale or failed source retains its last successful inventory; do not treat this as fresh evidence.

Collectors are optional Python scripts in this package. Local collection requires an explicit selection file.
Never scan and publish every local job by default. Do not include private metadata or results without authorization.
Publish a validated snapshot with `bb plugin rpc call automation-catalog catalog_publish --input-file snapshot.json --json`.
Connection settings, snapshots, logs and credentials belong outside the source repository.

Before using the agent composer, configure a live parent discussion thread in the plugin's
settings, or run `bb plugin config automation-catalog set parentThreadId <thread-id>`.
New discussions are children of this thread and have an editable descriptive title.
For a locally managed BB automation the composer seeds its project; otherwise it seeds
the parent's project. The user can explicitly choose a different project before submitting.
The plugin preserves that choice, model, workspace and scheduled send time.
Opening a draft never starts a thread or invokes a model. An unavailable or archived parent
blocks submission rather than creating an orphan. Existing automation discussions carry
their catalog task key in the plugin's thread metadata.

For a locally managed BB automation, the history row's “Open the result” (“Открыть результат”) reads
that exact run from BB on demand (up to the 200 latest retained runs). Only status,
output availability and native navigation are returned to the panel; raw stdout and
stderr stay server-side and are not added to catalog snapshots or storage. Agent
runs open their corresponding thread. Script output opens in the native BB history,
where the user selects the matching timestamp (BB has no per-run deep link). External and deleted tasks retain their existing source-specific paths.
Local launchd collection distinguishes explicit disabled overrides from an
unloaded or inaccessible service; an inaccessible override database does not imply
that a task is disabled.

Collectors accept `--host-prefix` for project-qualified display names. Snapshots
may carry `hostLabel`; raw `host` remains the scheduler identity. Display labels
appear in cards and host filters and are searchable without rewriting run keys.

The overview’s “Review problems” (“Разобрать проблемы”) button opens a parent-bound draft for problem diagnosis and cleanup, without starting an agent. It respects search/source/host/project/scope filters across all status sections and pages. The draft includes at most 40 metadata records and asks the agent to re-read the current inventory before changes; an intentional pause alone is not a cleanup reason. Model and project remain editable before submission.

The triage button and attention section select exactly the same unresolved execution incidents. Unknown state and missing entries have separate sections. Source freshness is displayed separately. Age alone never resolves a failure. Verified one-off systemd executions are retained evidence: they stay in the executions section with their outcome and never join the attention list or the triage draft; only their evidence-queue overflow demands attention.

Use catalog_forget_missing with a key object to remove a confirmed missing entry after preserving its history. Do not guess RPC names or edit the database.

The detail UI supports marking a specific incident reviewed with a mandatory evidence note, and undoing that review. The catalog_review RPC accepts key, fingerprint and note (null to undo); the server rejects stale fingerprints. Review survives collector refresh, but a new failed run requires attention again. Review does not claim execution success. Never bulk-review unexplained failures to reduce the count.

## Finish every audit in the durable journal

Every investigated task, including healthy, intentionally disabled, blocked and
unverified tasks, needs its own catalog_audit_append record. A chat reply or
catalog_review incident dismissal is not a substitute. Use its stable catalog key;
read existing entries first with catalog_audit_list to avoid repeating an audit.
The journal is separate from scheduler health. It never proves a run succeeded
merely because the schedule is enabled, a message was queued or a scan was skipped.

Append through the supported RPC:
`bb plugin rpc call automation-catalog catalog_audit_append --input-file audit.json --json`.
Required fields: key, idempotencyKey (unique per audit; reuse unchanged on retry),
outcome (passed/partial/failed/not-run), decision
(keep/disable/delete/replace/defer/delegate/undecided), summary, checks.
Include changes, remaining and evidence (up to 16 references, each at most 1000
characters); passed requires evidence. Optional checkedAt is the actual verification
time in epoch milliseconds, not the import time; authorThreadId links the source
thread. Do not include credentials or unnecessary personal payload. Limit each
complete record to 32 KiB. A different payload with the same idempotencyKey is an
error, not an update. Correct a prior conclusion by appending a new record.

Read with catalog_audit_list and an input object containing optional key/query,
offset (default 0), limit (1–50; default 20). The panel has a journal section in
every detail card and a global journal at catalog/audits, including removed tasks.
History retains the identity snapshot after deletion. Native BB pause/resume/delete
performed through this panel and removal of missing cards append action receipts;
actions performed outside the panel still need an explicit audit record. Action
receipts describe settings changes and do not claim execution acceptance. Unknown
keys without a current card or previous journal record are rejected.
