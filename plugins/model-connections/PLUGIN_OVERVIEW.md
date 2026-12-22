# OXI Model Connections

A dedicated model and route chooser for BB that groups local provider logins and active OXI Account Pool routes side by side, with instant search and per-machine visibility controls.

## Key features

- **Clear route grouping:** Separates **Local connections** (provider logins ready on the selected host), **Pooler** (enabled Account Pool routes with active accounts), and **Hidden & unavailable** entries without patching or hiding BB's native model menu.
- **Safe in-thread model switching:** Selecting another model on the current provider updates the thread's sticky model and reasoning via BB's public SDK without interrupting the active turn.
- **Explicit cross-provider handoff:** Choosing a different provider opens BB's native new-thread composer pre-linked to the source thread and workspace so you can review prompt, environment, and permissions before starting.
- **Fail-closed routing snapshots:** Revalidates routing before mutating state and never mislabels an unavailable pooled route as local. Stores only visibility preferences and creation receipts — never API keys or emails.

## CLI & requirements

- Requires BB 0.50.1+ and Node/npm. Works standalone for local providers and integrates read-only with OXI Account Pool (`status.get`, `thread.account`).
- Inspect available routes via `bb model-connections list --host <MACHINE_ID> --json` or `bb model-connections list --thread <THREAD_ID> --json`.

Full setup, RPC reference, and development guide: [Model Connections README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/model-connections/README.md).

## Recommended Stack

- **[OXI Account Pool](https://github.com/OXI-717/bb-plugins/tree/main/plugins/account-pool-balanced)** — populate the Pooler group with quota-balanced multi-account routes.
- **[OXI Provider Icons](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-provider-icons)** — display crisp local provider artwork across the chooser and usage bar.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — protect chosen provider routes automatically when host VPN connectivity changes.

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
