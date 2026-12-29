# Changelog

## Unreleased

- New `bb auto-archive failures [--limit N] [--json]` lists threads that were in error when they were archived, newest first: thread, project, time, which pass of this plugin archived it and after how many quiet hours, or that something else did, and the kind of error if BB classified it. Before, such a thread disappeared from the report with the next sweep. The last 1000 entries survive later sweeps, reloads and restarts of BB. Permanent and hidden threads are left out. `status` shows the number of entries as `archivedFailures`. Archiving itself and all thresholds are unchanged.
