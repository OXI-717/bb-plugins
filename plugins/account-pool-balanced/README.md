# Account quotas

Open an account’s **Details → Weekly rule** to keep the pool defaults, set a
fixed ceiling, or set steps relative to the provider’s weekly reset. Each
percentage is a cumulative share of the provider’s weekly allowance. For
example, 50% initially, 65% with 48 hours left, and 80% with 24 hours left.

On a configured rule, **Change ceiling now** applies until the next step or
the reset. The recurring rule stays in place for the next cycle. On Cursor,
steps follow the billing cycle reset reported by the provider. If the
reset is unknown, the initial ceiling applies to reported weekly usage and
temporary overrides are unavailable. The rule replaces the shared weekly
reserve and progressive weekly cap for that account while selected. Shorter
windows, model-specific quotas, other existing quota windows, and provider
limits still apply independently.

## Managed Antigravity quota

Pooler refreshes native quota through each enrolled account's existing catalog
admission and the official CLI quota command, even when nobody opens settings.
The default interval is 210 seconds. Use `bb pool config set nativeQuotaRefreshSeconds 240`
with the existing configuration grant to select an interval from 180 to 240 seconds.
During maintenance, Pooler skips new collection requests.

The native settings card and `bb pool status --read-only --json` retain the
last accepted value and its observation and reset times. Check `quotaStatus`
and each window's `stale` flag before using it. After five minutes or the
window's reset, the last reading is historical. A failed refresh records a
fixed failure category. Provider Usage shows only current windows.

`native.quotaAlerts` contains up to 100 recent events for current windows at
70%, 85%, and 90% used, deduplicated by account, model group, window, reset time,
and threshold across plugin reloads. The optional BB Push Notifications plugin
gets one best-effort notification per observation with newly crossed levels.
Already recorded events remain deduplicated if shutdown or account disablement
interrupts push delivery. These events never take part in admission or enable disabled executors.
Executor choice uses one signal from them: while an account has a 90% event in a window
that has not reset, a new native session prefers another executor that is permitted for the
same host and project. If every candidate is under pressure, or only one exists, the usual
order applies, so an alert never blocks work. The preference ends when the window resets.

The Grok ACP environment keeps its isolated `GROK_HOME` even without a Grok account.
Pooler asks each machine for that directory once, re-verifies it after ten minutes, and
bounds the lookup to three seconds so it stays inside BB's five-second environment budget.

# Disabled accounts

A disabled account stays in Settings, where it can be enabled again or removed.
Elsewhere it is neither polled nor shown. That covers Provider Usage, the read-only
status, the diagnostics report, the budget endpoints for clients and the thread
account picker. In the read-only status, a native account with no enabled executor
is omitted unless it still holds a lease that needs recovery.

# Grok routing default

Until the routing switch for Grok is set explicitly, Grok routes through the pool only
while an enabled Grok account exists. With no such account, the `acp-grok` environment
is left untouched and no machine is asked for the isolated Grok directory.

# Recovering a native lease

Use **Check process and release** in Pooler settings, or run
`bb pool native check-stopped <lease-id>`. Pooler checks the exact expired
lease on its assigned host. A live process, missing identity, or unavailable
host leaves the lease in place. The CLI returns JSON and exit code 2 when
the lease is kept.

Manual `attest-stopped --confirmed` still requires the existing operator
grant. Replacing this override requires a verified BB owner signal or another
explicit authorization capability. The general SDK client caller is not
sufficient to authorize an override.

# Optional automatic prepared-native unlock

A prepared executor can explicitly add `unlock` with a fixed Oxi Op access
`profile` and `operation: "prepared-native-keyring-unlock"`. Absence is the default;
existing executors, accounts and ordinary native admission are unchanged.
Only task admission can issue `unlock-start`. The server owns the operation
profile and full immutable execution tuple; the caller supplies only its existing
lease ID. One issued request and its consume state are persisted in the existing
native lease registry before lookup. The Oxi Op plugin must consume through the
verified plugin-only SDK RPC after the same actual policy checks. Client RPC,
catalog, expiry, policy revocation and a failed durable write cannot obtain it.

The finite operation uses a deadline at most 25 seconds and no later than the
issuing lease. Polling cannot extend that operation deadline. No retry or fallback
is performed. `unlock-cancel`, RPC loss, expiry and restart retain an uncertain
slot when cleanup cannot be proven. A caller's `stopped: true` alone cannot release
an unconfirmed operation. Existing operator attestation remains the recovery path.
BB must support verified plugin RPC caller and abort context (0.48.1+); otherwise
this optional RPC refuses. See [Oxi Op's fixed mapping and limits](../oxi-op/README.md#prepared-native-tasks-optional-linux-default-off).
This source path does not activate prepared isolation or prove a live provider.
