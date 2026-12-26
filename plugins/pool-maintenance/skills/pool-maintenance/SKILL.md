---
name: pool-maintenance
description: Inspect or hold the BB session queue for a bounded maintenance window.
---
Use `bb pool-maintenance status --json` to see who set the pause, when and until when.
Who set it is what the client reported. The owner UUID is not shown; keep the one you
acquired with, and check it with `status --owner <uuid> --json`. An ordinary
Pooler update needs no window. For authorized maintenance use `acquire --owner <uuid>`
and `release --owner <uuid>` with the same UUID. Do not test a live pause or change concurrency settings.
All new dispatches on all hosts wait; external HTTP clients are outside this queue.
