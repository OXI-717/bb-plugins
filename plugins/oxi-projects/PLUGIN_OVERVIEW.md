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

- **[OXI Session Tree](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-thread-list)** — display project threads grouped by machine with shared machine marks and thread roles.
- **[OXI Automation Catalog](https://github.com/OXI-717/bb-plugins/tree/main/plugins/automation-catalog)** — monitor recurring project jobs and execution history alongside task boards.
- **[OXI 1Password](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-op)** — store per-project API credentials safely outside repository files and agent prompts.

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
