# OXI Account Pool

Route BB agent sessions across multiple provider accounts with quota-aware balancing, primary and reserve tiers, per-account spend/usage caps, availability schedules, and session affinity.

## Key features

- **Multi-provider routing:** Supports Claude, Codex, Antigravity, Cursor, Devin Local CLI, Kimi, Z.AI, OpenCode Go, and Grok. Bring your own provider accounts, subscriptions, or API keys.
- **Quota tracking & smart failover:** Displays live usage, reset timestamps, and saved usage-limit resets per account card. Automatically switches to reserve accounts when caps or weekly/window limits are reached, or drains one account until exhaustion on demand.
- **Project-scoped policies & external clients:** Assign primary/reserve roles and restrictions per project, isolate client tokens to chosen accounts, and connect compatible external Claude Code or Codex clients through the local pool proxy.
- **VPN & maintenance aware:** Integrates optionally with OXI VPN Guard for fail-closed VPN admission checks and with OXI Pool Maintenance to queue turns safely during upgrades.

## Requirements & boundaries

- Requires BB 0.46.1+ and Node/npm. Do not enable BB's bundled `account-pool` alongside this plugin (both register `bb pool` and provider routes).
- Secrets, account order, and routing rules stay local to your BB server. Provider subscriptions and API keys are billed directly by each provider; this plugin does not increase upstream limits.
- Grok and Devin do not expose numeric quota telemetry and are omitted from the aggregate usage summary.

Full setup, standalone clients, VPN policy, and upgrade scripts: [Account Pool README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/account-pool-balanced/README.md) · [External Clients](https://github.com/OXI-717/bb-plugins/blob/main/plugins/account-pool-balanced/docs/external-clients.md) · [Upgrade Guide](https://github.com/OXI-717/bb-plugins/blob/main/scripts/UPGRADE-POOL.md).

## Recommended Stack

- **[OXI Model Connections](https://github.com/OXI-717/bb-plugins/tree/main/plugins/model-connections)** — switch cleanly between local provider logins and pooled Account Pool routes.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — hold protected provider turns automatically whenever your host VPN drops.
- **[OXI Pool Maintenance](https://github.com/OXI-717/bb-plugins/tree/main/plugins/pool-maintenance)** — pause and queue BB turns cleanly during pool upgrades without losing history.
- **[OXI Provider Icons](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-provider-icons)** — render crisp theme-aware marks for custom pooled providers in BB's pickers.

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
