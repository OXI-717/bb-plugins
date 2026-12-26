# OXI Pool Maintenance

Requires BB 0.46.1+.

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

`status` shows when the pause was set, when it ends and who set it:

```json
{"lease":{"createdAt":1767258000000,"expiresAt":1767259800000,"setBy":{"kind":"thread","threadId":"thr_example","projectId":"proj_example"}},"scope":"all-hosts-all-projects","schemaVersion":1}
```

- `setBy.kind` is `thread` for a command from a BB thread and `cli` for any other. A
  plugin or a script that runs the command counts as `cli`. The client reports this
  itself and BB does not verify it, so use it to find whom to ask, not as proof. `null` means that an
  earlier version set the pause.
- The owner UUID is not in `status`. Only `acquire` and `acquire-drain` return it, to the
  caller who gave it. Keep it: it releases the pause.
- `status --owner <operation-uuid> --json` adds `owned`, which tells whether that
  operation holds the pause.

The installer that Account Pooler carried up to 0.4.157 looks for its UUID in `status`.
With this version it stops before the update and leaves its pause to end by itself.
Update Pooler with `bb plugin update account-pool-balanced` instead.

The finite lease persists in plugin KV and is validated on startup. Queued messages
carry its deadline as sendAt; the core clock re-attempts after expiry without a new
watchdog/daemon/cron. Plugin unload may clear orphan waits: do not unload this plugin
during maintenance. No global settings, concurrency limits, accounts, models or BB
core change. Do not acquire a live hold as a test.

## Recommended Stack

Optional companion in **Stack A · 24/7 Resilient Pool**:

- **[OXI Account Pool](https://github.com/OXI-717/bb-plugins/tree/main/plugins/account-pool-balanced)** — the pool whose work the window holds.
- **[OXI Model Connections](https://github.com/OXI-717/bb-plugins/tree/main/plugins/model-connections)** — unified chooser across local and pooled routes.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — keep network admission checks active around maintenance windows.
- **[OXI Provider Icons](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-provider-icons)** *(optional)* — local provider artwork in pickers.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install model-connections@oxi-public
bb plugin install account-pool-balanced@oxi-public
bb plugin install vpn-guard@oxi-public
# Optional:
# bb plugin install pool-maintenance@oxi-public
# bb plugin install oxi-provider-icons@oxi-public
```
