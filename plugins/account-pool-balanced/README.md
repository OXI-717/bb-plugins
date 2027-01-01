# OXI Account Pool

Route BB agent sessions across multiple provider accounts with quota-aware balancing, primary and reserve tiers, per-account spend/usage caps, availability schedules, and session affinity.

## Key features

- **Multi-provider routing:** Supports Claude, Codex, Antigravity, Cursor, Devin Local CLI, Kimi, Z.AI, NeuralDeep, OpenCode Go, and Grok. Bring your own provider accounts, subscriptions, or API keys.
- **Quota tracking & smart failover:** Displays usage, reset timestamps, and saved usage-limit resets per account card where the provider reports them. Automatically switches to reserve accounts when caps or weekly/window limits are reached, or drains one account until exhaustion on demand.
- **Antigravity on equal terms:** Google accounts get the same quota scales, reserve role, spending limit and priorities. Sign-in stays with the official client on your machine, and a chat keeps its account and history. When that account is off or out of quota, the chat can go on elsewhere without the agent's memory of it, by hand or [by itself](docs/native-agy.md#moves-that-pooler-makes-itself).
- **Project-scoped policies & external clients:** Assign primary/reserve roles and restrictions per project, isolate client tokens to chosen accounts, and connect compatible external Claude Code or Codex clients through the local pool proxy.
- **Models under the owner's control:** Name the models of a provider that every chat may use. Any other one is refused until you open it on the page, for one chat and for 1, 4 or 24 hours. See [Models without approval](#models-without-approval).
- **VPN & maintenance aware:** Integrates optionally with OXI VPN Guard for fail-closed VPN admission checks and with OXI Pool Maintenance to queue turns during maintenance.

## Requirements and boundaries

- Requires BB 0.46.1+ and Node/npm. Do not enable BB's bundled `account-pool` alongside this plugin (both register `bb pool` and provider routes).
- Secrets, account order, and routing rules stay local to your BB server. Provider subscriptions and API keys are billed directly by each provider; this plugin does not increase upstream limits.
- Grok and Devin do not expose numeric quota telemetry and are omitted from the aggregate usage summary.

## Installation and recommended stack

Part of **Stack A · 24/7 Resilient Pool** (choose model -> balance pool -> check network):

- **[OXI Model Connections](https://github.com/OXI-717/bb-plugins/tree/main/plugins/model-connections)** — switch cleanly between local logins and pooled routes.
- **[OXI VPN Guard](https://github.com/OXI-717/bb-plugins/tree/main/plugins/vpn-guard)** — hold protected provider turns automatically when host VPN drops.
- **[OXI Pool Maintenance](https://github.com/OXI-717/bb-plugins/tree/main/plugins/pool-maintenance)** *(optional)* — queue BB dispatches during pool maintenance.
- **[OXI Provider Icons](https://github.com/OXI-717/bb-plugins/tree/main/plugins/oxi-provider-icons)** *(optional)* — draw theme-aware marks for custom pooled providers.

```sh
bb marketplace add git:https://github.com/OXI-717/bb-plugins@main
bb plugin install model-connections@oxi-public
bb plugin install account-pool-balanced@oxi-public
bb plugin install vpn-guard@oxi-public
# Optional:
# bb plugin install pool-maintenance@oxi-public
# bb plugin install oxi-provider-icons@oxi-public
```

See also [external clients](docs/external-clients.md), [headers between a caller and a provider](docs/provider-headers.md) and [updating Pooler](docs/updating.md).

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

See [updating Pooler](docs/updating.md) without stopping sessions.

## Antigravity accounts

Google accounts for Antigravity use the same rows, quota scales, cards, roles,
priorities, project rules and spending limits as Claude and Codex accounts. A new
chat goes to a permitted account that can start it. A chat that has begun stays
with its account, because the official client keeps the history there. The owner can
move it from the thread header.

Sign-in stays with Google's official client on the machine that runs the account.
**Add account** leads through it with buttons: machines, exit, sign-in on each, check. See
[connecting an Antigravity account](docs/antigravity.md).
What only these accounts have is under **Особенности Antigravity** in the card:
priority threads, callers, the sign-in machine, stuck places and the access check. Removal is a
[CLI command](docs/native-agy.md#removing-an-account). See
[Antigravity](docs/native-agy.md) and the [account card](NATIVE-ACCOUNT-SETTINGS.md).

## Google AI Ultra in OpenCode

The page can sign OpenCode in to a Google AI Ultra plan, show how long the
sign-in lasts, sign out and choose the allowed projects. The requests do not go
through the pool. The section is shown only where the `opencode-route` command is
installed. See [Google AI Ultra](docs/google-ultra.md).

## Addresses of the providers

`bb pool config set anthropicUpstreamBaseUrl <address>` and its counterparts for the other providers
take an https address on the provider's own server, with any path. The list of servers is in
[`src/upstream-hosts.ts`](src/upstream-hosts.ts). Before every request Pooler checks the address again,
and it follows no redirects.

To use a server of your own, such as a company gateway, name it in the environment of the BB
**server** and restart BB:

```sh
BB_POOL_UPSTREAM_ORIGINS="claude=https://gateway.example,grok=http://127.0.0.1:8080"
```

Each entry allows one origin (scheme, host and port) for one provider: `claude`, `codex`, `kimi`,
`zai`, `opencode-go`, `neuraldeep`, `cursor`, `devin` or `grok`. Only these entries may use http.
Then save the address with `bb pool config set`. When you remove an entry, requests stop going to
that server until you save another address.

An address saved before Pooler had this list goes on working. It can be changed only to an accepted
one. The Pooler page and `bb pool status` name every address that is not the provider's own.

## Reading the overview

The HTTP count comes from the hub’s `status.get.inFlight`. It includes
auxiliary HTTP requests. The queue sums per-account HTTP wait counts.
Antigravity reports active, queued and uncertain leases separately through
`native.accounts`. An active lease can keep a session warm between turns.
The lease counters alone cannot distinguish a running request from a warm
session, even when individual lease details are available.

Ready and enabled totals cover routed providers. Configured providers
include those with routing switched off. If the status refresh fails, the
overview hides its totals and marks any retained account cards as stale.
Native inventory errors remain visible even with routing switched off.

Cursor keeps its last quota observation during a refresh without extending
its lifetime or billing cycle. A failed usage check revokes the proof.
Optional plan metadata is independent of the usage result.

## Models without approval

Some plans give many models for one price per request or per token, and an agent may
pick an expensive one. In the section of a provider, **Models without approval** takes
the exact ids of the models that all chats may use. Everything else is refused. An
empty list, the default, limits nothing.

- Ids are compared whole, without the name of the provider in front. With `example-flash`
  on the list, `opencode-go/example-flash` passes, while `example-flash-free` and
  `example-flash-fast` do not. A request whose model cannot be read is refused as well.
- The check comes before the choice of an account, so a refusal does not pause an account,
  count as its error or move the chat. Model catalogs stay readable.
- The answer is an HTTP 400 with `x-bb-pool-error: POOL_MODEL_NOT_OPEN` and the same value in
  `error.code`; its `error.type` is `invalid_request_error`. Clients do not repeat it. Rely on the code; the text may change.
- The page lists recent refusals with the chat, the model and the time. **Allow this chat**
  opens that model for that chat for 1, 4 or 24 hours. For a client that names no chat, such
  as one with an issued key, the permission belongs to the key and its project, and ends when the key is revoked.
  It also ends by itself or with **Close now**. A response that has begun goes on to its end.
  The next request is refused, and so is one that still waits for a place.
- Before you set a list, make the default model of the client an open one. OpenCode may send the first request of a
  new chat to the default model of its configuration, whatever model the chat has, and asks a small model for the title.
- How it looks: a refusal [on a wide page](screenshots/models-refused-1280.png) and [on a phone](screenshots/models-refused-390.png),
  an open model [on a wide page](screenshots/models-opened-1280.png) and [on a phone](screenshots/models-opened-390.png).
- `bb pool models --json` prints `providers`, `grants` (`provider`, `model`, `threadId` or
  `client` with `projectId`, `grantedAt`, `expiresAt`) and `refusals`. Times are in milliseconds since 1970.
  The command only reads. Changes of the lists and permissions are in `bb pool journal`.

The setting exists for Claude, Codex, Kimi, Z.AI, OpenCode Go, NeuralDeep and Grok. Pooler
cannot read the model in requests of Cursor, Devin and Antigravity. While Codex has a list,
Pooler sends no Codex requests to a connected external pool, where it does not see the model.

**What this does not do.** It guards against spending by mistake, not against intent. BB tells
Pooler whether a call comes from a plugin or from a client, and plugins are refused. But a
command that an agent runs on the server is a client to BB, exactly like this page, so such an
agent could call the same method by itself. Every permission is in the journal. A chat that
does not go through Pooler at all (routing off, `bb pool bypass`, or the provider's own sign-in
on the machine) is not checked either.

## Why requests were refused

`bb pool refusals [--days <1..30>] [--provider <provider>] [--json]` shows the stops that were
open in the last 14 days, or in as many days as you ask for; each is counted whole, from its beginning. So with
`--days 1` the refusals of a stop that began two days ago are all in its count. A stop that only ended in this time, with an
answer to a waiting chat, is shown too. In JSON this is `"counts": "whole-stop"`. Times are in UTC.

```
Stops open between 2030-01-01 12:00 and 2030-01-15 12:00 UTC; each is counted whole, from its beginning
zai: 1 stop, 5 refusals (chat 5), 2 chats

1. zai, 2030-01-14 08:10 - 2030-01-14 10:05
   POOL_QUOTA_THRESHOLD · week: used 50%, threshold 50% (step 1) · opens 2030-01-14 10:00
   5 refusals · glm-5.2: 2 · longest wait 1 h 55 min
   Other providers open then: opencode-go, kimi
   thr_example1, thr_example2

Recorded since 2030-01-01 09:00.
```

- **A stop** is one cause of one provider. It ends when a refused caller is answered again, when the
  named opening time has passed, or after an hour without a refusal if no time was known.
- **The numbers** are those of the newest refusal text. `PROVIDER_429` is a
  refusal of the provider as it came, `POOL_RATE_LIMITED` the answer of Pooler after one; the number after a code is the one from the body of its answer.
- **Other providers open then** is checked once, when the stop begins for a project. It is a fact about
  that moment and no advice. `not checked` means that the check failed or has not run yet.
- **Not covered:** chats of Antigravity, which do not pass through this route; model lists, token counts
  and settings; a request that the client canceled; the spending limits of an issued key.
- The record is the private file `refusals.json` beside the other observations. It keeps 30 days and at most
  4,096 rows; a full record gives up its 256 oldest ones, and the command says how many were dropped. One caller
  has at most 32 rows that still wait for an answer; the last one takes further causes as `other model`. It holds ids of chats and projects, and no text
  of requests or answers, headers, keys, titles, account names or addresses.

## Public Codex resets

The monitor is off by default. To opt in, set `BB_POOL_CODEX_RESET_MONITOR=1`
in the Pooler **server** environment and restart it. Remove the setting to
disable the monitor. Each enabled server polls `codex-resets.com` once at
startup and then every five minutes. The request is separate from provider
traffic and contains no account information, cookies, or provider credentials.

The read-only `codexResets.status` RPC returns only the cached public metadata.
An announcement is not an executed reset, even after its scheduled time.
`latestReset` is confirmed by the external tracker, not by an account usage check
or OpenAI directly. On fetch failure or expiry, the last observation is marked
stale rather than offered as fresh evidence. The monitor never changes account
`resetAt`, credits, routing, or VPN settings, and does not launch tasks.

`GET /codex/reset-signal` (relative to the Pooler HTTP base) requires a
project-bound `autopilot` client token. `preparation` is an announcement only.
`ready` requires a new regular reset ID and fresh direct usage reports showing
an early drop in the same quota window on an account currently available to the
client's project. Historical IDs, banked credits, routine window expiry and
unavailable evidence do not qualify. The response has no account identifiers.
Readiness is not a reservation. A future queue consumer must enforce
`validUntil`, recheck admission and insert the stable `key` atomically with
its job to deduplicate across restarts. Pooler does not enqueue jobs.

The Codex settings show the public status above the local account rows.
Each row’s saved-reset badge uses that account’s reported credits only;
one available Codex credit detail counts as one unit, up to the reported total.

## Provider weekly defaults

In **Shared weekly rules** choose Codex or Claude, then edit the shared
rule. Both start off. Each account uses its own reported seven-day reset,
including a Codex window of 10,080 minutes in either slot. Without a known
reset, the initial ceiling applies. A personal weekly rule (including its
active temporary override) takes precedence. Remove the personal rule to
inherit again. Select **Clear shared rule** and save to restore the previous
fixed thresholds, account reserves and progressive caps for inheriting accounts.
Short windows, model quotas, other periods and actual provider limits remain
independent. The overview shows the range of inherited ceilings on enabled
accounts and the nearest scheduled step. Account details show the current
ceiling and source.

Read `config.get` and use the exact current `weeklyRules[provider]` or
`null` as `expected` in a separate `config.set` request. For example, to
start at 50%, then allow 80% and 95% of the same weekly allowance, send

```json
{
  "weeklyRuleChange": {
    "provider": "codex",
    "expected": null,
    "rule": {
      "mode": "scheduled",
      "ceiling": 50,
      "steps": [
        { "hoursBeforeReset": 48, "ceiling": 80 },
        { "hoursBeforeReset": 24, "ceiling": 95 }
      ]
    }
  }
}
```

Set `rule` to `null` to remove it. Conflicting edits fail. Reopen the editor
and check the latest value before retrying. Other configuration writes
preserve the rules. Provider rules live in a separate storage entry so older
servers can still read and save their settings. Older servers ignore these
rules and scoped exceptions. Reload open panels after a version change and
review saved policies when upgrading again.

These thresholds protect the work of this BB. They do not stop external team keys, which
are issued for named accounts: such a key works on Codex and Claude until the provider
refuses or its own remaining limit is reached. An operator can put the thresholds back in
force for one key.

See [pool thresholds and team keys](CLIENT-ACCOUNT-SCOPE.md#pool-thresholds-and-team-keys),
[changing the accounts behind an issued client key](CLIENT-ACCOUNT-SCOPE.md#changing-the-accounts-behind-an-issued-key)
and [limits of one client key](CLIENT-ACCOUNT-SCOPE.md#limits-of-one-client-key).

## Codex model discovery

Only Codex `GET /v1/models` uses the catalog queue. Each account can serve 24
readers at a time. Readers with the same credential, account, request and route
share a download already in progress. Each account runs at most four upstream
downloads and queues twenty more, with 64 queued across the hub. A reader that
waited for a download slot repeats every access check, including Guard, before
the download starts.

BB keeps a model list for each machine and refreshes it on its own, also when it
starts or a machine connects. It usually answers from the saved list first. These
background reads get at most half of an account's places: twelve readers and two
downloads. They start a queued download only when no other reader waits for one.
Pooler recognizes them by the credential it issued: the internal machine key,
bound to no project or session. Request headers do not matter. Sessions, projects
and issued clients are never background. A remote pool uses an issued client, so
Pooler cannot tell its background reads from others. BB also reads this way when
it has no saved list yet; that read has the same lower priority.

Authentication,
Guard, admission and transport share five seconds from HTTP arrival. Discovery does not
reserve inference capacity, participate in inference retry pacing, or feed
cached usage headers back into quota accounting. Account eligibility,
provider quota denials, other holds and maintenance still apply.

### Remembered catalogs for issued clients

The provider marks its catalogs `no-store`, so every read used to be a new download. A
client with an issued key could lose a turn when that took too long. Pooler therefore
keeps the last complete catalog of each account and kind of request in process memory.
This is a deliberate exception to `no-store`. Any successful read fills it; only issued
clients are answered from it, on `GET /v1/models` and for the list in
`GET /v1/subscription`. Sessions and machines of this BB still read from the provider.

| Age of the catalog | What an issued client gets |
|---|---|
| Up to 5 minutes | The remembered catalog |
| 5 to 10 minutes | The remembered catalog; the read also starts a refresh for later ones |
| 10 minutes to 6 hours | A refreshed catalog; the remembered one if the refresh fails for now or takes longer than two seconds from arrival |
| Over 6 hours | Only a new download |

Before each such answer Pooler selects the account as for any read and checks the key,
its accounts, project and purpose, the account's state, quota and exit profile, and
maintenance. A revoked key, a removed or disabled account and a changed scope stop at the
next read. The subscription applies the current model rules to every list. Nothing leaves
the server, so Guard, the exit and the account's sign-in are not used, and a VPN scope is
checked by its exit profile only. If any check fails, the request takes the ordinary way.

A refresh uses the key of the client that caused it and passes Guard and every other
check. Each account runs one at a time, and none starts by a timer. A timeout, a broken
connection, 429, a server error, an invalid catalog or an unanswered Guard check keeps the
remembered catalog; the account then rests for ten seconds before the next refresh. A 401
or 403 to a catalog request of the account, or a Guard refusal of a refresh, erases its
catalogs.

The kind of request is the upstream URL with `client_version`, the exit profile and the
forwarded headers except the media type, the coding and session identifiers. Which headers a
read of the model list carries is in [provider headers](docs/provider-headers.md). A read with
a session identifier, and an answer with `Vary: *` or without context windows, never use
the memory. It holds up to 64 catalogs and 16 MiB, drops the least recently used first and
is empty after a restart. The model catalog log shows `memory` or `stale` as the cache
outcome and marks a refresh with `refresh`.

### Reads that go to the provider

Every reader authenticates, selects an eligible account, obtains its current
credentials and passes network policy. For assigned routes the lookup runs
after host preparation inside the assigned transport's dispatch check. That
check includes a fresh Guard read, and another follows the response. A
missing dispatcher or changed route fails closed. Guard, scope, credential
and account checks also protect delivery after asynchronous work.

A read without a session prepares its route while its entry Guard check is still
running. Until that check allows it, Pooler sends nothing upstream, refreshes no
token and records no account choice. The dispatch check may join the entry check
only while that one is still running; otherwise it asks Guard again. Reads that
belong to a session wait for the entry check before an account is chosen.

Callers of one provider share a running Guard check for one second after it
starts. A later caller starts its own, with at most two running at a time. A
permission also settles an older check. A refusal, or evidence that the server
machine changed, disconnected or was removed, closes every running check of the
provider, including later ones. A call that only failed closes no other check.

Before and after each Guard decision, and for each assigned route, Pooler
observes which machine the server runs on. It reads the name from the `host-id`
file in the BB data directory, then the live machine record. BB's system configuration
gives the same name but waits for every remote access provider, so Pooler asks
it only until it has confirmed the name in the file. A disconnected machine gets
no Guard permission. A removed machine, a name that changes during the lookup
or an unusable file also closes assigned routes. No answer is cached.

Each hub holds up to 32 entries including in-progress reads. Only complete
HTTP 200 JSON catalogs with model metadata are reusable, for at most
30 seconds from upstream dispatch. Transfer, validation and upstream Age
consume that lifetime. Shorter max-age directives win. Private entries stay
within a single credential. No-store, no-cache, wildcard Vary and ambiguous
expiry suppress reuse here; [issued clients](#remembered-catalogs-for-issued-clients) are the exception to the first two. A list of IDs or a catalog without any explicit context
windows passes through uncached. Mixed catalogs retain optional fields exactly.
Full model instructions can exceed 512 KiB; the buffer grows on
demand up to 2 MiB of decoded bytes. Larger catalogs fail closed.
Pooler inflates a gzip or Brotli catalog in one pass after the last byte, because
stepwise decoding waits for the event loop at every step. A stream that ends
early is refused even if the decoded part is complete JSON.
Identical failed reads (transport, invalid catalog, 429 or server error)
back off for one second, up to five seconds for numeric Retry-After. Only
a deadline is retained. Discovery does not cycle through accounts on a
transport failure. The client can retry without clearing any cache.

The model catalog log reports stage durations, remaining dispatch budget,
cache outcome, bypass or local policy reason, request scope, age when
applicable, decoded and outgoing byte counts, HTTP status and
failure class. It excludes request and response data, keys and identities.
A failed read or one that took at least a second also lists the Guard checks it
waited for: random check ID, whether it joined a running check and how old that
was, waiting time, outcome, and the attempt and stage of a check still running.
The same ID appears in the `Account Pooler Guard permission` log line, which is
written for failures, repeated attempts and answers slower than a second.
`arrivedAt` is the time Pooler received the request; time that BB's event loop was
blocked before that is not visible to Pooler.

A read that took at least a second can also get a debug line,
`Account Pooler catalog timing`. Match it to the catalog line by `arrivedAt`, and by
`totalMs`, which equals `durationMs` there. It adds:

- `delivery`: the parts of that stage. `prepare` builds the response, `gzip` waits for
  the shared compression, `guard` is the Guard check after the response, `policy` the
  last account and credential check, `handover` the rest. `endedIn` names the last one.
- `gzip`: `used`, `skipped` (too little time), `late` (not ready in time), `busy` (no free
  place) or `failed`.
- `loop`: the longest time a due timer waited for the event loop, and when.
- `gc`: garbage collection pauses of the BB process during the read. It has their number,
  their total, the milliseconds in each stage and the four longest with kind, start and
  duration. Overlapping pauses count once. `n` numbers a pause, so the same one can be
  recognized in the lines of several reads. `partial` means that older ones are missing.

An overlap shows that two things happened at the same time, not that one caused the
other. All offsets are milliseconds since the read arrived. The line contains no
headers, bodies, names or identifiers. Pooler writes at most four in any minute;
`suppressed` counts the ones left out. It waits a moment after the read, because Node
reports a pause only afterwards.

A gateway can add a label for matching its own log. Pooler accepts only an
`X-Request-Id` of exactly 32 lowercase hexadecimal characters, such as nginx
`$request_id`, and logs `gateway`, the first 16 hexadecimal characters of its
SHA-256. The gateway must overwrite any incoming value and use a new one per
request. The label is unverified, decides nothing and is not sent upstream.
A 403 because no account is allowed for the project is logged separately as
`Account Pooler model catalog: project restricted`, at info level with failure
`project-restricted`. Other refusals keep `policy`, and provider refusals keep
`upstream`. The restriction itself is unchanged.
Errors, invalid payloads and expired entries never supply fallback data.
The cache stores body bytes and reconstructs fresh responses with JSON
content type and `Cache-Control: no-store`. Upstream cookies, request IDs
and quota headers are never replayed.

Clients offering gzip can receive a compressed catalog from 32 KiB up, including on
an uncacheable fill. Readers of one download share one compression, but each gets the
form it accepts. Each hub runs at most two compression jobs, and at most one of them for
background reads. A job waits for a worker thread and for BB's event loop twice, for the data and
for the ending, not again for every 16 KiB of output. Disconnects do not free a job slot until
compression finishes.

`Accept-Encoding` decides what else is possible
([RFC 9110 §12.5.3](https://www.rfc-editor.org/rfc/rfc9110#section-12.5.3)):

- Most clients also accept plain JSON. They get it when both jobs are taken or less than
  half of the five seconds is left. Compression that is already finished is still used.
  This saves one wait. It cannot help while the whole BB process stands still.
- `identity;q=0`, or `*;q=0` without `identity`, refuses plain JSON. Such a reader never
  gets it with HTTP 200. It waits for a compression job, may offer gzip with any weight,
  and also receives small catalogs compressed.
- A header that contradicts itself or does not parse is treated as unclear. The pool does
  not skip compression to save time, but falls back to plain JSON when gzip is impossible.

If a reader refuses plain JSON and gzip is impossible, it gets HTTP 406 with
`POOL_CATALOG_ENCODING`. That is the case without a usable gzip offer, with `no-transform`
in the request or the response, with a strong `ETag` and for a list of IDs. A failed
compression gives 503 with the same code, and the next read tries again. Either answer
follows the same checks after the response as a catalog and leaves it available to others.

Codex compares the catalog `ETag` literally with `X-Models-Etag` on inference
responses. A validated catalog carries one quoted upstream tag with at most
256 opaque bytes, even when storage is forbidden. Weak tags survive gzip.
For a strong tag the hub keeps the original uncompressed body, since changing
the content coding requires a distinct strong validator
([RFC 9110 §8.8.3.3](https://www.rfc-editor.org/rfc/rfc9110#section-8.8.3.3)).
If the transport already decoded a content coding, the hub omits the strong
tag. It never invents tags or logs their values. An unexpected upstream 304
fails as an incomplete catalog. Successful refreshes always include the body.

A private digest separates client credentials, issuance and policy revisions,
account and upstream credentials, project, scope, egress profile and version,
upstream URL including query, and forwarded headers including client version.
Credential rotation also separates still-valid grace credentials. Account
changes invalidate prior revisions even when the original value is restored.
Codex HTTP 401 or 403 invalidates the account's variants and prevents older
fills from publishing. Concurrent identical reads share transport until the
last reader leaves. Each reader can cancel independently.

### Host discovery with project-only accounts

BB can request a host catalog without a project. With only project-restricted
accounts this correctly returns 403 (scope `host`, policy reason `project`).
The CLI can then report an empty list. A trusted operator may explicitly
allow an enrolled machine to see one project's catalog, including its
model instructions. Only use a project whose metadata can be disclosed to
everyone with the machine credential. The setting replaces the complete list.

```sh
bb pool config set codexHostCatalogs '[{"hostId":"example-host","projectId":"example-project"}]'
bb pool config set codexHostCatalogs '[]'
```

The second command removes all bindings. The default is empty. Delegation
only applies to the internal machine credential on Codex GET
`/v1/models?client_version=<version>`. The query cannot select the project.
The project's normal account, quota, route and Guard checks still apply.
The hub verifies host enrollment before selection, at dispatch and before
delivery, including cache hits. An unavailable registry fails closed. Project, thread, external and inference
requests retain their own authority. Check the catalog log for scope
`delegated` and verify the client's model list before relying on the binding.

## Included Cursor models

For pooled `acp-oxi-cursor`, the standalone launcher limits model discovery and
selection to the current profile's reported included models. Refresh the
launcher separately on every client. A saved selection outside the list
requires an explicit new choice. Local Cursor sessions are unchanged.

See [Cursor routing and catalog configuration](docs/cursor-paths.md) for the
optional exact-ID restriction and [read-only usage](docs/provider-budgets.md)
for plan and billing details.

## Managed Antigravity quota

Pooler refreshes native quota through each enrolled account's existing catalog
admission and the official CLI quota command, even when nobody opens settings.
The default interval is 210 seconds. Use `bb pool config set nativeQuotaRefreshSeconds 240`
to select an interval from 180 to 240 seconds.
During maintenance, Pooler skips new collection requests.

The account row and card and `bb pool status --read-only --json` retain the
last accepted value and its observation and reset times. Check `quotaStatus`
and each window's `stale` flag before using it. After five minutes or the
window's reset, the last reading is historical. A failed refresh records a
fixed failure category. Provider Usage shows only current windows.

`native.quotaAlerts` contains up to 100 recent events for current windows at
70%, 85%, and 90% used, deduplicated by account, model group, window, reset time,
and threshold across plugin reloads. The optional BB Push Notifications plugin
gets one best-effort notification per observation with newly crossed levels.
Already recorded events remain deduplicated if shutdown or account disablement
interrupts push delivery. These events are only notifications. They never decide where or whether a session starts.

Whether an account can start a session follows from its last measurement and its
limits, the same as for Claude and Codex: a cap set with `bb pool account cap <account-id> <early> <late>`, a weekly
rule, personal limits and a schedule. At a limit only
priority threads start; an exhausted window is closed for everyone. A new chat then goes
to another permitted account. A chat that has begun has its history on its own account: with `pinnedFailover` on
Pooler moves it with its next message, and the agent starts there without its memory; with `pinnedFailover` off it waits until
the owner moves it. A reserve account is used when the primary ones cannot work and shortly before its weekly reset, within
the common reserve cap of 15% to 98%. A cap of `0 0` closes it to ordinary chats. See
[Quota and the choice of an account](docs/native-agy.md#quota-and-the-choice-of-an-account).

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

Use **Проверить процесс и освободить** under **Особенности Antigravity** in the account card, or run
`bb pool native check-stopped <lease-id>`. Pooler checks the exact expired
lease on its assigned host. A live process, missing identity, or unavailable
host leaves the lease in place. The CLI returns JSON and exit code 2 when
the lease is kept.

The same place offers **Освободить без подтверждения…** for one
uncertain lease. The dialog shows the account, lease ID, executor and host,
caller, age and reason for keeping the lease. It warns that another session
could start while the first is still running. **Releasing a lease does not
stop a process.** An unreachable host may still be running the original job.

Confirmation names one lease, its account and executor, and the revision
shown in the dialog. Pooler refuses active, queued, missing, mismatched and
changed leases. It repeats the ordinary host check where possible. If the
host proves a stop, Pooler reports an ordinary verified release.

For an emergency release, Pooler checks again inside the serialized write.
It keeps the lease during the first 60 seconds after startup or owner contact,
while the deadline is in the future, and during an unlock, diagnostic or
concurrent host check. A local host reply of `stopped: false` can mean a live
process. Pooler blocks on that reply and on an external host reporting a live
controller, active or substituted unit, or populated cgroup. These signals
remain in memory for five minutes even if the next check cannot reach the host.
If none of these protections apply, confirmation frees only the selected lease.

## Executor access and client trust

Open **Особенности Antigravity**, then the list under **Кто может запускать** in the account card to edit its task and model catalog
caller lists. Review additions and removals before saving. The server checks
the executor revision and refuses changes while it has active, queued or
uncertain leases. See [native account settings](NATIVE-ACCOUNT-SETTINGS.md).

Set **Приоритетные треды** in the same place to keep some of its sessions free for
BB threads chosen by title, or for all conductors. Ordinary threads, workers and
autopilot never take them. The change applies at once and stops no session. See
[priority threads](docs/native-agy.md#priority-threads).

These actions use the BB client boundary. Any program with BB client RPC
access can make the same calls as the settings page without a key or grant.
Pooler requires explicit client attribution for `native.leaseDetail`,
`native.releaseUncertain`, `native.executorCallers`, `native.updateCallers`,
`native.priorityReserve`, `native.priorityThreads` and
`native.updatePriorityReserve`.
Installed plugins have access to their existing allowlisted reads.

Use `bb pool` directly for manual attestation, executor configuration, priority
reserves and the full status snapshot. Use `status --read-only --json` for the
thread's project and `status --read-only --monitor --json` for pool-wide
monitoring, also from a BB schedule. Pass CLI credentials through stdin. The legacy `management`
subcommands remain available for existing scripts. See [management access](docs/management-access.md).

Emergency releases, caller edits and reserve changes are logged with bounded
metadata and recorded in `managementAudit` in the operator's
`bb pool native status --json` snapshot. The trail holds up to 64 entries for
14 days within 96 KiB.
`origin` identifies the access path: `bb-client`, or `operator-cli` for a reserve
changed with `bb pool native reserve`. Application refusals are
logged with their reason code. A failed trail write leaves the stored action
in effect and is retried on the next write. Verified releases use the usual
lease event history.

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
an unconfirmed operation. Operator attestation, or the release without confirmation
described above once the unlock is no longer running, remains the recovery path.
BB must support verified plugin RPC caller and abort context (0.48.1+); otherwise
this optional RPC refuses. See [Oxi Op's fixed mapping and limits](../oxi-op/README.md#prepared-native-tasks-optional-linux-default-off).
This source path does not activate prepared isolation or prove a live provider.
