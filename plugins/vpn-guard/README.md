# OXI VPN Guard

BB 0.46+ selected-machine admission control for Codex, Claude, Cursor, Devin, and Grok. Starts in Observe mode. Enforce mode holds new protected messages and stops running protected threads when the host VPN is unavailable. **Block** persists a manual override even with a connected VPN and in Observe mode; **Unblock** returns to the selected mode. Kimi and Z.AI remain available.

If a host cannot be read, running protected threads stop only after 90 seconds of continuous unobservability while new turns wait immediately. A failed traffic probe right after connected evidence acts on running work after 20 seconds of confirmation; other disconnected states and manual blocks act immediately. The panel opens in Russian for a Russian browser and in English for any other; the RU/EN switcher overrides this and its choice is remembered.

Optional global suspension for built-in Codex and Claude plugins requires explicit opt-in and automatically restores only confirmed Guard-owned disables after VPN recovers across all selected hosts. `Send-now` bypasses admission queuing; active connections and bridge processes are not guaranteed to terminate immediately. See [operations and limits](docs/operations.md) and the [shared UI standard](../../docs/plugin-ui-standard.md). Built from the public BB Plugin SDK; state reading follows Account Pooler policy (MIT).

VPN Guard controls BB dispatch and pool admission; it does not replace an OS-level network kill switch. It works on its own or with Account Pool, and needs no external automation controller. Every protected machine needs a trusted writer of its VPN state. On macOS, Guard also recognizes INCY, Happ and a Tailscale exit node by itself. Both are described in [operations](docs/operations.md).

## Install

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install vpn-guard@oxi-public
```

Requires BB 0.46+ and Node/npm. Nothing is enforced until you select machines and switch to Enforce.

## Plugin-only network protection

Enable `bb pool config set vpnGuardEnabled true` (**Obey VPN Guard**) after upgrading both plugins and select the pool server host inside VPN Guard. Guard covers native and pooled Cursor/Devin/Grok aliases and supplies an uncached network decision for the pool server:

- When manually blocked or when Guard is unavailable, malformed, or timed out, linked Account Pooler fails closed for protected upstream calls (temporary local `503`) and cancels retained owned traffic on the next policy check.
- Kimi and Z.AI remain independent. If Guard loses connection to the pool server, manual blocking still governs BB threads directly.
- Automatic recovery uses ordinary BB admission and preserves manual blocks and newer user activity. See [recovery policy](../../docs/pool-errors.md) and [implemented guarantees and limits](../../docs/vpn-plugin-protection-limits.md).
- `networkDecision` and `networkDecisionV2` accept `grok` as a protected provider under the same pool, VPN, and manual-block checks; unknown provider names remain rejected by the contract.
- No BB core rebuild or OS firewall change is required; direct/native `Send-now` and independent maintenance remain outside the strict guarantee.

## Log of released protection

Every release or weakening of protection is written to a separate log: when it happened, what changed from what to what, and who asked for it. It covers a released manual block, the switch to Observe, a machine that is no longer protected or goes out directly, native plugin suspension that is turned off, and what Guard itself releases after the VPN returns. The page shows the latest entries under "Released or weakened protection", `bb vpn-guard status` returns them as `changes`, and BB's plugin log gets one line for each.

- Another BB plugin is named by BB itself. Other plugins can read and strengthen protection, but Guard refuses to release or weaken it for them.
- A thread or a `bb` command is recorded as the client reports itself, and the entry says so. The page cannot be told from other BB clients.
- The log shows that protection was released. It does not stop anyone who acts on behalf of the BB owner.

## Works well with

Install any of these with `bb plugin install <id>@oxi-public`. The [plugin stacks](../../README.md#3-curated-plugin-stacks) show complete sets.

- [OXI Account Pool](../account-pool-balanced/README.md) (`account-pool-balanced`): fail-closed VPN checks on pooled requests and account refreshes.
- [OXI Model Connections](../model-connections/README.md) (`model-connections`): switch to an unprotected local or pooled route when the VPN drops.
- [OXI 1Password](../oxi-op/README.md) (`oxi-op`): combine machine VPN admission with project-scoped secret approvals.
- [OXI Projects](../oxi-projects/README.md) (`oxi-projects`): bind repositories and tasks to each project.
