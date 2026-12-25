# OXI Pool Maintenance

Install the accepted release with `bb plugin install pool-maintenance@oxi-public`.
An ordinary Pooler update needs no pause, see
[Updating Pooler](../account-pool-balanced/docs/updating.md). Use a window for other
maintenance that must not run next to BB turns.

All new BB dispatches on every host/project wait in the native queue, including
follow-ups, steers and retries. A window does not stop turns that are already
running. Already queued user work is preserved. External HTTP clients remain outside
this queue.

Commands: `bb pool-maintenance status --json`, `acquire --owner <operation-uuid> --json`,
`acquire-drain --owner <operation-uuid> --json`, `release --owner <operation-uuid> --json`
(the latter three use the same command prefix). Acquisition is exclusive. `acquire`
lasts at most 30 minutes. `acquire-drain` holds the same queue for at most 60 minutes,
for maintenance that first waits until running turns finish; the plugin does not
wait or check for idle providers itself. Repeating an owner does not extend the
window. A foreign owner cannot acquire or release a live pause. Release rechecks
native queued messages. Output contains operation metadata, never message content.

The finite lease persists in plugin KV and is validated on startup. Queued messages
carry its deadline as sendAt; the core clock re-attempts after expiry without a new
watchdog/daemon/cron. Plugin unload may clear orphan waits: do not unload this plugin
during maintenance. No global settings, concurrency limits, accounts, models or BB
core change. Do not acquire a live hold as a test.
