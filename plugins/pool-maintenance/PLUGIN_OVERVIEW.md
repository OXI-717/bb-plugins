# OXI Pool Maintenance

Coordinate safe, bounded maintenance windows for OXI Account Pool by holding new BB dispatches in BB's native queue while preserving conversation history and provider settings.

## Key features

- **Bounded exclusive lease:** `acquire` holds the queue for at most 30 minutes, `acquire-drain` for at most 60 when running turns need longer to finish. The window is stored with its owner UUID: another caller cannot take or release it, and repeating the command does not extend it.
- **Native BB message queuing:** Holds new dispatches, follow-ups, steers, and retries across hosts and projects in BB's native queue and lets them go on release or expiry. Turns that already run continue.
- **Safe crash & expiry behavior:** Queued messages carry the lease deadline as `sendAt`, so BB's own clock resumes delivery automatically on expiry without extra watchdogs or daemons.
- **Operator CLI:** Manage windows with `bb pool-maintenance status`, `acquire --owner <uuid>`, `acquire-drain --owner <uuid>`, and `release --owner <uuid>`. All print JSON. An ordinary pool update needs no window.

## Requirements & boundaries

- Requires BB 0.46.1+. Holds every BB dispatch on all hosts and projects, not only pooled ones. Does not modify global BB settings, concurrency limits, or provider accounts.
- External HTTP clients connecting directly to the standalone pool proxy stay outside BB's native thread queue.

Full lifecycle, CLI usage, and recovery details: [Pool Maintenance README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/pool-maintenance/README.md) · [Updating Pooler](https://github.com/OXI-717/bb-plugins/blob/main/plugins/account-pool-balanced/docs/updating.md).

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

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
