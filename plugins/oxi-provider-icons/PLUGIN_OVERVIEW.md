# OXI Provider Icons

Draw crisp, theme-aware local vector marks for custom OXI agent provider IDs across BB's model picker and built-in provider usage header — with zero network calls or runtime overhead.

## Key features

- **Native BB rendering:** Uses BB's shared provider icon resolver and native mask-span pattern so light/dark themes stay sharp and touch/click hit-testing is never disturbed.
- **Non-intrusive coverage:** Supplies local artwork for custom OXI provider IDs while preserving BB's built-in marks (`codex`, `claude-code`, `acp-cursor`), Grok, and unknown IDs unchanged.
- **Zero backend footprint:** Presentation-only plugin with no settings, storage, network access, or background workers. Disabling the plugin immediately restores default host artwork everywhere.

## Requirements

- Requires BB 0.50.1+. Install and enable; no configuration is needed.

Icon registry, licensing, and development checks: [OXI Provider Icons README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/oxi-provider-icons/README.md).

## Recommended Stack

Optional companion in **Stack A · 24/7 Resilient Pool**:

- **[OXI Account Pool](https://github.com/OXI-717/bb-plugins/tree/main/plugins/account-pool-balanced)** — pair custom multi-provider pool adapters with recognizable icons.
- **[OXI Model Connections](https://github.com/OXI-717/bb-plugins/tree/main/plugins/model-connections)** — scan local and pooled provider routes visually at a glance.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — protect pooled routes on VPN loss.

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
