---
name: auto-archive
description: Preview quiet BB thread trees or prune old handoff ancestors while preserving a live thread.
---

Start with `bb auto-archive status` and `bb auto-archive run --dry-run`.
Root inactivity defaults to 14 days, with `dryRun=true`, `detachActiveDescendants=false`,
and `keepThreadIds='[]'` (JSON string array).

Child branches are checked hourly from `childMinDepth=3` (root depth 1) after
`childInactivityHours=6` (or legacy `childInactivityDays * 24` when
`childInactivityHours` is unset and `childInactivityDays` was explicitly set).
In this child pass, threads in `error` status wait for the larger of the child
threshold and `inactivityDays`, or `errorInactivityHours` instead of `inactivityDays`
when it is set (with the same unarchive-grace extension), and hold
any ancestor in the pass that would archive them. The root pass still archives a
whole quiet tree after `inactivityDays`, even when the child threshold is larger.
A permanent or active parent can have eligible quiet
children. Mark a child itself permanent to keep it. Check root and child counts
and use `bb auto-archive run --dry-run --list-ids` for their complete ID lists.

Use `bb auto-archive prune <live-thread-id> --dry-run` to keep that live thread
and preview detaching it and pruning quiet ancestors and side branches.
This explicit command can include pre-install backlog; the hourly sweep cannot.

Pinned, 📌-prefixed, permanent thread metadata, kept, dirty-workspace threads and targets of an enabled automation protect their ancestors.
If BB's automation list cannot be read or has a damaged entry, nothing is archived; `automationsUnavailable` says why. Repair the cause, do not bypass it.
For a script automation, thread ids in its environment values and in its stored script count as targets. An id that the script reads from a file or gets from a role address, or that only the prompt of an agent automation names, does not count: mark that thread `permanent`.
`status` counts pinned / pinPrefix / permanent / keepThreadIds / automation / automationsUnavailable independently from live thread list and metadata without probing events or workspaces; overlaps count in each reason, and `plannedBranches` / `plannedBranchesAt` come from the last completed sweep that also checked child branches (`null` with a note if none has run yet).
A quiet thread also stays while a process it started outside its agent session runs, while the managed worktree that the archive would remove has commits no remote has, or when its machine cannot answer. `held` lists these threads with reasons (`live process`, `unsent commits`, `uncommitted changes`, `could not check`), `heldReasons` counts them; in `status` both come from the last full sweep.
Environments that a thread made or attached (`workEnvironmentIds`) are checked too, each on its machine. Only `github.com`, `gitlab.com`, `bitbucket.org` and `codeberg.org` are asked about pushed commits, over HTTPS. For any other server, for SSH remotes, and on macOS for every remote on the network, only fetched branches prove that a commit was sent.
`bb auto-archive failures [--limit N] [--json]` lists threads that were in `error` when they were archived, newest first, with the pass that archived them (`by: other` means not this plugin) and the error kind. It is history only: an unarchived thread keeps its entry. `status` shows the count as `archivedFailures`.
To release a thread, let the job finish or push the branch. If `could not check: remote repository` stays although the branch was pushed, fetch that branch into `refs/remotes/` explicitly; never kill a process or discard commits without the user's authorization. Files ignored by Git are not protected: before a thread goes quiet, move journals and drafts out of its worktree.
Active children preserve the tree unless parent-only detachment is enabled.
Lifecycle owner and hidden-source links cannot be cleared through the public
API: a blocking dependency must be reported, never bypassed with database edits.

A preview never changes thread links or archives. Real operations require
`dryRun=false` and can partially complete on API failure. BB has no atomic
conditional archive, so revalidation narrows but cannot eliminate races.
Do not enable real archiving without the user's authorization.


## Permanent threads

The thread header contains a **Постоянный тред** checkbox. Its boolean value is
stored in this plugin's thread metadata. Permanent threads protect their ancestors
from both the hourly sweep and manual prune. Pinning and 📌 title prefixes remain
independent protection; explicit `keepThreadIds` remains supported too.

On the first start of 0.2.2, live threads protected by uppercase explicit titles,
📌 prefixes or `keepThreadIds` receive permanent metadata before the sweeper starts.
A failed migration prevents startup and can be retried without losing prior writes.
After completion, uppercase titles no longer protect new threads. Unchecking a
migrated flag survives restart; independent pin/keep protections still apply.

## Unarchive grace & archived retention

`thread.unarchived` increments `unarchiveCount` and records `lastUnarchivedAt`
in plugin metadata, multiplying the thread's effective inactivity, file-cleanup,
and export+delete deadlines (`unarchiveGraceMultiplier`, default `2`).

Use `bb auto-archive retention --dry-run [--limit 200]` to preview:
- Local `thread-storage/<id>` cleanup for old archived unprotected threads
  (`enableArchivedFileCleanup`, default `false`; `clearArchivedFilesAfterDays`,
  default `14`). Conversation history in `bb.db` is preserved.
- Verified atomic `.jsonl.gz` + `.sha256` export and bottom-up deletion of old
  archived automated/child threads (`enableAutomatedExportDelete`, default
  `false`; `exportDeleteAfterDays`, default `30`; requires `exportDir`). Manual
  visible root threads and permanent/pinned/📌/kept threads are never deleted.

Both actions skip local storage that a running process uses
(`in-use-by-process`), that changed within `activeStorageGraceMinutes` (default
`15`, `recently-modified`), or whose use cannot be determined
(`active-use-check-failed`). Skipped storage is retried on a later pass.
`not-removable` needs a person: a directory listed in `fileCleanup.notRemovable`
belongs to another user, is read-only or cannot be read. The whole thread
directory stays until its owner or permissions are changed or it is removed. Do
not change either or remove such files without the user's authorization.

Use `plugins/auto-archive/scripts/pull-exports.py` on a host with an external
archive drive to pull, SHA-256/gzip-verify, and safely prune offloaded exports.
