# OXI Public Plugins for BB

Open-source plugins for [BB](https://github.com/get-bb/bb) covering multi-account provider pooling, safe VPN admission, project task boards, session trees, 1Password secret workflows, automation catalogs, and multi-server federation.

Every plugin lives in its own directory under `plugins/` with independent tests, builds, and immutable `<plugin-id>/vX.Y.Z` release tags.

## Quick Install

### Option 1 — Built-in BB Store (10 original OXI plugins)

Open **Settings -> Plugins -> Browse** in BB and search for **OXI**, or install directly by plugin ID via CLI:

```sh
bb plugin install account-pool-balanced
```

### Option 2 — Full `oxi-public` Git Marketplace (all 11 plugins, including `auto-archive`)

Add the OXI public marketplace once, then install any plugin by ID:

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install account-pool-balanced@oxi-public
```

To update installed plugins later:

```sh
bb marketplace refresh oxi-public
bb plugin update <plugin-id>
```

> **Note for Account Pool:** Do not enable BB's bundled `account-pool` alongside `account-pool-balanced` (both register `bb pool` and provider routes). For safe pool upgrades on a BB host, see [scripts/UPGRADE-POOL.md](scripts/UPGRADE-POOL.md).

---

## 3 Curated Plugin Stacks

### 1. Multi-Account & Safe Routing Stack

Run long coding sessions across multiple provider accounts without hitting silent rate limits or leaking traffic when a VPN drops.

- **[OXI Account Pool](plugins/account-pool-balanced/README.md)** (`account-pool-balanced`) — Quota-aware balancing, primary/reserve accounts, per-account caps, schedules, and external client proxy for Claude, Codex, Antigravity, Cursor, Devin Local CLI, Kimi, Z.AI, OpenCode Go, and Grok.
- **[OXI Model Connections](plugins/model-connections/README.md)** (`model-connections`) — Searchable chooser grouping local provider logins and Account Pool routes with per-machine visibility controls.
- **[OXI VPN Guard](plugins/vpn-guard/README.md)** (`vpn-guard`) — Observe-first VPN admission control that pauses/stops protected turns and fails closed on Account Pool traffic when VPN is unavailable.
- **[OXI Pool Maintenance](plugins/pool-maintenance/README.md)** (`pool-maintenance`) — Bounded exclusive maintenance leases that hold BB dispatches in the native queue during pool upgrades.
- **[OXI Provider Icons](plugins/oxi-provider-icons/README.md)** (`oxi-provider-icons`) — Theme-aware local vector icons for custom OXI provider IDs in BB's model picker and usage header.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install account-pool-balanced@oxi-public model-connections@oxi-public vpn-guard@oxi-public pool-maintenance@oxi-public oxi-provider-icons@oxi-public
```

### 2. Workspace & Task Control Stack

Organize multi-host threads, connect issue trackers beside conversations, inspect background automations, and keep the sidebar clean automatically.

- **[OXI Projects](plugins/oxi-projects/README.md)** (`oxi-projects`) — Project-scoped GitHub, Linear, and Jira boards, per-repository GitHub accounts, side-panel task drawers, and guided agent-session launch.
- **[OXI Session Tree](plugins/oxi-thread-list/README.md)** (`oxi-thread-list`) — Project-first machine grouping in BB's sidebar, Conductor/Orchestrator role badges, and safe session restart/resume actions.
- **[OXI Automation Catalog](plugins/automation-catalog/README.md)** (`automation-catalog`) — Read-only inventory and execution audit log across BB schedules, `launchd`, `systemd`, and `cron`.
- **[OXI Auto Archive](plugins/auto-archive/README.md)** (`auto-archive`) — Whole-tree auto-archiving with preview-first `dryRun`, dirty-workspace guards, and permanent thread protection (MIT fork of Shane Logsdon's Auto Archive; distributed via `oxi-public` marketplace).

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public oxi-thread-list@oxi-public automation-catalog@oxi-public auto-archive@oxi-public
```

### 3. Security & Multi-Server Federation Stack

Keep credentials out of prompts and connect threads across independent BB servers over SSH bridges.

- **[OXI 1Password](plugins/oxi-op/README.md)** (`oxi-op`) — Project-scoped 1Password CLI access with native BB credential forms, separated routine vs. administrative profiles, and approval cards for critical items.
- **[OXI Federation (experimental)](plugins/federation-pilot/README.md)** (`federation-pilot`) — Browse projects and attach remote threads across independent BB servers over configured SSH bridges while keeping sessions and permissions on their owning server.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-op@oxi-public federation-pilot@oxi-public
```

---

## Full Plugin Catalog

| Plugin | ID | Category | Summary | Docs |
|---|---|---|---|---|
| **OXI Account Pool** | `account-pool-balanced` | Token Usage & Limits | Multi-account provider pooling, quota tracking, and failover | [README](plugins/account-pool-balanced/README.md) · [Overview](plugins/account-pool-balanced/PLUGIN_OVERVIEW.md) |
| **OXI Model Connections** | `model-connections` | Agents & Providers | Unified chooser for local and pooled model routes | [README](plugins/model-connections/README.md) · [Overview](plugins/model-connections/PLUGIN_OVERVIEW.md) |
| **OXI VPN Guard** | `vpn-guard` | Security | Host-local VPN admission control for protected providers | [README](plugins/vpn-guard/README.md) · [Overview](plugins/vpn-guard/PLUGIN_OVERVIEW.md) |
| **OXI Pool Maintenance** | `pool-maintenance` | Utilities | Bounded BB dispatch queuing during pool upgrades | [README](plugins/pool-maintenance/README.md) · [Overview](plugins/pool-maintenance/PLUGIN_OVERVIEW.md) |
| **OXI Provider Icons** | `oxi-provider-icons` | Themes & Appearance | Local theme-aware marks for custom OXI provider IDs | [README](plugins/oxi-provider-icons/README.md) · [Overview](plugins/oxi-provider-icons/PLUGIN_OVERVIEW.md) |
| **OXI Projects** | `oxi-projects` | Tasks & Workflows | GitHub, Linear, and Jira task boards + session launcher | [README](plugins/oxi-projects/README.md) · [Overview](plugins/oxi-projects/PLUGIN_OVERVIEW.md) |
| **OXI Session Tree** | `oxi-thread-list` | Thread Management | Project-first machine groups, thread roles, and safe restart | [README](plugins/oxi-thread-list/README.md) · [Overview](plugins/oxi-thread-list/PLUGIN_OVERVIEW.md) |
| **OXI Automation Catalog** | `automation-catalog` | Tasks & Workflows | Cross-host scheduler inventory and audit log | [README](plugins/automation-catalog/README.md) · [Overview](plugins/automation-catalog/PLUGIN_OVERVIEW.md) |
| **OXI Auto Archive** | `auto-archive` | Thread Management | Whole-tree auto-archive with workspace and handoff guards | [README](plugins/auto-archive/README.md) · [Overview](plugins/auto-archive/PLUGIN_OVERVIEW.md) |
| **OXI 1Password** | `oxi-op` | Security | Project-scoped 1Password intake and approved secret exec | [README](plugins/oxi-op/README.md) · [Overview](plugins/oxi-op/PLUGIN_OVERVIEW.md) |
| **OXI Federation (experimental)** | `federation-pilot` | Environments & Cloud | Cross-server thread tree and remote attach over SSH bridges | [README](plugins/federation-pilot/README.md) · [Overview](plugins/federation-pilot/PLUGIN_OVERVIEW.md) |

---

## Development & Release Contract

```sh
node scripts/check-manifests.mjs
node --test scripts/check-manifests.test.mjs
```

Inside any plugin directory:

```sh
cd plugins/<plugin-id>
npm ci
npm run typecheck
npm test
bb plugin build .
```

- Plugin IDs remain stable across releases (they own persisted BB settings, secrets, and routing).
- Display names and English descriptions match between `package.json` and `marketplace.json`.
- Each release uses an immutable `<plugin-id>/vX.Y.Z` tag from `main` matching `package.json`, `package-lock.json`, and `marketplace.json` (`^X.Y.Z`).
- CI validates manifests, public hygiene, secrets, typechecks, unit tests, and plugin builds on GitHub-hosted runners without live provider accounts. See [docs/ci-selection.md](docs/ci-selection.md) and [docs/unified-protection.md](docs/unified-protection.md).

## License

MIT. Upstream attributions for vendored or forked components are preserved in [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
