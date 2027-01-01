# OXI Public Plugins for BB

Open-source plugins for [BB](https://github.com/get-bb/bb) covering multi-account provider pooling, safe VPN admission, project task boards, session trees, 1Password secret workflows, automation catalogs, and multi-server federation.

Built alongside our [merged upstream contributions to BB core](https://github.com/get-bb/bb/pulls?q=is%3Apr+author%3AOXI-717+is%3Amerged) covering pooled model catalog discovery, ACP usage reporting, machine-auth proxy socket cleanup, managed terminal routing, and event-loop stall diagnostics.

Every plugin lives in its own directory under `plugins/` with independent tests, builds, and immutable `<plugin-id>/vX.Y.Z` release tags.

## Quickstart

### Option 1 — Full `oxi-public` Git Marketplace (all 13 plugins, works immediately, includes `auto-archive`)

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install account-pool-balanced@oxi-public
bb plugin list
```

Expected result: `bb plugin list` reports `account-pool-balanced@<version>  running`.

### Option 2 — Built-in BB Store (12 original OXI plugins, once indexed)

Open **Settings -> Plugins -> Browse** in BB and search for **OXI**, or install directly by plugin ID via CLI:

```sh
bb plugin install account-pool-balanced
bb plugin list
```

To update installed plugins later:

```sh
bb marketplace refresh oxi-public
bb plugin update <plugin-id>
```

> **Note for Account Pool:** Do not enable BB's bundled `account-pool` alongside `account-pool-balanced` (both register `bb pool` and provider routes). The update command above also works for a pool under load, see [Updating Pooler](plugins/account-pool-balanced/docs/updating.md).

---

## 3 Curated Plugin Stacks

### Stack A · 24/7 Resilient Pool

**Flow:** Choose model -> Balance pool -> Check network (`model-connections` -> `account-pool-balanced` -> `vpn-guard`). Maintenance holds and custom provider icons are optional. Disable BB's built-in `account-pool` before enabling `account-pool-balanced`.

- **[OXI Model Connections](plugins/model-connections/README.md)** (`model-connections`) — Searchable chooser grouping local provider logins and Account Pool routes with per-machine visibility controls.
- **[OXI Account Pool](plugins/account-pool-balanced/README.md)** (`account-pool-balanced`) — Quota-aware balancing, primary/reserve accounts, per-account caps, schedules, and external client proxy for Claude, Codex, Antigravity, Cursor, Devin Local CLI, Kimi, Z.AI, OpenCode Go, and Grok.
- **[OXI VPN Guard](plugins/vpn-guard/README.md)** (`vpn-guard`) — Observe-first VPN admission control that pauses/stops protected turns and fails closed on Account Pool traffic when VPN is unavailable.
- **[OXI Account Pool Route](plugins/account-pool-route/README.md)** (`account-pool-route`, *BB 0.52.2 and newer*) — Connects `bb harness` to OXI Account Pool.
- **[OXI Pool Maintenance](plugins/pool-maintenance/README.md)** (`pool-maintenance`, *optional*) — Bounded exclusive maintenance leases that hold BB dispatches in the native queue during pool maintenance.
- **[OXI Provider Icons](plugins/oxi-provider-icons/README.md)** (`oxi-provider-icons`, *optional*) — Theme-aware local vector icons for custom OXI provider IDs in BB's model picker and usage header.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install model-connections@oxi-public
bb plugin install account-pool-balanced@oxi-public
bb plugin install vpn-guard@oxi-public
# Optional companions:
bb plugin install pool-maintenance@oxi-public
bb plugin install oxi-provider-icons@oxi-public
```

### Stack B · Zero-Secret-Leak Autonomous Ops

**Flow:** Project context -> Approved secret access -> Scoped browser profiles -> Network check (`oxi-projects` -> `oxi-op` -> `oxi-browser` -> `vpn-guard`).

Permission and failure boundaries: `oxi-op` separates unattended routine service-account profiles from critical credentials gated by BB approval cards and 1Password desktop authorization, keeping plaintext values out of model arguments; `vpn-guard` fails closed on protected Account Pool calls when unavailable or blocked, while operating at the BB dispatch layer (not as an OS firewall or absolute kill switch).

- **[OXI Projects](plugins/oxi-projects/README.md)** (`oxi-projects`) — Project-scoped GitHub, Linear, and Jira boards, per-repository GitHub accounts, side-panel task drawers, and guided agent-session launch.
- **[OXI 1Password](plugins/oxi-op/README.md)** (`oxi-op`) — Project-scoped 1Password CLI access with native BB credential forms, separated routine vs. administrative profiles, and approval cards for critical items.
- **[OXI Browser](plugins/oxi-browser/README.md)** (`oxi-browser`) — Explicitly bound per-project or per-thread BrowserOS Chromium profiles over local loopback MCP, blocking privileged `run`, raw CDP, and saved credential tools locally.
- **[OXI VPN Guard](plugins/vpn-guard/README.md)** (`vpn-guard`) — Host-local VPN admission control for protected providers, starting safely in Observe mode.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-op@oxi-public
bb plugin install oxi-browser@oxi-public
bb plugin install vpn-guard@oxi-public
```

### Stack C · Multi-Host Federation & Automation Control

**Flow:** Project tasks -> Thread tree -> Multi-server federation & automation inventory (`oxi-projects` -> `oxi-thread-list` -> `federation-pilot` + `automation-catalog`). Auto-archiving is optional and distributed exclusively through `oxi-public`.

- **[OXI Projects](plugins/oxi-projects/README.md)** (`oxi-projects`) — Unified issue boards and repository bindings beside live agent threads.
- **[OXI Session Tree](plugins/oxi-thread-list/README.md)** (`oxi-thread-list`) — Project-first machine grouping in BB's sidebar, Conductor/Orchestrator role badges, and safe session restart/resume actions.
- **[OXI Federation \[Experimental\]](plugins/federation-pilot/README.md)** (`federation-pilot`) — Browse projects and attach remote threads across independent BB servers over configured SSH bridges while keeping sessions and permissions on their owning server.
- **[OXI Automation Catalog](plugins/automation-catalog/README.md)** (`automation-catalog`) — Read-only inventory and execution audit log across BB schedules, `launchd`, `systemd`, and `cron`.
- **[OXI Auto Archive](plugins/auto-archive/README.md)** (`auto-archive`, *optional, `oxi-public` only*) — Whole-tree auto-archiving with preview-first `dryRun`, dirty-workspace guards, and permanent thread protection (MIT fork of Shane Logsdon's Auto Archive).

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-thread-list@oxi-public
bb plugin install federation-pilot@oxi-public
bb plugin install automation-catalog@oxi-public
# Optional (oxi-public only):
bb plugin install auto-archive@oxi-public
```

---

## Full Plugin Catalog (13 Open-Source Plugins)

12 original OXI plugins are published to both `oxi-public` and the official BB community marketplace manifest (`.bb/plugins.json`). `auto-archive` preserves its upstream ID inside `oxi-public` (`marketplace.json`) only to avoid colliding with upstream `slogsdon/bb-plugin-auto-archive`.

| Plugin | ID | Category | Stack | Docs & Releases |
|---|---|---|---|---|
| **OXI Account Pool** | `account-pool-balanced` | Token Usage & Limits | A | [README](plugins/account-pool-balanced/README.md) · [Overview](plugins/account-pool-balanced/PLUGIN_OVERVIEW.md) · [CHANGELOG](plugins/account-pool-balanced/CHANGELOG.md) |
| **OXI Model Connections** | `model-connections` | Agents & Providers | A | [README](plugins/model-connections/README.md) · [Overview](plugins/model-connections/PLUGIN_OVERVIEW.md) |
| **OXI Account Pool Route** | `account-pool-route` | Agents & Providers | A *(BB 0.52.2+)* | [README](plugins/account-pool-route/README.md) · [Overview](plugins/account-pool-route/PLUGIN_OVERVIEW.md) |
| **OXI VPN Guard** | `vpn-guard` | Security | A, B | [README](plugins/vpn-guard/README.md) · [Overview](plugins/vpn-guard/PLUGIN_OVERVIEW.md) · [CHANGELOG](plugins/vpn-guard/CHANGELOG.md) |
| **OXI Pool Maintenance** | `pool-maintenance` | Utilities | A *(opt)* | [README](plugins/pool-maintenance/README.md) · [Overview](plugins/pool-maintenance/PLUGIN_OVERVIEW.md) |
| **OXI Provider Icons** | `oxi-provider-icons` | Themes & Appearance | A *(opt)* | [README](plugins/oxi-provider-icons/README.md) · [Overview](plugins/oxi-provider-icons/PLUGIN_OVERVIEW.md) |
| **OXI 1Password** | `oxi-op` | Security | B | [README](plugins/oxi-op/README.md) · [Overview](plugins/oxi-op/PLUGIN_OVERVIEW.md) · [CHANGELOG](plugins/oxi-op/CHANGELOG.md) |
| **OXI Browser** | `oxi-browser` | Agents & Providers | B | [README](plugins/oxi-browser/README.md) · [Overview](plugins/oxi-browser/PLUGIN_OVERVIEW.md) · [CHANGELOG](plugins/oxi-browser/CHANGELOG.md) |
| **OXI Projects** | `oxi-projects` | Tasks & Workflows | B, C | [README](plugins/oxi-projects/README.md) · [Overview](plugins/oxi-projects/PLUGIN_OVERVIEW.md) |
| **OXI Session Tree** | `oxi-thread-list` | Thread Management | C | [README](plugins/oxi-thread-list/README.md) · [Overview](plugins/oxi-thread-list/PLUGIN_OVERVIEW.md) · [CHANGELOG](plugins/oxi-thread-list/CHANGELOG.md) |
| **OXI Federation \[Experimental\]** | `federation-pilot` | Environments & Cloud | C | [README](plugins/federation-pilot/README.md) · [Overview](plugins/federation-pilot/PLUGIN_OVERVIEW.md) · [CHANGELOG](plugins/federation-pilot/CHANGELOG.md) |
| **OXI Automation Catalog** | `automation-catalog` | Tasks & Workflows | C | [README](plugins/automation-catalog/README.md) · [Overview](plugins/automation-catalog/PLUGIN_OVERVIEW.md) |
| **OXI Auto Archive** | `auto-archive` | Thread Management | C *(oxi-public)* | [README](plugins/auto-archive/README.md) · [Overview](plugins/auto-archive/PLUGIN_OVERVIEW.md) |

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
- Display names, English descriptions, categories, and overviews match between `package.json` / `PLUGIN_OVERVIEW.md` and `marketplace.json`.
- Each release uses an immutable `<plugin-id>/vX.Y.Z` tag from `main` matching `package.json`, `package-lock.json`, and `marketplace.json` (`^X.Y.Z`).
- CI validates manifests, public hygiene, secrets, typechecks, unit tests, and plugin builds on GitHub-hosted runners without live provider accounts. See [docs/ci-selection.md](docs/ci-selection.md) and [docs/unified-protection.md](docs/unified-protection.md).

If these plugins are useful to you, please star [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins) on GitHub.

## License

MIT. Upstream attributions for vendored or forked components are preserved in [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
