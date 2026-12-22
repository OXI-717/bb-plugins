# OXI Auto Archive

Keep your BB sidebar clean without losing active work. Auto Archive inspects entire thread trees — including parent-child branches, handoff ownership, and Git workspace cleanliness — before archiving quiet threads.

## Key features

- **Whole-tree safety checks:** Defaults to a 14-day inactivity threshold for root threads and a 1-day sweep for quiet child branches at depth 3 or deeper. Active descendants protect their ancestors unless parent-only detachment is explicitly enabled.
- **Strong protection guards:** Pinned threads, titles starting with a pin marker, threads flagged as Permanent, configured keep IDs, dirty Git workspaces, and active handoff lifecycle links are never archived automatically.
- **Preview-first workflow:** Starts in `dryRun=true` mode. Inspect candidates first with `bb auto-archive run --dry-run` (add `--list-ids` for full lists) or preview ancestor cleanup with `bb auto-archive prune <thread-id> --dry-run`.
- **Permanent thread toggle:** Adds a **Permanent thread** control in the thread header to exempt long-lived orchestrators or reference threads from sweeps.

## Requirements & attribution

- Requires BB 0.46.1+ (Plugin SDK `>=0.6.49`). No external service or account is needed.
- Fork of Shane Logsdon's MIT-licensed [Auto Archive](https://github.com/slogsdon/bb-plugin-auto-archive).

Full configuration, CLI flags, and safety notes: [Auto Archive README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/auto-archive/README.md).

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

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
