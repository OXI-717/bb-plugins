# OXI Auto Archive

A tree-aware fork of [bb-plugin-auto-archive](https://github.com/slogsdon/bb-plugin-auto-archive)
0.1.0 by **Shane Logsdon**, released under MIT. The upstream copyright and
license are preserved in [LICENSE](LICENSE). OXI-717 maintains this fork.

Install on BB 0.46.1+ with Plugin SDK 0.6.49+:

```sh
bb plugin install git:https://github.com/OXI-717/bb-plugins.git@semver:auto-archive/:^0.2.1 --subdirectory plugins/auto-archive
bb plugin config auto-archive set dryRun true
bb auto-archive run --dry-run
```

The plugin **starts in dry-run mode**. It previews once on load, then hourly.
Real archiving requires explicitly setting `dryRun` to `false`.
`--dry-run` always forces a preview; a CLI invocation cannot override the safe
setting with a false flag. Preview changes no thread or relationship.

## Policy

Roots are checked hourly after **14 days** of inactivity by default, inclusive. A root is a thread with no
parent, lifecycle owner or hidden-source owner. Activity is the maximum of
`latestAttentionAt` and actual turn start, input acceptance and completion
events across its entire descendant graph. Child turn activity is checked
explicitly because child `latestAttentionAt` can lag. Reading, renaming and
section changes do not count as activity.

Graph edges include `parentThreadId`, `lifecycleOwnerThreadId`, and hidden
forks' `sourceThreadId` (BB archives those with their source). Visible source
references alone do not establish archive ownership. Archived intermediary
nodes are included when following edges to live descendants. Cycles without
a root and dangling ownership references are not automatic candidates.

Pinned threads, names starting with `📌`, and `keepThreadIds` always protect
the thread and its ancestors. Hidden threads also protect their ancestors.
Running, pending, queued work, user interactions and background activity
protect the branch. There is no override to archive pinned or running work.
Unknown activity or workspace status prevents archiving.

The background sweep leaves the pre-install backlog untouched. Each remaining
tree's most recent activity must be at or after the saved installation time.
The timestamp persists across reloads and upgrades. Preview reports
`backlogRoots`: currently quiet roots older than the threshold whose entire
live tree was already inactive before installation, including protected roots.

Permanent metadata protects a thread and its ancestors (📌 protection uses the explicit-or-fallback title); `status` counts live pinned / 📌 prefix / permanent / keepThreadIds / automation target reasons independently from the thread list and metadata without probing events or workspaces (counts may overlap), and reports `plannedBranches` together with `plannedBranchesAt` from the last completed sweep that checked both roots and child branches (or `null` with `plannedBranchesNote` if none has run yet). A sweep without child branches and `prune` do not change that plan.

### Quiet child branches

Once per UTC hour (deduplicated across reloads within the same hour, and serialized so two passes never run concurrently) the sweep also checks branches at depth 3 or deeper (the root has depth 1). The default child threshold is **6 hours** (`childInactivityHours`). Root threads and their 14-day threshold are unchanged. In this child pass, a child thread whose status is `error` waits for the larger of the child threshold and `inactivityDays`, or `errorInactivityHours` instead of `inactivityDays` when it is set (with the same unarchive-grace extension), and holds any ancestor in the pass that would archive it along with the branch. The root pass is unchanged: it still archives a whole quiet tree after `inactivityDays`, even when the child threshold is larger. An active or permanent parent can keep working while its quiet child branch is archived. To preserve a child orchestrator, mark the child itself **Permanent thread**. Each live thread in a child archive must be idle or in error, have a clean workspace or one [confirmed missing](#missing-directories), and pass the protection, activity and unarchive-grace checks. A child archive leaves active work attached. An ambiguous ownership path is skipped. Every live thread in a child branch must have activity at or after installation.

Use `bb auto-archive run --dry-run --list-ids` to see every planned branch ID
grouped by root and child. Regular previews report both counts even when the
detailed lists are truncated. A manual preview can be run at any time.

## Settings

```sh
bb plugin config auto-archive set inactivityDays 14
bb plugin config auto-archive set childMinDepth 3
bb plugin config auto-archive set childInactivityHours 6
# Legacy override (used only when childInactivityHours is unset):
# bb plugin config auto-archive set childInactivityDays 1
# Shorter wait for failed child threads (empty: inactivityDays):
# bb plugin config auto-archive set errorInactivityHours 24
bb plugin config auto-archive set keepThreadIds '["thr_example"]'
bb plugin config auto-archive set detachActiveDescendants false
bb plugin config auto-archive set dryRun true
bb plugin config auto-archive set unarchiveGraceMultiplier 2
bb plugin config auto-archive set enableArchivedFileCleanup false
bb plugin config auto-archive set clearArchivedFilesAfterDays 14
bb plugin config auto-archive set enableAutomatedExportDelete false
bb plugin config auto-archive set exportDeleteAfterDays 30
bb plugin config auto-archive set exportDir /path/to/bb-exports
bb plugin config auto-archive set retentionMaxPerRun 50
bb plugin config auto-archive set activeStorageGraceMinutes 15
bb auto-archive status
```

`keepThreadIds` is a JSON array in a string setting. Invalid settings fail
closed. `childMinDepth` must be an integer of at least 2.
`childInactivityHours` accepts finite numbers from 1 through 876000 (default `6`
when both `childInactivityHours` and `childInactivityDays` are empty).
Precedence for child branch inactivity: explicit `childInactivityHours` wins;
otherwise an explicit legacy `childInactivityDays` (`days * 24` hours) is kept
so existing configurations do not silently change; otherwise the 6-hour default
applies. Any non-empty setting is still validated fail-closed.
`errorInactivityHours` (default empty) takes the same range. It applies only to
threads in `error` in the child pass and never shortens the child threshold.
Root trees still wait for `inactivityDays`.
`childInactivityDays`, `inactivityDays`, `clearArchivedFilesAfterDays`, and
`exportDeleteAfterDays` accept finite numbers from 1 through 36500.
`unarchiveGraceMultiplier` accepts 1 through 10 (default `2`).
`activeStorageGraceMinutes` accepts whole minutes from 1 through 1440
(default `15`).

## Unarchive grace extension

When a thread is returned from archive (`thread.unarchived`), the plugin
increments `unarchiveCount` and records `lastUnarchivedAt` in its thread
metadata (preserving `permanent`). Each unarchive multiplies the thread's
effective inactivity, file-cleanup, and export+delete thresholds by
`unarchiveGraceMultiplier` (capped at 5 extensions / 36500 days), and resets
the inactivity clock from `lastUnarchivedAt` so a freshly unarchived thread is
never re-archived immediately.

## Archived retention & verified export

Both destructive retention actions default to **off** (`false`) so upgrading an
existing installation with `dryRun=false` never deletes files or threads without
explicit opt-in. Always preview first:

```sh
bb auto-archive retention --dry-run --limit 200
```

1. **Archived thread-storage cleanup (`enableArchivedFileCleanup`):** For
   archived, stopped, unprotected threads older than
   `clearArchivedFilesAfterDays`, removes only their local
   `thread-storage/<threadId>` directory on the server host. Conversation
   history in `bb.db` stays intact. Permanent threads (**Permanent thread**),
   pinned threads, `📌`-prefixed threads, `keepThreadIds`, symlinks, and
   remote-host directories are skipped.
2. **Verified automated export + delete (`enableAutomatedExportDelete`):**
   Only archived, stopped, unprotected **automated or child** threads older
   than `exportDeleteAfterDays` qualify:
   - `originPluginId` in `automatedOriginPluginIds` (default: `workflows`,
     `automations`, `automation-catalog`, `oxi-autopilot`, `aim-growth`),
   - `visibility === "hidden"`, or
   - child threads (`parentThreadId !== null`) whose parent is archived or
     missing.
   - Manually created visible root threads (and user-facing roots like
     `handoff` or `oxi-projects`) are **never** deleted.
   - Threads with any live, protected, manual, or younger descendant are
     blocked; eligible trees are processed strictly bottom-up (leaves first)
     with `childThreadsConfirmed: false`.
   - Before deleting a thread, the plugin exports its metadata and complete
     event history to `<exportDir>/YYYY-MM/<threadId>.jsonl.gz` (written
     atomically via `.tmp` + `fsync` + `rename`, mode `0600`), reads the
     compressed file back to verify gzip integrity, event count, and SHA-256,
     writes `<threadId>.jsonl.gz.sha256`, and revalidates the thread state.
     Any export or verification failure aborts deletion.

### Active storage protection

A background job can keep using `thread-storage/<threadId>` after its thread
was archived. Both retention actions leave such a directory alone and pick it
up again on a later pass, once the job has finished and the directory has been
quiet for `activeStorageGraceMinutes`. A skipped thread is counted in `skipped`
under one of these reasons:

- `recently-modified`: the directory or anything below it changed within the
  grace window or while it was being scanned.
- `in-use-by-process`: a process has its working directory or an open file
  (including a held file lock) inside the directory. Linux reads `/proc`;
  macOS runs `lsof`.
- `active-use-check-failed`: the process check gave no definite answer. This
  includes a missing `lsof`, a check that takes too long, and platforms other
  than Linux and macOS. The files are kept.
- `storage-scan-limit`: measuring the directory exceeded 60 seconds, 1,000,000
  entries or 256 levels, so its state is unknown. The files are kept.
- `not-removable`: the BB server's user cannot read a directory inside or change
  its contents, for example because it was created with `sudo` or is read-only
  like a Go module cache. All files of the thread are kept, because removing the
  rest would leave a damaged directory behind. `fileCleanup.notRemovable` in the
  report names the first such directory. Change its owner or permissions, or
  remove it yourself; a later pass then clears the rest. The plugin itself never
  changes them.

File cleanup applies the checks before counting reclaimable bytes, so previews
exclude active directories, and repeats them right before removal. On Linux,
`retention --dry-run` collects active paths from `/proc` once and reuses that
snapshot across preview candidates (any snapshot failure or incompleteness fails
closed as `active-use-check-failed`). Real cleanup and deletion never reuse a
preview snapshot and always run a fresh per-directory check right before
removing files or deleting a thread. Export +
delete applies them before the export and again right before deletion; an active
thread also blocks deletion of its owners. Threads skipped by the first check do
not use up `retentionMaxPerRun`; instead, each action stops its pass after 100
active directories and reports `truncated`. The following passes leave those
directories out (`active-check-deferred`) until the candidates behind them have
had their turn. A reason found by the second check has the
`recheck-` prefix. Export + delete also skips a thread whose storage path
is not a readable regular directory (`not-a-directory`, `storage-unreadable`).

The process check sees only processes that the BB server's user may inspect on
the server host. Processes of other users, or in containers that mount the
directory under another path, are covered only by the grace window. The checks
narrow the race but cannot remove it: a job may still start between the last
check and the removal.

## Offloading exports to an external drive

Use [scripts/pull-exports.py](scripts/pull-exports.py) on a workstation with an
external archive volume attached (for example via `launchd` on macOS):

```sh
python3 plugins/auto-archive/scripts/pull-exports.py \
  --source user@bb-server.example:/var/lib/bb-exports \
  --dest-dir /Volumes/ArchiveDisk/bb-thread-exports \
  --require-mount-root /Volumes/ArchiveDisk \
  --require-sentinel .bb-archive-volume \
  --delete-remote
```

The script refuses to run if the external volume is not mounted or the sentinel
file is missing, syncs completed `.jsonl.gz` + `.sha256` pairs via `rsync`
(ignoring `*.tmp*`), verifies SHA-256 + gzip + event count locally on the
external drive, and removes ONLY verified files from the server outbox. A source
archive is removed only while it still hashes to the verified digest; a bundle
re-exported after the copy stays for the next run (`keptChangedSourceArchives`).
Pass `--dry-run` to preview without deleting source files, or `--verify-all` to
scrub the entire destination archive.

By default a fresh descendant keeps its old root alive. With
`detachActiveDescendants=true`, the plugin clears the parent of each active
branch before archiving a quiet root. All descendants of the retained branch
stay with it, even if another root also owns one of those descendants.
Retention is computed across the entire graph for planning and revalidation. Protected exceptions and dirty workspaces still block the root.

**Lifecycle ownership is immutable in BB's public API.** Neither
`threads.update` nor `bb thread update` can clear it. A branch still connected
through lifecycle ownership (or hidden source ownership) blocks the archive.
The plugin reports that limitation instead of changing BB's database.

## Manual pruning

```sh
bb auto-archive prune thr_example --dry-run
```

The given live thread and its descendants remain. The preview lists target
and branch parent links to clear, ancestor archive entry points, every live
thread those archives would affect, and blocking reasons. Only quiet
ancestors and quiet side branches qualify; the same 14-day threshold applies.
Explicit prune may include pre-install backlog. Young ancestors, protected
threads and active side branches stay. Quiet side branches can be archived
independently beneath a retained young ancestor. An active side branch may have its
parent cleared to preserve it. A pinned/kept/dirty target cannot be detached.
If the target itself has a lifecycle owner, the operation reports that it
cannot fully detach and changes nothing. Immutable dependencies elsewhere
block the affected ancestor; independent safe ancestors may still qualify.

Without `--dry-run`, prune still previews while the global `dryRun` setting
is true. Enable real actions only after reviewing the preview.

## Failed threads in the archive

```sh
bb auto-archive failures --limit 20
bb auto-archive failures --json
```

A sweep report only covers the last pass. This journal keeps every thread whose
status was `error` when it was archived, newest first (50 by default). An entry
holds the thread ID, title, project, archive time and:

- `reason`: `{"by": "auto-archive", "pass": "root", "thresholdHours": 336}` for an
  archive by this plugin. `pass` is `root`, `child` or `prune`, and
  `thresholdHours` is the quiet time that this thread had to reach, including its
  unarchive grace. `{"by": "other"}` is any other archive: by hand, by the CLI or
  by another plugin.
- `errorKind`: the category or code that BB gave the last error, such as
  `rate-limit`, or `null`. The error text is not stored.

Entries come from BB's `thread.archived` event, which BB sends for every thread
of an archived branch. Archives while the plugin is disabled or BB is stopping
are therefore missing, and so is everything before this version. Permanent and
hidden threads are left out. A preview archives nothing and adds nothing.

The plugin's own database keeps the newest **1000** entries across sweeps,
reloads and restarts. An entry stays when its thread is unarchived or deleted.
The journal is only read: nothing is restored, retried or sent. If an entry
cannot be written, the archive still happens and the plugin log says why.
`status` shows the number of entries as `archivedFailures`, or `null` if the
journal cannot be read.

## Automation targets

BB disables every automation of a thread as soon as a run finds that thread
archived, and restoring the thread does not turn them on again. A live thread
that an enabled automation prompts, recurring or one-shot and in any project,
is therefore protected in sweeps and `prune`, like a permanent thread: neither
it nor any thread above it that would take it along is archived, while its own
quiet child branches still can be. A disabled automation protects nothing.

A script automation has no target thread of its own, so every thread id
(`thr_…`) in the values of its environment variables or in the text of its
stored script counts as a target. An id in a comment or a path protects its
thread too. Reports name only the ids of threads and automations, never the
variables, the script or its path.

The plugin cannot see an id that stands only in a file the script reads itself,
that the script puts together or looks up, or that hides behind the address of
a role. An agent automation protects only its target thread, not a thread that
its prompt merely names. Mark such threads as permanent. If an older BB does not
report the environment or the stored script of an automation, only the rest is
searched.

Each inventory reads the complete list with one request to BB's `automations`
plugin, then the script of every enabled automation, and it does so again right
before every archive. If a script is missing, the list is read once more: a
replaced script is read from its new place, and one that no longer exists cannot
run, so only its environment counts. If the plugin is stopped or disabled, the
request fails, an entry is damaged or has an unexpected form, or a script cannot
be read, keeps changing or is larger than 1 MiB, nothing is archived:
`automationsUnavailable` in the report and in `status` gives the reason, and
`exclusions.reasons` counts the threads. Only a BB without that plugin counts as
having no automations.

## Live and unsent work

BB does not count a process that left its agent session (`nohup`, `setsid`, a
detached job), and it removes a managed worktree soon after the last live thread
using it was archived. Before a quiet thread is archived, the plugin therefore
asks the thread's own machine two questions. Any finding protects the thread and
its ancestors, in sweeps and in `prune`. A sweep can still archive quiet child
branches below it; `prune` keeps everything below a held ancestor. Only threads that would otherwise be archived are checked, with one
request per machine, and again right before each archive.

**Is a process of the thread still running?** A process counts if its
`BB_THREAD_ID` names the thread, or if it works inside a worktree that the
archive would remove. Everything below the BB daemon is left out: that is the
agent itself, its MCP servers and its commands, which end with the session.
OpenCode's own servers (`opencode serve`, `opencode-pty daemon`) are left out
too, because they can outlive a session for days; what they started counts.

**Is there unsent work?** Only worktrees that BB manages and that no other live
thread uses are checked. BB removes their directory after the archive. It keeps
a branch it created while no remote has its commits, so those commits can still
be found in the repository. Commits on a detached `HEAD` have no branch and are
lost in time, and so is every file that is not committed. The check keeps the
thread and its worktree until the work is sent.

A commit is sent if a fetched remote branch contains it. Otherwise the remote is
asked once per repository (`git ls-remote`), because a single-branch clone does
not record its pushes. That request uses your own Git settings and credential
helper but none that the repository itself configures; a repository that needs
its own is reported as not checked.

Only `github.com`, `gitlab.com`, `bitbucket.org` and `codeberg.org` are asked,
over HTTPS on the standard port and without following redirects. A checkout names
its remote itself, and another address could lead a background check to an
internal service. A login or token inside the address is not used; your credential
helper answers instead, if it can. For your own server, or a repository that was renamed, fetch
the branch explicitly (see below). On macOS a remote on the network is never asked: any
request can start a credential helper that opens a keychain prompt or deletes a
refused password. There, fetched branches and local remotes have to be enough. Code hosts keep the commits of a
pull request, so a squash-merged branch does not hold its thread.

| Case | Result |
|---|---|
| No remote | Commits that no other local branch contains protect the thread. |
| Detached `HEAD` | Checked like a branch. |
| Shared project checkout, or a worktree BB did not create | Not checked: BB does not remove it. |
| Remote over SSH, plain HTTP or on any other host; on macOS any remote on the network | Never asked. Commits that no fetched branch contains are reported as not checked. |
| Agent on the BB server, or a thread with further environments | Every environment that the thread made or attached is checked on its own machine, including uncommitted changes in worktrees that BB would remove. |
| Rebased or amended copy of a sent commit | Counts as unsent. |
| Other local branches and stashes | Not checked: they stay in the repository. |
| Files ignored by Git | **Not protected.** They are removed with the worktree. |

If a question has no answer, the thread stays: the machine is offline, does not
have this version yet or exceeds the time limit (60 seconds per machine), or the
remote cannot be reached. The next pass asks again.

Some reasons never end by themselves:

- A forgotten server or watcher runs: stop it.
- A remote is never asked or no longer exists, and the branch was not fetched:
  fetch it explicitly, for example
  `git fetch origin my-branch:refs/remotes/origin/my-branch`. If it was deleted
  after a merge, fetch the pull request:
  `git fetch origin refs/pull/12/head:refs/remotes/origin/pr-12`.
- The directory of a worktree was deleted by hand, or its machine is switched
  off for good: archive the thread yourself.
- The commits are not needed: archive the thread yourself.

`run --dry-run`, `prune --dry-run` and `status` list these threads in `held`
with their reasons: `live process (2)`, `unsent commits (3)`, `uncommitted
changes` or `could not check: …`. `heldReasons` counts them. `status` shows the result of the last full
sweep. The background log has one line with the counts.

Linux and macOS are supported. On any other system nothing can be checked, so
threads that have a machine there are not archived.

The machine returns numbers only. It reads no variable except `BB_THREAD_ID`
from the environment of a process, and logs neither commands nor paths.
Processes of other users, in containers with their own process list, or started
with a cleared environment outside the worktree are not seen. Neither are
processes that forbid inspection even by their own user, such as `ssh-agent`. macOS hides the
environment of Apple's own programs such as `/bin/bash`; there they are found
only by their directory.

## Workspaces, races and partial operations

The plugin uses `sdk.environments.status` on the environment's owning host.
Any `workingTree.hasUncommittedChanges` (including untracked files) protects
that thread and its ancestors. This also protects ordinary Git checkouts.
Non-Git environments explicitly reported as non-worktrees need no Git guard.
Offline or unreachable hosts, permission errors, and any other unreadable or
unknown workspace status protect the tree. The plugin itself deletes no
workspace, but see below for what BB does after an archive.

### Missing directories

A removed directory and one on a disconnected disk look the same: the owning
host answers `path_not_found`. A missing directory therefore keeps protecting
its thread until real passes have found the same path on the same machine
missing in an unbroken series that began at least one hour ago. With hourly
passes this takes the second or third one. The count starts again when the
directory is back, its status is unknown, the path or machine differs, or the
last observation is more than three hours old. Previews apply the same rule but
never start or advance the count, and neither do passes with `dryRun=true`.
After confirmation only the workspace guard is lifted; pin, permanent, keep
list, hidden, queued or running work, recent activity and live descendants still
protect the thread.

**Remaining risk:** a disk can stay disconnected for longer than that. The
archived thread can be restored, but BB retires a managed worktree once no live
thread uses it, by default five minutes after the archive, and removes its
directory together with uncommitted and untracked files. If the disk returns
before that removal, those files are lost; if it returns later, they stay on the
disk but BB no longer tracks the worktree. Mark threads whose worktrees live on
a removable disk as permanent, or commit their work before disconnecting it.

Operations are serialized within the plugin. Before writes, before each
archive entry point and after branch detachment, the plugin rechecks activity,
relationships, exceptions, workspace state and live or unsent work. A change in an affected tree aborts further work. Unrelated trees may continue working.
**BB has no atomic conditional archive API:** a thread can still change between
the last check and archive. Detach and archive are separate API calls; failure
can leave links already detached or earlier roots already archived. Nothing
tries to silently restore links over concurrent edits. Review and rerun the
preview after an error. Disabling/reloading aborts work between API calls.

The API lists threads in pages by offset, and other threads may be created,
archived, pinned or deleted between two pages. The pages therefore overlap by
one thread. If the next page does not start with it or repeats another thread,
the list has moved and is read again, up to three times, instead of skipping a
thread. If the shared thread changed in between, it counts as busy.

CLI results are JSON and previews are bounded; summary counts describe the
full plan, while detailed lists may be truncated. `bb plugin logs auto-archive`
shows a summary of each background pass. In the `retention:` line, `off` marks an
action that is not enabled, and up to five errors follow in full. If the caller
of `status`, `permanent list` or a command with `--dry-run` stops waiting, the
log notes after how many seconds; this is not a plugin error. Without the flag
an interrupted `run`, `prune` or `retention` is reported as an error, even while
the `dryRun` setting is true.

## Recommended Stack

Optional companion in **Stack C · Multi-Host Federation & Automation Control** (distributed via `oxi-public` only to avoid colliding with upstream `auto-archive`):

- **[OXI Session Tree](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-thread-list)** — organize remaining active threads by project, machine, and thread role.
- **[OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects)** — keep active issue trackers and repositories linked beside live threads.
- **[OXI Automation Catalog](https://github.com/OXI-717/bb-plugins/tree/main/plugins/automation-catalog)** & **[OXI Federation](https://github.com/OXI-717/bb-plugins/tree/main/plugins/federation-pilot)** — monitor schedules and remote BB servers across hosts.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-thread-list@oxi-public
bb plugin install federation-pilot@oxi-public
bb plugin install automation-catalog@oxi-public
# Optional (oxi-public only): bb plugin install auto-archive@oxi-public
```

## Development

```sh
npm ci
npm run typecheck
npm test -- policy.test.ts runtime.test.ts server.test.ts failures.test.ts live-work-host.test.ts unsent.test.ts
bb plugin build .
```

No account, service credential or live archive is needed for tests.


## Permanent threads

`bb auto-archive permanent list` returns a JSON array of unarchived permanent
thread IDs. Use `bb auto-archive permanent set <thread-id> [<thread-id> ...]`
or `permanent unset` to update the same flag as the header checkbox. These
explicit commands apply even in preview mode. They validate the entire list
before writing. If a write fails, the result lists confirmed updates and the
failed ID. Repeating the requested setting is safe.

The thread header contains a **Permanent thread** checkbox. Its boolean value is
stored in this plugin's thread metadata. Permanent threads protect their ancestors
from both the hourly sweep and manual prune. Pinning and 📌 title prefixes remain
independent protection; explicit `keepThreadIds` remains supported too.

On the first start of 0.2.2, live threads protected by uppercase explicit titles,
📌 prefixes or `keepThreadIds` receive permanent metadata before the sweeper starts.
A failed migration prevents startup and can be retried without losing prior writes.
After completion, uppercase titles no longer protect new threads. Unchecking a
migrated flag survives restart; independent pin/keep protections still apply.
