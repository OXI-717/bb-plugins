# Pooled provider readiness

`bb pool readiness --read-only --json` returns `scope: "project"`, `projectId`
and an `entries` array with one record per provider. An optional `--project <id>`
must match the BB CLI context and the server's thread record. Each record
includes `accountIds` visible in that scope (including managed native accounts
under `agy`), not a promise that an account has capacity or supports a model.
Do not consume results from a different or missing project binding.
The administrative `bb pool readiness --json` returns the array directly.
Pass `--project <id>` to inspect routing for a specific project.

The snapshot uses existing project access, roles, schedules, quota thresholds,
reserve rules and cooldowns. Inspection does not finish a drain, change flags,
select an account, refresh quota or send a provider request. Existing network
policy is checked and stored credentials must be readable. A failed network
check produces a fixed reason rather than propagating diagnostic contents.

Antigravity (`agy`) is judged by the accounts of the official client while Pooler manages it, with the same admission as a new chat of
the project. It is ready while one [group of models](native-agy.md#two-groups-of-models) takes new chats on one account; full slots and a
missing reading do not make it unready, because a chat then waits or starts. The record has one more field, `groups`:

```json
{"provider":"agy","ready":true,"reason":"ready","groups":[{"group":"gemini","ready":false,"opensAt":1790000000000},{"group":"claude","ready":true,"opensAt":null}]}
```

`opensAt` is the earliest time at which a closed group takes chats again, or `null` if none is known. VPN Guard is asked at the start of a
session, on its machine, and not here. Records of the other providers have no `groups`.

Readiness is advisory and provider-level, not a model catalog or a guarantee
that a request will succeed. Dispatch still enforces its current model-family
quota, capacity, purpose and project rules. Native BB separately checks launcher
installation on the selected machine. No request contents
or credentials are included in this readiness response.

When routing is enabled, managed launch environments keep the pool endpoint and
scoped credentials even when every account is unavailable. This prevents a
missing pool account from silently selecting a local provider login. An explicit
routing disable or existing per-thread bypass retains its prior behavior.

Compatible native BB readiness consumers pass the selected project to the
existing experimental environment-health contribution and understand negative
status. Older BB versions omit project context; the plugin withholds a positive
proxy-health answer on denial rather than presenting a negative answer as ready.
Native picker filtering and periodic checks require the corresponding BB core
change; installing this plugin alone does not update the picker. No separate
provider-selection plugin is required or enabled.
