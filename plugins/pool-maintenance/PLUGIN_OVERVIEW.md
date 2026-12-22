# OXI Pool Maintenance

Coordinate safe, bounded maintenance windows for OXI Account Pool upgrades by holding new BB dispatches in BB's native queue while preserving conversation history and provider settings.

## Key features

- **Bounded exclusive lease:** Acquire a maintenance hold (`max 30 minutes`) persisted in plugin KV with owner UUID verification so foreign callers cannot extend or release an active window.
- **Native BB message queuing:** Holds new dispatches, follow-ups, steers, and retries across hosts and projects in BB's native queue, stops active turns cleanly once with history intact, and queues continuation prompts on release without duplicating queued user work.
- **Safe crash & expiry behavior:** Queued messages carry the lease deadline as `sendAt`, so BB's own clock resumes delivery automatically on expiry without extra watchdogs or daemons.
- **Operator CLI:** Manage windows via `bb pool-maintenance status --json`, `acquire --owner <uuid> --json`, and `release --owner <uuid> --json`, integrated with the pool upgrade script's `--pause-sessions` flag.

## Requirements & boundaries

- Requires BB 0.46.1+ and OXI Account Pool. Does not modify global BB settings, concurrency limits, or provider accounts.
- External HTTP clients connecting directly to the standalone pool proxy stay outside BB's native thread queue.

Full lifecycle, CLI usage, and recovery details: [Pool Maintenance README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/pool-maintenance/README.md) · [Pool Upgrade Script](https://github.com/OXI-717/bb-plugins/blob/main/scripts/UPGRADE-POOL.md).

## Recommended Stack

Optional companion in **Stack A · 24/7 Resilient Pool**:

- **[OXI Account Pool](https://github.com/OXI-717/bb-plugins/tree/main/plugins/account-pool-balanced)** — pair with the pool updater (`--pause-sessions`) for clean upgrade windows.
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
