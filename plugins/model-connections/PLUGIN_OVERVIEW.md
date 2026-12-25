# OXI Model Connections

A dedicated model and route chooser for BB that groups local provider logins and active OXI Account Pool routes side by side, with instant search and per-machine visibility controls.

## Key features

- **Clear route grouping:** Separates **Local connections** (provider logins ready on the selected host), **Pooler** (Account Pool routes with enabled accounts, or its external Codex pool), and **Hidden & unavailable** entries without patching or hiding BB's native model menu.
- **Safe in-thread model switching:** Selecting another model on the current provider updates the thread's sticky model and reasoning via BB's public SDK without interrupting the active turn.
- **Explicit cross-provider handoff:** Choosing a different provider opens BB's native new-thread composer pre-linked to the source thread and workspace so you can review prompt, environment, and permissions before starting.
- **Fail-closed routing snapshots:** Revalidates routing before mutating state and never mislabels an unavailable pooled route as local. Stores only visibility preferences and creation receipts — never API keys or emails.

## CLI & requirements

- Requires BB 0.46.1+ (Plugin SDK `>=0.6.49`) and Node/npm. Works standalone for local providers and integrates read-only with OXI Account Pool (`status.get`, `thread.account`).
- Inspect available routes via `bb model-connections list --host <MACHINE_ID> --json` or `bb model-connections list --thread <THREAD_ID> --json`.

Full setup, RPC reference, and development guide: [Model Connections README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/model-connections/README.md).

## Recommended Stack

Part of **Stack A · 24/7 Resilient Pool** (choose model -> balance pool -> check network):

- **[OXI Account Pool](https://github.com/OXI-717/bb-plugins/tree/main/plugins/account-pool-balanced)** — populate the Pooler group with quota-balanced multi-account routes (disable BB's built-in `account-pool` first).
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — enforce host VPN admission control on chosen protected routes.
- **[OXI Pool Maintenance](https://github.com/OXI-717/bb-plugins/tree/main/plugins/pool-maintenance)** *(optional)* — hold turns cleanly during pool upgrades.
- **[OXI Provider Icons](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-provider-icons)** *(optional)* — display local theme-aware marks in the picker and usage header.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install model-connections@oxi-public
bb plugin install account-pool-balanced@oxi-public
bb plugin install vpn-guard@oxi-public
# Optional:
# bb plugin install pool-maintenance@oxi-public
# bb plugin install oxi-provider-icons@oxi-public
```

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
