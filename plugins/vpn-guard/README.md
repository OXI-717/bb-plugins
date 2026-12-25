# OXI VPN Guard

BB 0.46+ selected-machine admission control for Codex, Claude, Cursor, Devin, and Grok. Starts in Observe mode. Enforce mode holds new protected messages and stops running protected threads when the host VPN is unavailable. **Block** persists a manual override even with a connected VPN and in Observe mode; **Unblock** returns to the selected mode. Kimi and Z.AI remain available.

If a host cannot be read, running protected threads stop only after 90 seconds of continuous unobservability while new turns wait immediately. A failed traffic probe right after connected evidence acts on running work after 20 seconds of confirmation; other disconnected states and manual blocks act immediately. The panel opens in Russian for a Russian browser and in English for any other; the RU/EN switcher overrides this and its choice is remembered.

Optional global suspension for built-in Codex and Claude plugins requires explicit opt-in and automatically restores only confirmed Guard-owned disables after VPN recovers across all selected hosts. `Send-now` bypasses admission queuing; active connections and bridge processes are not guaranteed to terminate immediately. See [operations and limits](docs/operations.md) and the [shared UI standard](../../docs/plugin-ui-standard.md). Built from the public BB Plugin SDK; state reading follows Account Pooler policy (MIT).

## Plugin-only network protection

Enable `bb pool config set vpnGuardEnabled true` (**Obey VPN Guard**) after upgrading both plugins and select the pool server host inside VPN Guard. Guard covers native and pooled Cursor/Devin/Grok aliases and supplies an uncached network decision for the pool server:

- When manually blocked or when Guard is unavailable, malformed, or timed out, linked Account Pooler fails closed for protected upstream calls (temporary local `503`) and cancels retained owned traffic on the next policy check.
- Kimi and Z.AI remain independent. If Guard loses connection to the pool server, manual blocking still governs BB threads directly.
- Automatic recovery uses ordinary BB admission and preserves manual blocks and newer user activity. See [recovery policy](../../docs/pool-errors.md) and [implemented guarantees and limits](../../docs/vpn-plugin-protection-limits.md).
- `networkDecision` and `networkDecisionV2` accept `grok` as a protected provider under the same pool, VPN, and manual-block checks; unknown provider names remain rejected by the contract.
- No BB core rebuild or OS firewall change is required; direct/native `Send-now` and independent maintenance remain outside the strict guarantee.
