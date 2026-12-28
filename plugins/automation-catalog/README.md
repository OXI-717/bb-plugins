# OXI Automation Catalog

External service cards offer **Prepare to disable**. This opens an editable,
parent-bound request; it does not send the request, start a model or change a
scheduler. The request requires fresh source identity and dependency checks,
reversible source-side disabling and a durable audit. Inventory findings carry
their underlying scheduler identity; coverage-only or missing records cannot be
used as a stop target. Direct BB pause controls remain unchanged.

An independent BB inventory and management-entry plugin. No BB fork or patched desktop application is required.

## Requirements

- BB 0.43.3 or newer (Plugin SDK `>=0.4.104 <0.7.0`) and Node with npm.
- Python 3 for the optional collectors: `launchd` on macOS, `systemd` on Linux.

The catalog starts empty until a collector source is connected. Collecting and viewing never call a model. If a collector fails, the last verified snapshot stays and missing timestamps are marked as unavailable.

From the command line, `bb automation-catalog list` shows up to 100 entries and `bb automation-catalog detail <key>` shows one entry with its run history.

`truncated: true` in the answer of `list` means that more entries follow; a note on stderr says the same. Before you decide that an entry is absent, narrow the list with `--project <id>` or `--source <id>` until `truncated` is false, or read everything with `bb plugin rpc call automation-catalog catalog_list --json`. `--offset <n>` skips entries, and `total` counts them after the filters.

## Use the panel

The table puts blocked tasks and failed executions first. Needs attention includes missing tasks, connection problems, stale data and tasks without live monitoring. Paused schedules have their own view; a previous failure remains visible even when paused. An enabled schedule is not proof of a successful execution.

Verified one-off systemd invocations appear in **One-off runs** instead of the current schedules view. Their run history is retained, and a failed outcome keeps its error state in that section. A one-off outcome is retained evidence, not a recurring or systemic incident: it does not enter **Needs attention**, which keeps real schedule failures, registry and coverage problems actionable. An evidence-queue overflow on a one-off execution still demands attention.

A one-off task that succeeded and then left its source is under **Completed**. **Deleted from the source** keeps recurring tasks and one-off tasks without a known successful run: these can be real losses. **Closed findings** holds the registry warnings that a later check closed. They are not part of **All entries**; a search there shows how many closed findings match and opens them. The number on every section is the number of rows it lists.

Create automation selects personal/team ownership and BB/local/server execution, then opens BB's native composer inside the panel with the corresponding setup request and a separate draft for each destination/ownership. Nothing is executed until the user sends that request. **Review with an agent** and **Set up with an agent** use the same explicit handoff to the original scheduler. Optional local/server integrations require their creation skills or clients to be installed; the agent checks availability.

Every such discussion is a child of the thread named in the **Catalog parent thread** setting. When that setting is empty, or its thread is missing or archived, the main screen warns before any click and offers the plugin's settings page; if opening or sending a discussion fails for that reason, the error offers the same action. Nothing can be launched until a live thread is selected.

The panel is available in Russian and English. It follows the browser language:
Russian for a Russian browser, English for any other. **RU** and **EN** next to the
title change it. The choice is kept in this browser, applies at once and is shared
with the other OXI plugins that have both languages. Requests sent to an agent,
command output and stored records do not depend on the language; names, notes and
journal entries stay as they were written. BB shows the name of the
**Catalog parent thread** setting in Russian: a plugin can give a setting one name only.

Schedules are human-readable with timezone context. Next execution is shown only when supplied by the scheduler. An overdue indication requires a fresh source and a missed supplied next-run time beyond the source freshness window; it is not inferred from incomplete history. Execution history is compact; source observations are distinguished from execution timestamps. Technical data is expandable.

## Development

```sh
npm ci
npm run typecheck
npm test -- src/catalog.test.ts lib/filters.test.ts
bb plugin build .
```

Local installation, when ready: `bb plugin install .`. The panel is at `/plugins/automation-catalog/catalog`.
Release installation:

```sh
bb plugin install git:https://github.com/OXI-717/bb-plugins.git@^0.1.0 --subdirectory plugins/automation-catalog --tag-prefix automation-catalog/
```

Update with `bb plugin update automation-catalog`.

## Connect BB schedules

Run from the package directory, with BB's CLI available:

```sh
python3 scripts/catalog_collect.py bb --source-id bb-local --name 'BB schedules' --host workstation --bb-server http://127.0.0.1:38886 --publish
```

The source URL is read-only. The selected `BB_SERVER_URL` determines the destination instance. Publishing targets the separate `automation-catalog` plugin, never the built-in scheduler. Connect each server with its own source ID.

## Connect selected local jobs

Create a selection JSON file outside this repository, mapping explicit task IDs to display names:

```json
{"gui/501:org.example.daily-report": "Daily report"}
```

Then run `python3 scripts/catalog_collect.py local --source-id workstation --name 'Workstation' --selection /path/to/selection.json --publish`.
The collector does not alter crontab, start jobs or instrument them. Historical results are limited to evidence provided by the source; a launchd observation is not an exact execution timestamp.

## Periodic collection

Run `python3 scripts/catalog_sync.py --config /path/to/config.json` from your existing script scheduler. No model is called. A sample config (store outside Git):

```json
{
  "enabled": true,
  "serverUrl": "http://127.0.0.1:38886",
  "sources": [{
    "id": "bb-local", "name": "BB schedules", "kind": "bb", "intervalSeconds": 300,
    "options": ["--host", "workstation", "--bb-server", "http://127.0.0.1:38886"]
  }]
}
```

Use `python3 scripts/catalog_collect.py --help` for registry and aim-auto options. Those integrations are optional; there are no built-in server addresses or accounts.

## Custom sources

Publish via `bb plugin rpc call automation-catalog catalog_publish --input-file snapshot.json --json`.
The authoritative schemas are in `src/catalog-types.ts`. Each snapshot contains `source`, millisecond `observedAt`, nullable `error`, `tasks` and `runs`. Inventory is complete per source; run history is incremental and deduplicated. Maximums are 2,000 tasks, 5,000 runs and 4 MB per snapshot. Failed snapshots have empty task/run arrays and preserve previous data. Older snapshots are rejected. Use stable IDs and null for unknown timestamps.

Storage belongs to the plugin. Existing built-in automation definitions are never written. Sources are collected only when explicitly configured; viewing the panel never polls external hosts. Filter choices stay in the current browser tab.

## Privacy and license

The repository contains only code and synthetic fixtures. Hostnames, selection files, snapshots and execution output can be private: keep them in local configuration and BB storage. Run output is excluded by default where supported. BB access controls govern who can see the catalog. `--include-private-metadata` explicitly includes private registry entries; the collector does not verify destination access. Use it only when every reader of the destination BB instance is authorized. BB collection includes the connected instance’s inventory and run status/skip reasons; it does not copy agent prompts or full execution output.

MIT; derived catalog code and vendored UI retain BB's upstream attribution in the repository license and notices.

### Model and project transparency

Rows show the configured agent model and project association. BB agent metadata is projected by both scheduled collection and manual refresh; prompts and scripts are excluded. For existing-thread automation targets, the thread's settings control execution, so the catalog explicitly labels the stored model as configuration rather than proof of the effective model. Locally managed targets offer navigation to the thread. Historical model usage, token spend and models invoked inside scripts are not inferred.

The project selector includes unlinked tasks. An external project name without a BB project ID is shown as external/unlinked; the catalog's discussion parent does not imply execution ownership. Built-in Personal is labelled separately from ordinary projects called Personal. Legacy snapshots with no agent metadata remain readable and show that model calls have not been verified.

### Durable audit and decision journal

Each detail card contains **Check & decision history**. The **Audit log**
button opens a searchable, paginated archive at
`/plugins/automation-catalog/catalog/audits`. Records preserve the task identity,
actual check time, recording time, outcome, checks, changes, decision, remaining
work, evidence references and optional audit thread. Removing a task or a missing
catalog card retains this journal. Corrections append a new entry rather than
rewriting history. A journal entry does not change scheduler state or dismiss an
incident. Pause/resume/delete through the panel also records the confirmed action,
explicitly without claiming that execution passed. External scheduler actions and
native CLI changes require an explicit audit entry.

Agents finish each audit with the supported RPC (see the installed skill):

```json
{
  "key": "ext_example",
  "idempotencyKey": "inspection-example-1",
  "outcome": "partial",
  "decision": "defer",
  "summary": "Inputs checked; execution awaits access",
  "checks": "Read the current definition and verified required files",
  "changes": "No scheduler changes",
  "remaining": "Verify execution after access is available",
  "evidence": ["https://example.com/audit-receipt"]
}
```

```sh
bb plugin rpc call automation-catalog catalog_audit_append --input-file audit.json --json
bb plugin rpc call automation-catalog catalog_audit_list --input-file audit-query.json --json
```

For the list call, `audit-query.json` may contain `{"key":"ext_example","limit":20}`.
Reuse the same idempotency key and payload after an uncertain response; a changed
payload with that key is rejected. Passed checks require evidence. Records are
bounded to 32 KiB and 16 evidence references. Keep credentials and personal message
contents out of notes; the journal has the same access boundary as the catalog.

### Archive a one-time source

When a test or one-time inventory is complete, archive its stale source in the
catalog. This retains its records and history and stops asking for a refresh.
The panel shows its records under **Source archive**.

Read the exact source ID and current `checkedAt` from `catalog_list`, then pass
`{"sourceId":"example-inspection","checkedAt":1700000000000,"archived":true}`
to `bb plugin rpc call automation-catalog catalog_set_source_archived --input-file request.json --json`.
Use `archived:false` to restore. The operation refuses fresh sources and locally
managed BB sources. A new publication automatically restores visibility.
Archiving a source changes the catalog only. The source's scheduler and publisher
are managed through their own tools.

### Selected Linux systemd timers

`catalog_collect.py systemd` reads only an explicit selection, for example:

```json
{"system:example-cleanup.timer": {"name": "Expired test data", "service": "example-cleanup.service", "projectId": "example-project"}}
```

Use `--selection selection.json --source-id linux-systemd --name 'Linux timers'`
and optionally `--publish`. `user:` selects the current user manager; `system:`
selects the system manager. Wildcards and arbitrary commands are rejected.
Timer enabled/active state and next firing are separate from service execution.
The latest retained service invocation supplies start/end, result and exit status;
repeated snapshots preserve distinct invocation identities in catalog history.
Earlier invocations between collections may be unavailable. Timer enablement alone
never establishes execution success. All systemctl timestamps are requested in UTC.

The systemd collector reads unit properties via `systemctl show` only; it does not
query the systemd journal or export log lines or cleanup counters.
The collector never invokes sudo, changes unit permissions or starts a service.

The inventory audit also reads a bounded property allowlist for loaded services.
An unregistered service becomes a one-off execution only with matching `Id`,
`LoadState=loaded`, `Transient=yes`, `Restart=no`, empty `TriggeredBy`, a valid
`InvocationID` and a UTC start timestamp. Names and prefixes never classify it.
The existing catalog key and earlier findings remain in history. The optional
`executionId` binds its displayed result to the exact systemd invocation, so a
later registry observation cannot replace that result. A retained failure stays
failed when the unit disappears; disappearance never creates a successful run.
Missing metadata keeps the previous registry checks. Registered and required
jobs still follow their registry rules. Remote inventory exports carry the same
allowlist; older exports remain unclassified. No commands, environment values or
journal output are exported. A service exit code proves only its service result;
it does not identify a provider, session, controller transition or launch failure.

For periodic refresh, add `kind: "systemd"` with `--selection` in `options` to the
existing `catalog_sync.py` configuration. Keep settings, selections and snapshots
outside the source checkout. If a host has no publisher, an explicitly configured
script task may invoke that same synchronizer; do not create a second schedule for
the underlying cleanup. The synchronizer respects `enabled: false`.

Inventory comparison omits inert `not-found inactive dead` dependency references when no unit
file backs them. Real transient units and error-state units remain visible. Empty
launchd uninstall placeholders without Label, Program or ProgramArguments are not
jobs; executable but incomplete definitions still require investigation. Exact
application/package exclusions and registered local jobs remain operator-reviewed
registry data, never a blanket prefix inferred from a friendly display name.
An explicit complete registry entry or scoped exclusion resolves a prior unknown
identity even during a host outage. This is recorded as a registry decision,
separately from runtime recovery; the outage remains visible. Unclassified jobs
and incomplete registry entries retain their prior finding during lost coverage.
When a plist symlink target is missing, discovery reads the entire live launchd
service-label section in that same domain and merges all loaded labels with
readable files. It never infers a missing Label from a filename. Domain failures,
unrecognized output, malformed rows and timeouts retain unknown coverage; no
file or service is changed. Only identity labels leave the collector.
Root crontab identity collection uses only the existing noninteractive read
route (`sudo -n crontab -u root -l`, or direct crontab when already root).
It never prompts for a password, changes sudo policy or exports command bodies.
A denied route remains unknown; a confirmed absent crontab is a successful empty
inventory. Root and current-user scopes stay distinct.

One-off inventory delivery requires the matching catalog backend (0.1.22 or
newer) before the new publisher scripts: older backends reject the new optional
`executionId` field. Release the reviewed package under its immutable
`automation-catalog/v0.1.22` tag and update the plugin through `bb plugin update
 automation-catalog`. Deploy `scripts/catalog_inventory.py` and
`scripts/catalog_compliance.py` together from that same reviewed release into the
existing publisher script directory. Keep its configuration, audit-state file,
lock and timer unchanged. The remote inventory transport embeds the updated
inventory module; no remote service installation is needed. No root runner or
provider upgrade is required.

Before deployment, acquire the publisher's existing `sync.lock` through its
normal maintenance path and save a private pre-update backup of `audit-state.json`
under that same lock. Verify the backup before replacing both scripts. Keep the
backup outside the source tree with the publisher's private configuration. Do not
change the timer or bypass an operator lock. After deployment, preserve the
post-update state/outbox and published card/run evidence before any rollback.
Old collector scripts cannot consume an execution-aware state: they can fabricate
recovery events for disappeared executions. Roll back only to a compatible reader,
or restore the verified pre-update state backup together with the old scripts,
under the same lock, retaining a separate copy of all post-update evidence.
Keep the backend capable of reading stored `executionId` values; do not downgrade
to a backend that rejects those existing records. Never delete cards or run history
to make an older reader work. If the required backup or compatibility proof is
unavailable, stop the rollback and retain the evidence.

A missed running observation becomes unknown rather than a current running job.
An already observed terminal result remains pending under the event budget until
published, including when the service disappears or the source loses access.
Missing metadata retains the last positively established classification and exact
terminal result; affirmative properties identifying a persistent/triggered unit
restore registry checking. Required registry jobs always retain precedence.

Deferred execution evidence is an outbox keyed by InvocationID, separate from the
last unit classification. A newer invocation or an affirmative transition to a
persistent unit cannot replace an unacknowledged result. A terminal result for
one invocation survives later incomplete observations. The outbox holds at most
16 invocations per identity; only already acknowledged entries can be evicted.
Exhaustion is a persistent visible blocked/overflow state requiring reconciliation,
never a successful or complete history. Publication still obeys the shared event
budget, and advances the outbox only after the existing publication acknowledgement.

Remote inventory transport requires publisher scripts from 0.1.23 or newer.
`catalog_remote_inventory.py` compresses the exact bytes of its sibling inventory
module, includes their SHA-256, and checks the complete shell command against
both 10,000 characters and 10,000 UTF-8 bytes before creating a terminal. Source
size is bounded to 64 KiB. The isolated remote Python process uses only stdlib,
bounded decompression and digest verification before compiling those same bytes;
there is no separate Mac collector body or persistent remote file installation.
Oversized or invalid payloads fail before terminal creation; failed remote reads
remain unavailable coverage. Each read owns one short-lived terminal and closes
it through the existing BB transport. Service commands/environment are not read
or exported.

Release and deliver the immutable `automation-catalog/v0.1.23` tag. Update the
plugin normally, then deploy `catalog_remote_inventory.py`, `catalog_inventory.py`
and `catalog_compliance.py` together from that same accepted tag under the existing
publisher maintenance/lock path. Preserve configuration, timer, current state,
pre-update backup, post-update execution outbox and published history. This
transport change does not alter the execution-aware state format. Reapplying a
saved execution-aware state requires the matching execution-aware reader; any
rollback to pre-0.1.22 scripts still requires the compatible pre-update backup
and separate preservation of post-update evidence described above.

## Works well with

- [OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects): project issues, repositories and automation follow-ups together.
- [OXI Session Tree](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-thread-list): monitoring and automation threads grouped by project and machine.
- [OXI Federation](https://github.com/OXI-717/bb-plugins/tree/main/plugins/federation-pilot): threads from remote BB servers next to schedules from several hosts.
- [OXI Auto Archive](https://github.com/OXI-717/bb-plugins/tree/main/plugins/auto-archive) (optional): archives quiet branches automatically.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install automation-catalog@oxi-public
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-thread-list@oxi-public
bb plugin install federation-pilot@oxi-public
bb plugin install auto-archive@oxi-public
```
