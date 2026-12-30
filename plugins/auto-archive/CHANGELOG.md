# Changelog

## 0.2.19

- New setting `errorInactivityHours`, empty by default. When set, a thread in error in the child pass waits for the larger of the child threshold and this many hours instead of `inactivityDays`. The extension after an unarchive applies to it too. Empty keeps the previous behavior. Root trees, threads in other states and all protections are unchanged. `status` and previews show the value when it is set.

## 0.2.18

- New `bb auto-archive failures [--limit N] [--json]` lists threads that were in error when they were archived, newest first: thread, project, time, which pass of this plugin archived it and after how many quiet hours, or that something else did, and the kind of error if BB classified it. Before, such a thread disappeared from the report with the next sweep. The last 1000 entries survive later sweeps, reloads and restarts of BB. Permanent and hidden threads are left out. `status` shows the number of entries as `archivedFailures`. Archiving itself and all thresholds are unchanged.
