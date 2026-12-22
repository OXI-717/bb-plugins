# OXI Session Tree

Enhance BB's sidebar with project-first machine grouping, thread role badges, and safe session recovery controls — built purely on BB's public sidebar provider SDK with one-click fallback to the built-in list.

## Key features

- **Project-first machine groups:** Toggle machine grouping globally or override it per project (inherit, group by machine, or flat). Child threads stay nested under their parent even when executing on another host.
- **Thread roles & starting prompts:** Tag threads as Standard, Orchestrator, or Conductor with calm, accessible color accents (while keeping failed/stopped sessions clearly marked in destructive red) and trigger role prompts safely on idle threads.
- **Safe session recovery:** Restart stuck sessions with bounded stop-wait-clear flow, verify Antigravity execution admission with Account Pool, and resume failed/stopped turns directly from row or header menus.
- **Zero-polling efficiency:** Reorganizes BB's existing sidebar feed without extra polling, history reads, or model calls, and imports your existing list preferences on first load.

## Requirements

- Requires BB 0.49+. Select **OXI Session Tree** under BB Settings -> Sidebar -> Thread list; BB's bundled list remains available at any time.

Full controls, role styling, and upgrade notes: [OXI Session Tree README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/oxi-thread-list/README.md).

## Recommended Stack

Part of **Stack C · Multi-Host Federation & Automation Control** (project -> thread tree -> federation & automations):

- **[OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects)** — share custom machine marks and open project task drawers next to organized trees.
- **[OXI Federation](https://github.com/OXI-717/bb-plugins/tree/main/plugins/federation-pilot)** — keep threads from independent BB servers neatly grouped alongside local hosts.
- **[OXI Automation Catalog](https://github.com/OXI-717/bb-plugins/tree/main/plugins/automation-catalog)** — monitor recurring schedules and audit history across hosts.
- **[OXI Auto Archive](https://github.com/OXI-717/bb-plugins/tree/main/plugins/auto-archive)** *(optional, `oxi-public` only)* — prune stale branches while protecting permanent role threads.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-thread-list@oxi-public
bb plugin install federation-pilot@oxi-public
bb plugin install automation-catalog@oxi-public
# Optional (oxi-public only): bb plugin install auto-archive@oxi-public
```

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
