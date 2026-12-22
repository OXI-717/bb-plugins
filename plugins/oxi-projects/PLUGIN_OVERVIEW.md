# OXI Projects

Bring project tasks, repositories, and agent sessions together inside BB. Connect GitHub Issues, Linear, and Jira independently per project and launch structured agent sessions directly from task cards.

## Key features

- **Multi-tracker task boards:** View and manage GitHub, Linear, and Jira issues per project or across all projects in a unified Kanban/list view, with side-panel task drawers right beside active conversations.
- **Per-repository GitHub accounts:** Bind each repository to its own GitHub account cleanly without toggling global CLI credentials.
- **Guided session launcher:** Prepare native agent sessions directly from a task with explicit model, provider, and host environment selection.
- **Optional modular integrations:** Thread machine marks, project health checks, memory, autopilot, and TaskNotes integrations start disabled and opt in through plugin settings.

## Requirements

- Requires BB 0.46+ and Node/npm. GitHub, Linear, and Jira credentials are configured per project only for the trackers you choose to connect.

Full setup, CLI commands, and tracker configuration: [OXI Projects README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/oxi-projects/README.md).

## Recommended Stack

Anchor of **Stack B · Zero-Secret-Leak Autonomous Ops** and **Stack C · Multi-Host Federation & Automation Control**:

- **[OXI 1Password](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-op)** *(Stack B)* — keep project API credentials out of agent prompts and git files.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** *(Stack B)* — pause protected provider turns automatically on VPN loss.
- **[OXI Session Tree](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-thread-list)** *(Stack C)* — group project threads by machine with shared machine marks and roles.
- **[OXI Federation](https://github.com/OXI-717/bb-plugins/tree/main/plugins/federation-pilot)** & **[OXI Automation Catalog](https://github.com/OXI-717/bb-plugins/tree/main/plugins/automation-catalog)** *(Stack C)* — connect remote BB servers and cross-host schedules.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-thread-list@oxi-public
bb plugin install federation-pilot@oxi-public
bb plugin install automation-catalog@oxi-public
# Optional (oxi-public only): bb plugin install auto-archive@oxi-public
```

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
