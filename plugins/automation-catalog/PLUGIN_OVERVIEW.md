# OXI Automation Catalog

Inspect all personal and team automations across hosts in one read-only BB panel. Filter by source, host, scope, project, or status and review execution history without migrating jobs between schedulers.

## Key features

- **Unified inventory & freshness:** Separates live execution state, declared config state, and collector freshness. If a collector fails, the last verified snapshot is retained and missing timestamps stay explicitly marked unavailable.
- **Multi-scheduler collectors:** Accepts validated JSON snapshots from BB schedules, macOS `launchd`, Linux `systemd` timers, `cron`, JSON registries, and optional external CLI sources. Collection and viewing never invoke an LLM.
- **Actionable triage:** Separates one-off `systemd` executions from recurring schedule failures so the attention view focuses on real outages, registry drift, and coverage gaps.
- **CLI & audit log:** Query the inventory via `bb automation-catalog list` and inspect individual run histories via `bb automation-catalog detail`.

## Requirements & boundaries

- Requires BB 0.43.3+ (Plugin SDK `>=0.4.104`) and Node/npm. Optional collectors require Python 3 (`launchd` on macOS, `systemd` on Linux).
- Starts empty until you connect a collector source. The catalog is observational and never starts, edits, or reschedules jobs on its own.

Full setup, collector schemas, and CLI usage: [Automation Catalog README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/automation-catalog/README.md).

## Recommended Stack

Part of **Stack C · Multi-Host Federation & Automation Control** (project -> thread tree -> federation & automations):

- **[OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects)** — track project issues, repositories, and automation follow-ups together.
- **[OXI Session Tree](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-thread-list)** — group monitoring and automation threads by project and host machine.
- **[OXI Federation](https://github.com/OXI-717/bb-plugins/tree/main/plugins/federation-pilot)** — follow threads from remote BB servers alongside cross-host schedule inventories.
- **[OXI Auto Archive](https://github.com/OXI-717/bb-plugins/tree/main/plugins/auto-archive)** *(optional, `oxi-public` only)* — archive quiet branches automatically with workspace guards.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-thread-list@oxi-public
bb plugin install federation-pilot@oxi-public
bb plugin install automation-catalog@oxi-public
# Optional (oxi-public only): bb plugin install auto-archive@oxi-public
```

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
