# OXI Federation (experimental)

Browse and follow projects from independent BB servers inside a single thread tree over configured SSH bridges, while keeping every chat, provider runtime, and permission check on its owning server.

## Key features

- **Unified multi-server sidebar:** Displays projects and remote machines from linked BB servers alongside local projects in the standard thread tree and Settings -> Machines view.
- **Remote thread attach picker:** Attach relevant remote threads to any local discussion directly from the right panel so cross-server context stays one click away.
- **Strict server ownership:** Native sessions, thread creation, and permission approvals remain on the remote server that owns the project. Files, attachments, terminals, and unrelated plugin actions are not federated.
- **Safe defaults:** Disabled and read-only until explicitly configured with server labels, remote project IDs, bridge machine IDs, and SSH targets.

## Requirements & boundaries

- Requires BB 0.50.1+ (Plugin SDK `>=0.6.157`). Experimental; requires SSH bridge reachability between enrolled hosts.
- Ordinary agent tools and the local `bb` CLI continue addressing their own server unless invoked through the federation bridge CLI.

Full setup, bridge architecture, and permission model: [Federation Pilot README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/federation-pilot/README.md).

## Recommended Stack

Part of **Stack C · Multi-Host Federation & Automation Control** (project -> thread tree -> federation & automations):

- **[OXI Projects](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-projects)** — pair cross-server sessions with GitHub, Linear, and Jira issue boards.
- **[OXI Session Tree](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-thread-list)** — organize multi-machine and federated threads under per-project machine groups.
- **[OXI Automation Catalog](https://github.com/OXI-717/bb-plugins/tree/main/plugins/automation-catalog)** — inspect scheduled automations across every host in one panel.
- **[OXI Auto Archive](https://github.com/OXI-717/bb-plugins/tree/main/plugins/auto-archive)** *(optional, `oxi-public` only)* — keep long-running workspaces clean safely.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install oxi-projects@oxi-public
bb plugin install oxi-thread-list@oxi-public
bb plugin install federation-pilot@oxi-public
bb plugin install automation-catalog@oxi-public
# Optional (oxi-public only): bb plugin install auto-archive@oxi-public
```

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
