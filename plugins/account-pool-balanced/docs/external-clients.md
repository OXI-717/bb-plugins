# External clients and standalone server

The pool can serve agents launched outside BB. Use the BB-hosted pool to share its existing accounts, or run the standalone server without BB. Both hosts use the same hub, adapters, quota routing and affinity code. Devin Local CLI support starts with `account-pool-balanced/v0.4.0`; standalone and Devin cloud support are experimental.

## Share a BB pool

With version 0.3.0 or later, create a separate client credential:

```sh
bb pool client add orca --output /secure/client.token
```

The output file is created on the **BB server**, exclusively with mode 0600. Transfer it privately to the client machine. It contains only a pool credential, never a provider login. The base URL is `https://YOUR_BB_SERVER/api/v1/plugins/account-pool-balanced/http`. Verify the BB server is reachable from the client; this command does not expose ports or configure TLS. External credentials survive BB host inventory pruning. Revoke with `bb pool client revoke orca`; subsequent requests are rejected immediately. Already accepted requests can finish. Revocation also forgets the saved exits of that client's conversations. A client may hold a quarter of the [saved routes](account-egress.md), 16,384 decisions in the plugin database. Past that share, its new conversations on an assigned exit get `503` until the key is revoked; its earlier conversations, other clients and BB threads go on.

Pool credentials are for trusted clients belonging to the operator. Their server-side project and purpose binding, account policies and quota rules determine access; this is not a tenant billing or isolation system. Use a separate pool for untrusted tenants.

An operator can [limit what one key may spend](../CLIENT-ACCOUNT-SCOPE.md#limits-of-one-client-key): its simultaneous requests, its requests over 5 and 24 hours, and the share of the account's quota that it must leave for other work.

For an external pilot restricted to specific accounts and a dedicated exit, see
[server-owned account scope](../CLIENT-ACCOUNT-SCOPE.md). The BB issuance command
accepts `--account-scope-json`; scope requires a project and survives rotation.
The scope is an account allowlist, not a spending budget. An operator can later
[change the accounts](../CLIENT-ACCOUNT-SCOPE.md#changing-the-accounts-behind-an-issued-key)
while the client keeps its credential.

### Other plugins of this BB

Since 0.4.192 a plugin of the same BB can ask Pooler for a way to Claude and ChatGPT. The `bb harness` agent
of BB 0.52.0 does so by itself. Press **Sign in** once in its settings, at **Claude through Account Pooler** and
at **ChatGPT through Account Pooler**; no key is asked for. It looks for a plugin with the method
`account-pool.v1.route` and calls it with `{"api": "anthropic-messages"}` or
`{"api": "openai-codex-responses"}`. The answer is one of two:

```json
{ "kind": "routed", "baseUrl": "http://…/http", "token": "…" }
{ "kind": "unavailable" }
```

Claude requests go to `<baseUrl>/v1/messages`, Codex requests to `<baseUrl>/responses`. `unavailable` means that
routing of the provider is off, its network is closed or no account can take a request now. With an
[external Codex pool](#connect-this-bb-to-an-external-pool) Codex is `unavailable` too.

A key that the plugin already has does not pass then either. Pooler checks the same for every request, when it
arrives and again when it leaves for the provider. The answer is that of a chat (a wait in the queue, limits, projects, VPN Guard), and
503 `POOL_ROUTING_DISABLED` while routing of the provider is off or an external pool serves Codex. If the project of
the plugin changes while its request waits, the request gets 503 `POOL_PLUGIN_PROJECT_CHANGED` and can be repeated.

**BB newer than 0.52.1.** There `bb harness` looks for the service `account-pool/route` instead of the method. BB takes a
service only from a plugin written for its new API, so a small companion plugin, `account-pool-route`, provides it
and asks Pooler. It passes on the id of the plugin that asked, as BB stated it: the key, the project and all rules below
are those of that plugin. Pooler takes such a question from `account-pool-route` only.

- **Who gets an answer.** Only a plugin. BB itself states who calls, and a page, the `bb` command and an agent in a
  chat are refused. Keep the bundled `account-pool` plugin off, because `bb harness` takes the first answer.
- **The key.** Each plugin has one key of its own, shown in `bb pool status` and on the page as `plugin-<id>`
  next to the machines, where it can be rotated. It opens Claude and Codex requests and nothing else. The
  cleanup of machines leaves it alone. When the plugin is switched off or removed, its next request is refused and
  the key is deleted. If BB does not say whether the plugin is on, the request gets 503 `POOL_PLUGIN_CHECK`.
- **The rules are those of chats:** VPN Guard, limits, priorities, failover, model rules, queue, journal and usage.
  A conversation stays with its account.
- **Projects.** A plugin does not tell its project, so it does not get an account that is limited to selected
  projects until you [give the plugin a project](#the-project-of-a-plugin).

#### The project of a plugin

When all accounts are limited to selected projects, a plugin gets `unavailable`, and `bb harness` says that it has
no account. The plugin log then has one line with the reason and this command:

```sh
bb pool client project bb--harness --project PROJECT_ID   # requests of the plugin count as requests of the project
bb pool client project bb--harness                        # show
bb pool client project bb--harness --off                  # take it away
```

`bb plugin list` shows the plugin ids (that of `bb harness` has two hyphens), `bb project list` the project ids. From then on the plugin has the accounts of that
project, with their roles and limits. This holds for everything the plugin does, whichever project its own thread is in.

- Only this command sets the project. The plugin cannot, and a header of a request is ignored.
- It can be set before the first request of the plugin. A change holds from the next request, also for a
  conversation that began: it moves to an account that the new project may use.
- Switching the plugin off ends its key and keeps the project. Removing the plugin takes the project away. Pooler
  notices that at its start, when `bb pool status` or the page reads the state, and with a request of the plugin. If the plugin is
  installed again before any of these, it still has the project.
- After the project is deleted, the plugin works as one without a project.
- `bb pool journal` lists every change, and the page shows the project next to `plugin-bb--harness`.

### What a credential may use

`GET /v1/subscription` under the same base URL tells the holder of a credential what it
can use through the gateway:

```json
{
  "schema": "bb-account-pool/subscription/1",
  "providers": [{ "id": "codex", "available": true, "models": ["gpt-example"] }]
}
```

The answer is computed for the presented credential from its account scope, project,
purpose, provider routing and enabled accounts. A provider that the credential cannot
use is absent. This version describes Codex only. `available: false` with an empty list
means that a permitted account exists but the pool cannot offer a model now. An optional
`client_version` query selects the Codex release whose models are listed. When the pool
cannot read its model list now, it answers `503` with `retry-after`. That says nothing
about access, so a reader should keep the last answer and ask again.

The answer never names accounts, owners, quotas, exits, machines or provider errors.
A missing, unknown or revoked credential gets `401`. Every reply is `no-store`.
Readers should skip providers and fields that they do not know. The standalone server
and earlier versions have no such route and answer `404`.

## Connect this BB to an external pool

A BB server without its own Codex accounts can work through a pool on another server.
The owner connects it in Pooler settings, in the **Подписка на внешний пул** section.
No startup variables are needed. This version subscribes to Codex only. Other providers
keep using local accounts. The BB and Codex requirements are the same as for the
[pinned client](#use-an-external-codex-pool-from-a-dedicated-bb-client).

1. Get the pool address and a separate client credential from the owner of that pool.
2. Enter both and press **Подключить**. The server checks the pool with this credential
   and saves nothing if the check fails.
3. Start a fresh Codex thread in any project on any machine of this BB.

The **Только VPN** switch in the Codex section also covers the connection to the pool, and it
is on by default. Without a confirmed VPN on this BB the check is refused and nothing is sent.
Connect the VPN, or turn the switch off if this BB may reach the pool directly.

**Проверить и обновить** repeats the check and refreshes the model list without
interrupting running work. **Обновить токен** replaces the credential. **Отключить** asks
for a confirmation, deletes the credential and ends current Codex connections. Codex then
follows the ordinary settings of this BB, which may include a local login.

**Address.** `https://pool.example` and `https://pool.example/v1` name the same pool and
are saved as `https://pool.example/v1`. A path before `/v1` is kept, so a BB-hosted pool is
`https://bb.example/api/v1/plugins/account-pool-balanced/http`. Only `https` with a DNS
name is accepted. IP addresses, `localhost`, credentials in the address, a query, a
fragment, and dots or escapes in the path are refused. Redirects fail the check. The
server does not judge where the name resolves: connect only to a pool that you trust with
your Codex conversations.

**Check.** The server asks for `GET /v1/subscription`. Only after a `404` it asks for
`GET /v1/models` and accepts a native Codex catalog with at least one model. This covers
the standalone server, an earlier Pooler and a narrow Codex-only gateway. Each request
gets five seconds. The provider lists models for a stated Codex release, so both requests
carry `client_version`: the one that a local Codex last reported, or a built-in public
release before that.

**Fail closed.** While the subscription is in force, every Codex thread of this BB goes
only to that pool. The Codex routing switch and a per-thread bypass do not return it to a
local login. A refused credential, an unreachable pool, and a damaged or exposed settings
file keep Codex closed, and the page shows the reason. A `401` from the pool, on a check or
on a request, revokes all temporary handles at once. Local VPN and maintenance checks
still apply.

**Short interruptions.** The pool is asked before each Codex turn, and once more if the
first try times out, loses the connection or gets `499`, `502`, `503` or `504`. If the
same address and credential worked within the last ten minutes, a turn may start although
the pool, or VPN Guard on this BB, gives no answer now. The model request still needs a
fresh permission from Guard and goes only to that pool. A refusal by the pool, by Guard or
by the VPN requirement ends this allowance at once. A restart of Pooler clears it too. An
unavailable subscription returns after the next good answer to a running session or a
background check, at most every 30 seconds.

**Local accounts.** A subscription never takes over a pool that has its own Codex accounts.
Connecting is refused while this BB has one in any state, including a disabled account and
an unfinished sign-in. Adding one is refused while the subscription is in force. If a saved
subscription meets local Codex accounts at startup, the accounts keep working and the page
says that the subscription is not in force. To apply it, remove the accounts and press
**Проверить и обновить**. A restart that finds no local Codex accounts applies it too.

**Credential and handles.** The server keeps the address, the credential and the last
verified model list in one private file with its account secrets. The credential is not
returned by any method and is not logged. Codex gets the same temporary handles as the
pinned client: five minutes, for one machine, project and thread, and catalog access only
outside a thread. If a long turn needs another request after its handle expires, start a
fresh turn.

**Who can manage it.** Only a BB client can connect, check or disconnect. The server refuses
`remoteSubscription.set`, `remoteSubscription.refresh` and `remoteSubscription.clear` unless
BB identifies the caller as a client. Any program connected as a BB client can
make the same calls as the settings page. See
[management access](management-access.md).

The pinned client below takes precedence. If any of its startup variables is set, or a
credential was saved for it, the page shows the pinned connection. A subscription then
neither starts nor changes.

## Use an external Codex pool from a dedicated BB client

This mode belongs to the server administrator: startup variables pin one pool to one
project on one machine, and the settings page cannot change the destination.

Use the Codex bridge in BB 0.52 with a Codex CLI that supports a custom model catalog.
The client BB server needs a trusted HTTPS endpoint that accepts a pool bearer directly.
It must serve a native Codex model catalog on `GET /models` with or without a
`client_version` query, streaming `POST /responses` and `POST /responses/compact`.
Browser login pages and redirects fail the check. The client does not publish an endpoint.

1. On the **client BB server**, set these three non-secret startup variables. The URL
   must use a DNS name, end in `/v1` and contain no credentials, query or fragment.
   The project and machine IDs belong to the client BB installation.

   ```text
   BB_POOL_REMOTE_CODEX_URL=https://pool.example/v1
   BB_POOL_REMOTE_CODEX_PROJECT=project-one
   BB_POOL_REMOTE_CODEX_HOST=host-one
   ```

2. Start the client server. Check the destination in the Codex section of Pooler
   settings. Enter the independently issued, account-scoped pool credential in the
   masked field. Only trusted BB clients should have access to this server.
   The server stores the credential with its private account files. Restrict that
   directory to the server user, including via Windows ACLs.
3. Check discovery and start a fresh thread in the designated project on that machine.
   Local VPN and maintenance checks still apply. The external pool enforces its own
   account and route restrictions. Confirm those restrictions before distributing access.

While this mode is active, other projects and machines cannot launch Codex through
this plugin. Host-only discovery receives catalog access only. The BB bridge receives
a server-relative relay URL and a temporary bearer valid for five minutes. Expiry
blocks new requests on the old handle. An accepted stream can continue. If a long
turn needs another request after expiry, start a fresh turn to resolve the environment
again. Treat handles as sensitive until they expire.

During upgrades, authenticated relay requests wait outside the transport queue.
The relay checks access again on release. Health probes and new launches fail
closed while admission is paused. Replacing the credential invalidates handles
and interrupts open relay requests.
To move pools, change the client server URL, restart it and enter a new credential.
A missing or changed pin with a stored credential blocks Codex. Removing the plugin
itself removes its controls. Use a dedicated client without local Codex logins or
competing environment contributions. BB may show an existing local login as ready
independently of plugin health.

## Standalone setup

Requirements: Node 22+, npm, and a compiler toolchain if the SQLite native prebuild is unavailable. No BB installation is needed for this mode:

```sh
git clone --branch account-pool-balanced/v0.4.1 --depth 1 https://github.com/OXI-717/bb-plugins.git
cd bb-plugins/plugins/account-pool-balanced
npm ci
npm run pool -- --data-dir /secure/pool import-login --provider codex
npm run pool -- --data-dir /secure/pool import-login --provider claude
npm run pool -- --data-dir /secure/pool client-add --client orca --output /secure/client.token
npm run pool -- --data-dir /secure/pool serve --port 8787
```

`import-login` reads the operator's existing local CLI login. Repeat after logging into a different account to add more accounts. It does not start a new browser login. Refresh tokens should have one active owner: do not independently run the same imported login in multiple pools. Start with a new empty directory, never BB's data directory. Stop the standalone server before running its administration commands. The lock rejects concurrent processes; after an unclean crash, confirm no server is running before removing `standalone.lock`.

For provider keys or explicitly transferred OAuth accounts, `import-account` accepts JSON on stdin (keep the file outside Git):

```json
{
  "account": {
    "provider": "claude", "kind": "api-key", "label": "primary",
    "email": null, "subscriptionType": null, "rateLimitTier": null,
    "enabled": true, "priority": 0
  },
  "secret": { "kind": "api-key", "apiKey": "REPLACE_LOCALLY" }
}
```

Use `npm run pool -- --data-dir /secure/pool import-account < /secure/account.json`. Account metadata also accepts `"role":"reserve"` and `"cap":{"early":0.5,"late":0.95}`; default is primary with no cap. `accounts` lists metadata only. `client-revoke --client orca` removes a client's token. `--config /secure/config.json` accepts the existing pool settings, for example `{"routingStrategy":"balanced","switchThreshold":0.98,"reserveDrainHours":24,"restDays":[0,6]}`. Balance and reserve behavior match BB; quota visibility still depends on the provider.

The listener defaults to `127.0.0.1`. For remote access, place it behind a TLS reverse proxy or a private tunnel. Do not expose plain HTTP on a public interface. Requests have a 128 MiB body cap, the same as through BB. Requests over 16 MiB share 1 GiB of memory, 512 MiB for one client, and each counts twice because it is copied on its way; beyond that the answer is 503 `POOL_LARGE_REQUESTS_BUSY` with `Retry-After`. The Cursor sign-in and the Devin session calls take up to 16 MiB; streaming responses propagate without buffering. The standalone process has no administration HTTP endpoints.

Standalone model paths:

| Provider | Path |
| --- | --- |
| Claude | `POST /v1/messages`, `/v1/messages/count_tokens` |
| Codex | `POST /v1/responses`, `/v1/responses/compact`, `/v1/images/generations`, `/v1/images/edits`, `/v1/alpha/search`; `GET /v1/models` |
| Kimi | `POST /kimi/v1/messages`, `/kimi/v1/messages/count_tokens` |
| Z.ai | `POST /zai/v1/chat/completions` |
| OpenCode Go | `POST /opencode-go/v1/chat/completions` |
| NeuralDeep | `POST /neuraldeep/v1/chat/completions`; `GET /neuraldeep/v1/models` |
| Devin Local CLI | `POST /exa.*` Connect/protobuf RPCs (via the launcher below) |
| Cursor CLI | `GET/POST /cursor/rpc` through `cursor-route`, or direct `/cursor/aiserver.vN.*` and `/cursor/agent.vN.*` RPC paths |

Cursor is available in both hosts starting with 0.4.9. See [Cursor routing and launcher installation](cursor-paths.md). This server preserves native provider protocols, and does not translate every model into Chat Completions.

For standalone Cursor, import an account with `provider: "cursor"`, `kind: "api-key"`
and the supported account API key in `secret.apiKey`. Issue a client token with
`client-add`. On the client, set `CURSOR_API_ENDPOINT` to the standalone URL followed
by `/cursor`, `CURSOR_API_KEY` to that client token, and `CURSOR_POOL_RPC_GATEWAY=1`.
Run `cursor-route -p "your prompt"` or `cursor-route acp`. Keep provider keys only
on the hub; supply client tokens through private environment configuration.

## Devin Local CLI through the pool

Add a [Devin personal access token](https://docs.devin.ai/api-reference/personal-access-tokens) to the pool on its server. This is for local `devin -p` or `devin acp`; the separate `/agents/devin/sessions` endpoints below drive Devin Cloud sessions instead.

BB-hosted pool:

```sh
bb pool account add --provider devin --api-key-stdin --label team-one
bb pool client add devin-laptop --output /secure/devin-client.token
```

Standalone pool: import an account with `"provider":"devin"`, `"kind":"api-key"` and the PAT in `secret.apiKey` using `import-account`. Create a client token with `client-add` as above. Repeat account import for each subscription; priorities and reserve roles use the ordinary pool controls. Keep PATs only on the pool server.

On the client machine, privately transfer the **client token**, install the Devin CLI and run the launcher from this plugin checkout:

```sh
node scripts/devin-pool.mjs \
  --pool-url https://YOUR_BB_SERVER/api/v1/plugins/account-pool-balanced/http \
  --token-file /secure/devin-client.token \
  -- -p 'Reply with OK' --model swe-2-high
```

For a standalone pool, use its root URL as `--pool-url`. The launcher creates an isolated, temporary Devin profile and a loopback HTTP bridge because Devin sends RPCs to absolute `/exa.*` paths, ignoring a path in `api_server_url`. It removes the temporary profile after Devin exits. The actual pool token stays in the launcher and is sent to the hub in a header; provider PATs stay on the server. To launch ACP, replace arguments after `--` with `acp` and connect its stdio to the ACP host. Add `--respect-workspace-trust false` after `-p` only when running in an intentionally trusted directory that Devin has not recorded yet.

The local CLI and ACP paths were verified with a single PAT and SWE-2 high. Requests from one CLI process are pinned to one pooled account, including under balanced routing; a new CLI process can select a different account after an HTTP quota rejection. Cross-account failover during an existing Devin conversation is deliberately avoided because the CLI can cache an account-specific JWT, and a live two-PAT switch has not been verified.

For enabled Devin Local accounts the pool checks GetUserStatus through the account route. Each explicit daily or weekly percentage with a future reset appears in Usage and participates in the existing pool thresholds. An explicit zero remaining means exhausted. Omitted values (including an omitted protobuf default) are ambiguous on plans without quota fields, so no window is inferred. A successful response without windows clears the previous reading. If collection fails, the pool hides the old reading but still applies the previous limits until reset or a successful refresh. The card then says why: VPN Guard, VPN or the account exit did not let the request through, the key could not be read, no answer within 10 seconds, a broken connection, an HTTP status, or an answer that the pool cannot read. The plugin log gets one `Account Pooler quota check failed` line for each new reason from the provider side, with the same code and without the account, the key or the answer. Overage balance, ACU counts and dollar limits do not establish either percentage.

## Orca and other CLI hosts

Orca launches ordinary CLI agents. Run the following in an Orca terminal, or put the invocation in your own agent launch command. These settings affect that process only; they do not modify Orca settings or global CLI configuration.

Claude Code, in a POSIX shell:

```sh
POOL_TOKEN_FILE=/secure/client.token
POOL_URL=http://127.0.0.1:8787
(
  unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN
  export ANTHROPIC_BASE_URL="$POOL_URL"
  ANTHROPIC_AUTH_TOKEN=$(cat "$POOL_TOKEN_FILE")
  export ANTHROPIC_AUTH_TOKEN
  exec claude --model 'claude-opus-5-5[1m]'
)
```

Codex, using its documented custom provider configuration:

```sh
POOL_TOKEN_FILE=/secure/client.token
POOL_URL=http://127.0.0.1:8787
POOL_CLIENT_TOKEN="$(cat "$POOL_TOKEN_FILE")" codex \
  -c 'model_provider="account-pool"' \
  -c 'model_providers.account-pool.name="Account Pool"' \
  -c "model_providers.account-pool.base_url=\"$POOL_URL/v1\"" \
  -c 'model_providers.account-pool.wire_api="responses"' \
  -c 'model_providers.account-pool.requires_openai_auth=false' \
  -c 'model_providers.account-pool.env_key="POOL_CLIENT_TOKEN"' \
  -c 'model_providers.account-pool.supports_websockets=false'
```

For a BB-hosted pool, set `POOL_URL` to its plugin HTTP base URL above. Do not enable shell tracing around token loading. The token is in the child environment, not in CLI arguments. These commands connect the CLI inside Orca; they do not add a new native Orca provider UI. Configuration contract: [Codex reference](https://developers.openai.com/codex/config-reference).

## Verify routing and context

In Claude, `/status` must show your pool URL and `ANTHROPIC_AUTH_TOKEN`. The saved local login email and “API Usage Billing” label do not identify the upstream account selected by the pool. Use `bb pool status` or the BB pool panel for per-account quotas; native client screens do not show aggregate pool balances.

For Opus 5.5 use Claude Code 2.1.280 or later. BB-routed Claude Code sessions preserve the native 1M window starting with pool version 0.4.1; restart the session after updating and check `/context`. For external clients, select `/model claude-opus-5-5[1m]`, then check `/context` shows a 1M denominator. Plain `opus` through a gateway was observed to budget only 200K, causing repeated compaction with large rules/MCP context. Keep automatic compaction enabled. See [Claude model configuration](https://code.claude.com/docs/en/model-config#extended-context).

In Codex, check that the provider is `Account Pool`. Choose a model available to your accounts. Unsupported models should produce a provider error, not bypass the pool. Revoking a dedicated client token should make new requests fail rather than use the local login.

BB client commands run on the server: a remote `--output` path is not a file on your laptop. Keep the server running. On the same host use `http://127.0.0.1:38886/api/v1/plugins/account-pool-balanced/http`; standalone examples use port 8787. Claude subscription connectors may be unavailable under proxy authentication.

## Devin cloud sessions (standalone host)

Devin uses a separate session API, not Messages/Responses. Import each organization credential with `import-devin` on stdin:

```json
{"id":"team-one","organizationId":"YOUR_ORG_ID","apiKey":"REPLACE_LOCALLY","maxAcuLimit":5}
```

`maxAcuLimit` caps **each session**, not total organization spend. Authentication is a Devin v3 service-user credential or supported personal access token. A browser subscription cookie is not an API credential. See [API overview](https://docs.devin.ai/api-reference/overview).

Send the pool client token as `Authorization: Bearer ...`:

| Method | Path | Body |
| --- | --- | --- |
| POST | `/agents/devin/sessions` | `{"prompt":"Investigate the failing test","account":"team-one","max_acu_limit":3}` |
| GET | `/agents/devin/sessions/SESSION_ID` | none |
| POST | `/agents/devin/sessions/SESSION_ID/messages` | `{"message":"Please run the focused tests"}` |
| DELETE | `/agents/devin/sessions/SESSION_ID` | none |

Omit `account` to distribute new sessions round-robin. Specify it when organizations have different repository access. Status includes Devin's consumed ACUs and result fields. Sessions stay on their original account across server restarts, and are visible through the pool only to the client that created them. There is no remaining-credit balancing yet. No creation is automatically retried or transferred on errors: a timeout may mean Devin already started work. Inspect Devin before retrying to avoid duplicate paid sessions. Local Devin CLI subscription proxying and a BB-native Devin conversation UI are not implemented by this adapter.

Contracts: [create](https://docs.devin.ai/api-reference/v3/sessions/post-organizations-sessions), [get](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session), [message](https://docs.devin.ai/api-reference/v3/sessions/post-organizations-sessions-messages), [terminate](https://docs.devin.ai/api-reference/v3/sessions/delete-organizations-sessions).

## Validation boundary

Tests cover loopback HTTP forwarding and streaming, durable standalone accounts/tokens, BB client issuance and revocation, Devin session binding, client isolation, ACU limits and non-retry behavior with synthetic upstreams. Real Claude and Codex generation from Orca terminals has been verified against the BB-hosted pool using an existing machine token. Opus 5.5 with `[1m]` accepted a synthetic request exceeding 500K input tokens. Dedicated external-client issuance/revocation and standalone forwarding use synthetic upstreams in integration tests. Real Devin execution and forced live quota exhaustion/failover have not been tested. Automated tests do not import production accounts or reload a live pool.

## Purpose-bound automation clients

The BB-hosted CLI supports an explicit trusted purpose:

```sh
bb pool client add worker --output NEW_PRIVATE_TOKEN_FILE --project PROJECT_ID --purpose autopilot
```

The project is mandatory for this purpose. Only accounts explicitly permitted in
the existing account settings are selectable, in addition to normal project/policy
rules. Client name is not an authority signal. Reissuing a name under a different
project or purpose refuses; revoke it and issue a new identity explicitly. Rotation
and previous-token grace retain the original authority. Existing clients remain
legacy and do not silently acquire this purpose. The standalone administrative CLI
has no purpose issuance flag in this release; no support is implied by its name.

The Cursor local exchange returns the same pool credential, without a provider
request or wider authority. All subsequent Cursor forwarding uses normal purpose
admission. No provider credential is returned by the local exchange.

## NeuralDeep through the pool

NeuralDeep uses the native OpenAI-compatible Chat Completions protocol. Store its
provider API key once on the pool server, through the existing account dialog or
API-key stdin command. Each client receives only its ordinary pool credential.
For a BB-hosted pool, the base URL is the plugin HTTP root followed by
`/neuraldeep/v1`; standalone uses the same suffix on its root. Send the pool
credential as a Bearer token. The hub replaces it with the selected account key
and preserves Chat Completions bodies, tools and streaming bytes.

The BB provider `acp-opencode-neuraldeep` receives `OXI_NEURALDEEP_BASE_URL` and
`NEURALDEEP_API_KEY` in its process environment; that key variable contains the
pool credential, not the provider key. The existing OpenCode route launcher must
honor both overrides. Project restrictions, account permissions, schedules,
reserve selection and quota-rejection holds still use ordinary pool admission.
No machine-local NeuralDeep login or provider-key copy is needed on this path.
On a selected non-direct host with VPN Guard enforcement, explicitly select
NeuralDeep in the existing VPN-only setting. Otherwise Guard denies it. The
setting is available in its provider card; this release preserves prior choices.
This does not remove existing local keys or change a client's configuration.

Only native Chat Completions and model discovery are registered; Responses is
not translated. `/v1/limits` reports the remaining chat requests of the session and
of the week, without a reset time. Pool thresholds, account policies and progressive
limits apply to these two windows; at a ceiling the client gets
`POOL_QUOTA_THRESHOLD` without a reset time. No five-hour percentage is derived. Provider error holds
remain reactive, and unlimited-volume plans are not represented as 100% quota.
See the [official protocol documentation](https://neuraldeep.ru/docs).

Background usage checks now recognize explicit API-key expiry/revocation errors
without retaining provider messages. A definitive HTTP 401 also requires key
attention; an ambiguous 403, rate limit or server failure does not invalidate a
key. Checks keep their existing interval and busy-account skip, so this is not
instant expiration prediction or a new notification service. Expired API keys
must be replaced at the provider; signing in again does not renew them.

Antigravity has no route of this kind: Pooler does not send requests to Google. An external
client runs Google's official client under a [task lease](external-task-leases.md).

### Optional Codex Responses overload retry

The default is off. An operator can select one authorized project with
`bb pool config set codexScopedReplayProjectId <project-id>` and set
`bb pool config set codexScopedReplayWindowMs 12000` to enable it (0 disables it).
It applies to replayable streaming Codex Responses with an assigned egress and either
an external client scope or an authenticated BB thread in the selected project.
An external retry always uses the original account and egress profile version.
Session identifiers, turn state, model pins and declared tools can accompany
a same-route retry. Stored or background responses, previous responses and
conversations cannot be retried. The gateway requires a terminal overload
with empty output, no evidence of tool execution, and an unambiguous end of
stream. It forwards unknown frames, timeouts and transport errors without replay.

The wire prefix grows on demand up to four times the
request size, with a 4 MiB minimum budget and a 16 MiB ceiling. There is no
read-count limit. Content-Type is diagnostic only. At the maximum setting
(12000) the gateway allows 15.5 seconds per attempt for delayed terminals.
The overall pre-delivery deadline is 30 seconds. At most two same-route
retries use jittered delays of 1–2 seconds and fresh admission.

Only authenticated internal threads with portable text input and no bound
state may move to an explicit project reserve. A reserve dispatch uses its
own current credentials, egress, Guard and admission checks and keeps the
home binding. Manual choices and model pins prevent this detour. The reserve
attempt is final. No general cross-account fallback follows an SSE error.

The in-memory circuit breaker tracks each opted-in project's accounts and
account/model pairs (1024 entries total). Two consecutive early overloads
or three late overloads open a circuit. Eligible portable turns bypass the
open route before dispatch. One probe can try it after 30, 60, 120 or 300
seconds plus up to 10% jitter. Only a completed response counts as success.
Cancellation is neutral. Scoped clients remain on their assigned route.

The stream-end journal records safe media types and charsets, failure
events, allowlisted overload codes, output and failure timings and
`retry_skip_reason`. Other content types are grouped as `other`. The journal
does not store provider messages, frame data or request content.

## What an issued key does not see

The holder of an issued key works on an account of the pool, so Pooler does not tell them whose it is.
This applies to clients of a BB-hosted pool. Machines of BB get every answer as it came.

- **Profile.** Cursor, Devin and Grok clients ask the provider who is signed in. They get an answer of the
  same shape without a name, an email address, a team or an organization. Plan, quotas and settings
  stay. The feature switches of the Cursor client come without the person they were computed for.
- **Methods about the account only** answer 404 `POOL_ACCOUNT_METHOD`. The dashboard methods that the Cursor client itself uses
  are listed in [`src/profile-answers.ts`](../src/profile-answers.ts); a new one has to be added there.
- **Plugins of a Cursor account** can be read, not changed: installing, updating and removing plugins and
  marketplaces answer the same 404. They would change the account for everybody who works on it.
- **Refusals.** `POOL_MODEL_PINNED_UNAVAILABLE` gives the reason and the time, without the name of the account.
