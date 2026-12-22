# OXI VPN Guard

Host-local VPN admission control for BB agents running Codex, Claude, Cursor, Devin, and Grok. Starts safely in Observe mode and switches to Enforce mode when you are ready to hold or stop protected turns on VPN loss.

## Key features

- **Observe-first & manual override:** Inspect host VPN status across selected machines before enabling enforcement. Use **Block** / **Unblock** for a persistent manual override even when VPN is connected or in Observe mode.
- **Smart anti-flap protection:** Unreadable hosts pause new turns immediately and stop running turns after 90s of continuous unobservability; failed traffic probes act after 20s confirmation; explicit disconnected states and manual blocks act immediately. Unprotected providers (such as Kimi and Z.AI) remain available.
- **Fail-closed Account Pool integration:** Link with OXI Account Pool (`bb pool config set vpnGuardEnabled true`) so pooled upstream calls receive a temporary local `503` and owned streams cancel automatically when Guard blocks or is unavailable.
- **Optional native suspension & clean recovery:** Optionally suspend built-in Codex/Claude plugins globally during VPN outages and automatically restore Guard-owned disables once VPN recovers across all selected hosts.

## Requirements & boundaries

- Requires BB 0.46+ and Node/npm. Provides an RU/EN interface toggle inside the panel.
- Operates at the BB dispatch and pool admission layer — it does not replace an OS-level network kill switch, and BB's `Send-now` bypasses queuing. Works standalone or with Account Pool; no external automation controller is required.

Full operations, guarantees, and limits: [VPN Guard README](https://github.com/OXI-717/bb-plugins/blob/main/plugins/vpn-guard/README.md) · [Operations Guide](https://github.com/OXI-717/bb-plugins/blob/main/plugins/vpn-guard/docs/operations.md) · [Protection Limits](https://github.com/OXI-717/bb-plugins/blob/main/docs/vpn-plugin-protection-limits.md).

## Recommended Stack

- **[OXI Account Pool](https://github.com/OXI-717/bb-plugins/tree/main/plugins/account-pool-balanced)** — enforce fail-closed VPN policy on pooled provider requests and account refreshes.
- **[OXI Model Connections](https://github.com/OXI-717/bb-plugins/tree/main/plugins/model-connections)** — switch quickly to non-VPN providers when protected routes are paused.
- **[OXI 1Password](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-op)** — keep host credentials and tokens protected alongside VPN admission control.

Full stack recipes, documentation & issues — star on GitHub if useful: [OXI-717/bb-plugins](https://github.com/OXI-717/bb-plugins)
